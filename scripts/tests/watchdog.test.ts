import { expect, test } from "bun:test"
import { addTasks, emptyScheduler, markWatchdogExpired, schedule } from "../../lib/scheduler-core"
import { DEFAULT_WATCHDOG_POLICY, evaluateAttemptWatchdog, evaluateSchedulerWatchdogs } from "../../lib/watchdog"

const t0 = "2026-12-27T00:00:00.000Z"
const addMs = (iso: string, ms: number) => new Date(Date.parse(iso) + ms).toISOString()

test("watchdog flags ask_inactivity, mcp_inactivity, inactivity, and wall_clock deterministically", () => {
  const base = { started_at: t0, last_activity_at: t0, pending_ask_at: null, pending_mcp_at: null }
  expect(evaluateAttemptWatchdog(base, addMs(t0, 5_000)).timed_out).toBe(false)

  const askStalled = { ...base, pending_ask_at: t0 }
  expect(evaluateAttemptWatchdog(askStalled, addMs(t0, DEFAULT_WATCHDOG_POLICY.ask_inactivity_ms))).toMatchObject({
    timed_out: true,
    timeout_kind: "ask_inactivity",
  })

  const mcpStalled = { ...base, pending_mcp_at: t0 }
  expect(evaluateAttemptWatchdog(mcpStalled, addMs(t0, DEFAULT_WATCHDOG_POLICY.mcp_inactivity_ms))).toMatchObject({
    timed_out: true,
    timeout_kind: "mcp_inactivity",
  })

  expect(evaluateAttemptWatchdog(base, addMs(t0, DEFAULT_WATCHDOG_POLICY.inactivity_ms))).toMatchObject({
    timed_out: true,
    timeout_kind: "inactivity",
  })

  const activeRecent = { ...base, last_activity_at: addMs(t0, DEFAULT_WATCHDOG_POLICY.wall_clock_ms - 1_000) }
  expect(evaluateAttemptWatchdog(activeRecent, addMs(t0, DEFAULT_WATCHDOG_POLICY.wall_clock_ms))).toMatchObject({
    timed_out: true,
    timeout_kind: "wall_clock",
  })
})

test("watchdog expiration records timeout without releasing slot or file claims", () => {
  let state = emptyScheduler({ total_slots: 4, reserved: { coordinator: 0, verifier: 1, recovery: 1 } }, t0)
  state = addTasks(state, [{ task_id: "w-timeout", depends_on: [], role: "worker", slots: 1, priority: 0 }], t0)
  schedule(state, t0)
  const expired = evaluateSchedulerWatchdogs(state, addMs(t0, DEFAULT_WATCHDOG_POLICY.inactivity_ms))
  expect(expired).toHaveLength(1)
  markWatchdogExpired(state, expired[0].task_id, expired[0].lease_epoch, expired[0].timeout_kind!, expired[0].detail!, addMs(t0, DEFAULT_WATCHDOG_POLICY.inactivity_ms))
  expect(state.tasks[0].status).toBe("running")
  expect(state.tasks[0].active_attempt?.watchdog_expired_kind).toBe("inactivity")
  expect(state.decisions.some((d) => d.detail.includes("WATCHDOG_TIMEOUT"))).toBe(true)
})
