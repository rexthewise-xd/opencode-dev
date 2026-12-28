import { expect, test } from "bun:test"
import {
  addTasks,
  attachSession,
  awaitVerification,
  canAdmitRouteCapacity,
  canStart,
  completeAttempt,
  emptyScheduler,
  normalizeScheduler,
  propagateFailure,
  readyQueue,
  recordRouteUsage,
  requestStopAssignment,
  requestStopAttempt,
  requeueBlockedTask,
  routeCapacityPressure,
  runningSlots,
  schedule,
  settleVerification,
  stopAssignment,
  stopAttempt,
  validateDag,
} from "../../lib/scheduler-core"

const now = "2026-12-18T00:00:00.000Z"

function task(id: string, depends: string[] = [], options: { role?: any; slots?: number; priority?: number } = {}) {
  return { task_id: id, depends_on: depends, role: options.role ?? ("worker" as const), slots: options.slots ?? 1, priority: options.priority ?? 0 }
}

test("DAG admission rejects duplicate ids, unknown dependencies, self-dependency and cycles", () => {
  expect(() => validateDag([task("a"), task("a")])).toThrow("duplicate task id")
  expect(() => validateDag([task("a", ["missing"])])).toThrow("unknown task")
  expect(() => validateDag([task("a", ["a"])])).toThrow("depends on itself")
  expect(() => validateDag([task("a", ["b"]), task("b", ["c"]), task("c", ["a"])])).toThrow("dependency cycle")
  expect(validateDag([task("a"), task("b", ["a"]), task("c", ["a", "b"])])).toEqual(["a", "b", "c"])
})

test("ready queue is deterministic by priority then admission order", () => {
  let state = emptyScheduler({ total_slots: 8, reserved: { coordinator: 0, verifier: 0, recovery: 0 } }, now)
  state = addTasks(state, [task("low", [], { priority: 1 }), task("high", [], { priority: 5 }), task("mid", [], { priority: 3 })], now)
  expect(readyQueue(state).map((entry) => entry.task_id)).toEqual(["high", "mid", "low"])
})

test("a failure cascades BLOCKED to every transitive dependent", () => {
  let state = emptyScheduler({ total_slots: 4, reserved: { coordinator: 0, verifier: 0, recovery: 0 } }, now)
  state = addTasks(state, [task("root"), task("child", ["root"]), task("grandchild", ["child"]), task("independent")], now)
  const blocked = propagateFailure(state, "root", "dependency 'root' is blocked", now)
  expect(blocked.sort()).toEqual(["child", "grandchild"])
  expect(state.tasks.find((entry) => entry.task_id === "independent")!.status).toBe("ready")
})

test("T-12: a stale attempt cannot mutate state after a new lease epoch", () => {
  let state = emptyScheduler({ total_slots: 4, reserved: { coordinator: 0, verifier: 1, recovery: 0 } }, now)
  state = addTasks(state, [task("work")], now)
  schedule(state, now)
  const attempt1 = state.tasks[0].active_attempt!.lease_epoch
  attachSession(state, "work", attempt1, "session-1", now)
  // Attempt 1 is paused/interrupted and a new attempt is created with epoch+1.
  stopAttempt(state, "work", attempt1, "blocked", "paused for retry", now)
  state.tasks[0].status = "ready"
  schedule(state, now)
  const attempt2 = state.tasks[0].active_attempt!.lease_epoch
  expect(attempt2).toBe(attempt1 + 1)
  // Replaying Attempt 1's mutation is rejected; only the stale decision is recorded.
  expect(() => completeAttempt(state, "work", attempt1, now)).toThrow("STALE_LEASE_EPOCH")
  expect(state.tasks[0].status).toBe("running")
  expect(state.decisions.some((entry) => entry.kind === "stale-rejected")).toBe(true)
  completeAttempt(state, "work", attempt2, now)
  expect(state.tasks[0].status).toBe("completed")
})

test("T-13: blocked workers cannot consume reserved verification/recovery slots", () => {
  // 3 slots: 1 verifier, 1 recovery reserved, 1 worker slot.
  let state = emptyScheduler({ total_slots: 3, reserved: { coordinator: 0, verifier: 1, recovery: 1 } }, now)
  state = addTasks(state, [task("w1"), task("w2")], now)
  expect(schedule(state, now)).toEqual(["w1"])
  // The second worker cannot start: the only free capacity belongs to the reserves.
  expect(canStart(state, state.tasks.find((entry) => entry.task_id === "w2")!)).toBe(false)
  // Block the running worker: its execution slot is released.
  stopAttempt(state, "w1", state.tasks[0].active_attempt!.lease_epoch, "blocked", "permanent failure", now)
  expect(runningSlots(state).total).toBe(0)
  // A verifier still fits because its reservation is intact, and independent
  // worker work proceeds once the slot frees: both start in one pass.
  state = addTasks(state, [task("verify", [], { role: "verifier" })], now)
  const started = schedule(state, now)
  expect(started).toContain("verify")
  expect(started).toContain("w2")
})

