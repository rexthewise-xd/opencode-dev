import { expect, test } from "bun:test"
import {
  addTasks,
  attachSession,
  canStart,
  completeAttempt,
  emptyScheduler,
  normalizeScheduler,
  propagateFailure,
  readyQueue,
  runningSlots,
  schedule,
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
