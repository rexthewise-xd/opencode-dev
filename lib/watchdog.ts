/**
 * Pure ask/MCP inactivity and wall-clock watchdog evaluation (Phase 3).
 *
 * A timeout is evidence for reconciliation, not proof that a worker stopped.
 * Callers must not release file claims solely because a watchdog expired.
 */
import type { ActiveAttempt, SchedulerState } from "./scheduler-core"

export interface WatchdogPolicy {
  wall_clock_ms: number
  inactivity_ms: number
  ask_inactivity_ms: number
  mcp_inactivity_ms: number
}

export const DEFAULT_WATCHDOG_POLICY: WatchdogPolicy = {
  wall_clock_ms: 15 * 60 * 1000,
  inactivity_ms: 2 * 60 * 1000,
  ask_inactivity_ms: 30 * 1000,
  mcp_inactivity_ms: 30 * 1000,
}

export type WatchdogTimeoutKind = "ask_inactivity" | "mcp_inactivity" | "wall_clock" | "inactivity"

export interface WatchdogEvaluation {
  timed_out: boolean
  timeout_kind: WatchdogTimeoutKind | null
  elapsed_ms: number | null
  detail: string | null
}

function ageMs(since: string | null, nowMs: number): number | null {
  if (!since) return null
  const parsed = Date.parse(since)
  return Number.isFinite(parsed) ? nowMs - parsed : null
}

export function evaluateAttemptWatchdog(
  attempt: Pick<ActiveAttempt, "started_at" | "last_activity_at" | "pending_ask_at" | "pending_mcp_at">,
  now = new Date().toISOString(),
  policy: WatchdogPolicy = DEFAULT_WATCHDOG_POLICY,
): WatchdogEvaluation {
  const nowMs = Date.parse(now)
  if (!Number.isFinite(nowMs)) throw new Error("watchdog requires a valid ISO timestamp")
  const checks: Array<{ kind: WatchdogTimeoutKind; elapsed: number | null; limit: number }> = [
    { kind: "ask_inactivity", elapsed: ageMs(attempt.pending_ask_at, nowMs), limit: policy.ask_inactivity_ms },
    { kind: "mcp_inactivity", elapsed: ageMs(attempt.pending_mcp_at, nowMs), limit: policy.mcp_inactivity_ms },
    { kind: "wall_clock", elapsed: ageMs(attempt.started_at, nowMs), limit: policy.wall_clock_ms },
    { kind: "inactivity", elapsed: ageMs(attempt.last_activity_at, nowMs), limit: policy.inactivity_ms },
  ]
  for (const check of checks) {
    if (check.elapsed !== null && check.elapsed >= check.limit) {
      return {
        timed_out: true,
        timeout_kind: check.kind,
        elapsed_ms: check.elapsed,
        detail: check.kind + " exceeded " + check.limit + "ms (elapsed " + check.elapsed + "ms)",
      }
    }
  }
  return { timed_out: false, timeout_kind: null, elapsed_ms: null, detail: null }
}

export function evaluateSchedulerWatchdogs(
  state: SchedulerState,
  now = new Date().toISOString(),
  policy: WatchdogPolicy = DEFAULT_WATCHDOG_POLICY,
): Array<{ task_id: string; lease_epoch: number; session_id: string | null } & WatchdogEvaluation> {
  const timedOut: Array<{ task_id: string; lease_epoch: number; session_id: string | null } & WatchdogEvaluation> = []
  for (const task of state.tasks) {
    if (task.status !== "running" || !task.active_attempt) continue
    const evaluation = evaluateAttemptWatchdog(task.active_attempt, now, policy)
    if (!evaluation.timed_out) continue
    timedOut.push({
      task_id: task.task_id,
      lease_epoch: task.active_attempt.lease_epoch,
      session_id: task.active_attempt.session_id,
      ...evaluation,
    })
  }
  return timedOut
}