test("reserved capacity is validated and a verifier may use its own reservation", () => {
  expect(() => emptyScheduler({ total_slots: 2, reserved: { coordinator: 1, verifier: 1, recovery: 0 } }, now)).toThrow("at least one worker slot")
  let state = emptyScheduler({ total_slots: 2, reserved: { coordinator: 0, verifier: 1, recovery: 0 } }, now)
  state = addTasks(state, [task("worker"), task("verify", [], { role: "verifier" })], now)
  schedule(state, now)
  // With 1 worker slot + 1 verifier reservation, both may run.
  expect(runningSlots(state).byRole.worker).toBe(1)
  expect(runningSlots(state).byRole.verifier).toBe(1)
})

test("state survives normalization and re-validates the graph", () => {
  let state = emptyScheduler({ total_slots: 4, reserved: { coordinator: 0, verifier: 1, recovery: 0 } }, now)
  state = addTasks(state, [task("a"), task("b", ["a"])], now)
  const restored = normalizeScheduler(JSON.parse(JSON.stringify(state)))
  expect(restored.tasks.map((entry) => entry.task_id)).toEqual(["a", "b"])
  expect(() => normalizeScheduler({ ...JSON.parse(JSON.stringify(state)), tasks: [task("a", ["a"])] })).toThrow("depends on itself")
})

test("RPM/TPM route capacity tracks rolling window, enforces limits, and survives normalization", () => {
  const t0 = "2026-12-27T00:00:00.000Z"
  const state = emptyScheduler({ total_slots: 4, reserved: { coordinator: 0, verifier: 1, recovery: 1 }, route_limits: { "gproxy:coder": { rpm: 2, tpm: 1000 } } }, t0)
  expect(canAdmitRouteCapacity(state, "gproxy:coder", 400, t0)).toBe(true)
  recordRouteUsage(state, "gproxy:coder", 400, t0)
  recordRouteUsage(state, "gproxy:coder", 500, t0)
  expect(canAdmitRouteCapacity(state, "gproxy:coder", 50, t0)).toBe(false)
  const restored = normalizeScheduler(JSON.parse(JSON.stringify(state)))
  expect(routeCapacityPressure(restored, t0)["gproxy:coder"].rpm_used).toBe(2)
  expect(routeCapacityPressure(restored, t0)["gproxy:coder"].tpm_used).toBe(900)
  const afterWindow = "2026-12-27T00:01:05.000Z"
  expect(canAdmitRouteCapacity(restored, "gproxy:coder", 400, afterWindow)).toBe(true)
})

test("bounded retries enforce max_attempts and verification gates dependent readiness", () => {
  let state = emptyScheduler({ total_slots: 4, reserved: { coordinator: 0, verifier: 1, recovery: 0 } }, now)
  state = addTasks(state, [{ ...task("u1"), max_attempts: 2 }, task("d1", ["u1"])], now)
  expect(schedule(state, now)).toEqual(["u1"])
  stopAttempt(state, "u1", 1, "blocked", "transient", now)
  requeueBlockedTask(state, "u1", "retry 1", now)
  expect(schedule(state, now)).toEqual(["u1"])
  awaitVerification(state, "u1", 2, now)
  // Worker slot released, but d1 remains pending until verifier PASS.
  expect(runningSlots(state).total).toBe(0)
  expect(state.tasks.find((entry) => entry.task_id === "d1")?.status).toBe("pending")

  settleVerification(state, "u1", false, "verification fail", now)
  expect(state.tasks.find((entry) => entry.task_id === "d1")?.status).toBe("blocked")
  expect(() => requeueBlockedTask(state, "u1", "exceeds cap", now)).toThrow("RETRY_LIMIT_EXCEEDED")
})

test("requestStopAttempt retains active attempt and slot until matching terminal event", () => {
  let state = emptyScheduler({ total_slots: 3, reserved: { coordinator: 0, verifier: 1, recovery: 1 } }, now)
  state = addTasks(state, [task("w1"), task("w2")], now)
  expect(schedule(state, now)).toEqual(["w1"])
  const epoch1 = state.tasks[0].active_attempt!.lease_epoch
  attachSession(state, "w1", epoch1, "sess-1", now)

  requestStopAttempt(state, "w1", epoch1, "blocked", "abort pending", now)
  expect(state.tasks[0].status).toBe("running")
  expect(state.tasks[0].active_attempt?.stop_requested_at).toBe(now)
  expect(state.tasks[0].active_attempt?.stop_disposition).toBe("blocked")
  expect(runningSlots(state).total).toBe(1)
  // Second worker cannot consume the slot while w1 awaits termination confirmation.
  expect(canStart(state, state.tasks.find((t) => t.task_id === "w2")!)).toBe(false)
  expect(schedule(state, now)).toEqual([])

  // Matching terminal event finalizes the pending stop and releases capacity.
  stopAttempt(state, "w1", epoch1, "blocked", "confirmed terminated", now)
  expect(state.tasks[0].status).toBe("blocked")
  expect(state.tasks[0].active_attempt).toBeNull()
  expect(runningSlots(state).total).toBe(0)
  expect(schedule(state, now)).toEqual(["w2"])
})

test("stale stopAssignment, attachSession, terminal event, and verification cannot mutate a newer attempt", () => {
  let state = emptyScheduler({ total_slots: 3, reserved: { coordinator: 0, verifier: 1, recovery: 1 } }, now)
  state = addTasks(state, [task("t1")], now)
  schedule(state, now)
  const epoch1 = state.tasks[0].active_attempt!.lease_epoch
  attachSession(state, "t1", epoch1, "sess-old", now)

  stopAttempt(state, "t1", epoch1, "blocked", "confirmed stop", now)
  requeueBlockedTask(state, "t1", "retry", now)
  schedule(state, now)
  const epoch2 = state.tasks[0].active_attempt!.lease_epoch
  expect(epoch2).toBe(epoch1 + 1)
  attachSession(state, "t1", epoch2, "sess-new", now)

  // Missing or stale expected lease epoch is rejected.
  expect(() => stopAssignment(state, "t1", null, "blocked", "missing epoch", now)).toThrow("STALE_LEASE_EPOCH")
  expect(() => stopAssignment(state, "t1", epoch1, "blocked", "stale stop", now)).toThrow("STALE_LEASE_EPOCH")
  expect(() => requestStopAssignment(state, "t1", epoch1, "abandoned", "stale cancel", now)).toThrow("STALE_LEASE_EPOCH")
  expect(() => stopAttempt(state, "t1", epoch1, "blocked", "stale terminal", now)).toThrow("STALE_LEASE_EPOCH")
  expect(() => attachSession(state, "t1", epoch1, "sess-stale", now)).toThrow("STALE_LEASE_EPOCH")
  expect(() => settleVerification(state, "t1", false, "stale verify", now, epoch1)).toThrow("STALE_LEASE_EPOCH")

  // Attempt 2 remains completely intact.
  expect(state.tasks[0].status).toBe("running")
  expect(state.tasks[0].active_attempt?.lease_epoch).toBe(epoch2)
  expect(state.tasks[0].active_attempt?.session_id).toBe("sess-new")
  expect(state.tasks[0].active_attempt?.stop_requested_at).toBeNull()
})

test("propagateFailure preserves running dependent slot and rejects later completion", () => {
  let state = emptyScheduler({ total_slots: 4, reserved: { coordinator: 0, verifier: 1, recovery: 0 } }, now)
  state = addTasks(state, [task("upstream"), task("dep")], now)
  // Wire dep -> upstream manually so both can be running simultaneously (simulating race).
  state.tasks[1].depends_on = ["upstream"]
  expect(schedule(state, now)).toEqual(["upstream", "dep"])
  const depEpoch = state.tasks[1].active_attempt!.lease_epoch

  const affected = propagateFailure(state, "upstream", "dependency 'upstream' is blocked", now)
  expect(affected).toEqual(["dep"])
  // Dependent retains its running status, active_attempt, and slot.
  expect(state.tasks[1].status).toBe("running")
  expect(state.tasks[1].active_attempt?.lease_epoch).toBe(depEpoch)
  expect(state.tasks[1].active_attempt?.stop_requested_at).toBe(now)
  expect(runningSlots(state).total).toBe(2)

  // Even if the dependent reports completion, it must be finalized as blocked instead of completed.
  completeAttempt(state, "dep", depEpoch, now)
  expect(state.tasks[1].status).toBe("blocked")
  expect(state.tasks[1].active_attempt).toBeNull()
  expect(runningSlots(state).total).toBe(1)
})

test("completeAttempt and awaitVerification refuse success when prerequisites are not completed", () => {
  let state = emptyScheduler({ total_slots: 4, reserved: { coordinator: 0, verifier: 1, recovery: 0 } }, now)
  state = addTasks(state, [task("upstream"), task("dep")], now)
  state.tasks[1].depends_on = ["upstream"]
  schedule(state, now)
  const upEpoch = state.tasks[0].active_attempt!.lease_epoch
  const depEpoch = state.tasks[1].active_attempt!.lease_epoch
  // Upstream fails without invoking propagateFailure directly.
  state.tasks[0].status = "blocked"
  state.tasks[0].active_attempt = null

  completeAttempt(state, "dep", depEpoch, now)
  expect(state.tasks[1].status).toBe("blocked")
  expect(state.tasks[1].reason).toContain("upstream")
  expect(upEpoch).toBe(1)
})
