import { Plugin } from "@opencode/plugin"
import { existsSync, readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { parseSliceAuthorization } from "../lib/slice-policy"
import {
  applyWorkerEvent,
  emptyWorkerRegistry,
  hasMatchingWorkerResult,
  mergeWorkerRegistries,
  reconcileWorker,
  type ActiveSlice,
  type WorkerRegistry,
} from "../lib/worker-registry-core"
import {
  attachSession,
  awaitVerification,
  clearTaskAskPending,
  clearTaskMcpPending,
  completeAttempt,
  markTaskAskPending,
  markTaskMcpPending,
  markWatchdogExpired,
  recordRouteUsage,
  recordTaskActivity,
  requeueBlockedTask,
  requestStopAssignment,
  settleVerification,
  stopAttempt,
} from "../lib/scheduler-core"
import { evaluateSchedulerWatchdogs } from "../lib/watchdog"
import {
  readWorkerRegistry,
  withWorkerRegistryLock,
  writeWorkerRegistry,
} from "../lib/worker-registry-store"
import { readScheduler, updateScheduler, writeScheduler } from "../lib/scheduler-store"
import { recoverInterruptedWorktrees } from "../lib/worktree-manager"

type Loose = Record<string, any>
const ID = "worker-registry"
const MAX_RECONCILE = 64

const SAFELY_STOPPED_STATUSES = new Set(["idle", "failed", "interrupted", "deleted"])

function readActiveSlice(root: string): ActiveSlice | null {
  const stateDir = join(root, ".opencode", "state")
  let files: string[] = []
  try { files = readdirSync(stateDir) } catch { return null }
  const active = files
    .filter((file) => /^slice-[A-Za-z0-9_-]+\.md$/.test(file))
    .map((file) => {
      try { return parseSliceAuthorization(readFileSync(join(stateDir, file), "utf8")) }
      catch { return null }
    })
    .filter((value): value is NonNullable<typeof value> => value !== null)
  if (active.length !== 1) return null
  return { sliceId: active[0].sliceId, filesByScope: active[0].filesByScope }
}

export default Plugin.define({
  id: ID,
  async setup(ctx: Loose) {
    const root = typeof ctx?.location?.directory === "string" ? ctx.location.directory : process.cwd()
    const stateDir = join(root, ".opencode", "state")
    if (!existsSync(stateDir)) return
    // Phase 9B: reconcile interrupted worktree create/integrate/remove records
    // before the event loop starts; never deletes dirty user work.
    try {
      const recovered = await recoverInterruptedWorktrees(root)
      if (recovered.recovered.length) {
        console.info("[worker-registry] recovered interrupted worktrees:", recovered.recovered.map((entry) => entry.assignment_id + ":" + entry.from_phase + "->" + entry.to_phase).join(", "))
      }
    } catch (error) {
      console.warn("[worker-registry] worktree recovery skipped:", error instanceof Error ? error.message : String(error))
    }
    if (typeof ctx?.event?.subscribe !== "function") {
      console.warn("[worker-registry] event stream unavailable; plugin disabled")
      return
    }

    const file = join(stateDir, "worker-registry.json")
    // Missing state may be initialized. Malformed or unreadable state is not
    // silently replaced: write enforcement will fail closed until repaired.
    let registry = await readWorkerRegistry(file, true)
    const now = new Date().toISOString()
    if (typeof ctx?.session?.get === "function") {
      const knownSessions = new Set(registry.workers.map((worker) => worker.session_id))
      const dispatchWorkers = registry.assignments
        .filter((assignment) => (assignment.status === "dispatched" || (assignment.status === "blocked" && !assignment.claimed_session_id))
          && assignment.dispatch_session_id && !knownSessions.has(assignment.dispatch_session_id))
        .map((assignment) => ({
          session_id: assignment.dispatch_session_id!,
          agent: assignment.target_agent,
          status: "unknown" as const,
          slice_id: assignment.slice_id,
          assignment_id: assignment.assignment_id,
          owned_files: [],
          parent_id: null,
          started_at: assignment.created_at,
          last_seen_at: assignment.updated_at,
          last_event: "assignment.dispatched",
        }))
      const candidates = [...registry.workers, ...dispatchWorkers]
        .filter((worker) => worker.status === "active" || worker.status === "stale" || worker.status === "unknown")
        .slice(-MAX_RECONCILE)
      const reconciled = await Promise.all(candidates.map(async (worker) => {
        try {
          const result = await ctx.session.get({ sessionID: worker.session_id })
          return reconcileWorker(worker, result?.data ?? result ?? null)
        } catch {
          return reconcileWorker(worker, null)
        }
      }))
      const byID = new Map(reconciled.map((worker) => [worker.session_id, worker]))
      const workers = [
        ...registry.workers.map((worker) => byID.get(worker.session_id) ?? worker),
        ...reconciled.filter((worker) => !knownSessions.has(worker.session_id)),
      ]
      const reconciledByID = new Map(workers.map((worker) => [worker.session_id, worker]))
      const assignments = registry.assignments.map((assignment) => {
        if (assignment.status !== "claimed" && assignment.status !== "dispatched") return assignment
        const sessionID = assignment.claimed_session_id ?? assignment.dispatch_session_id
        if (!sessionID) return assignment
        const worker = reconciledByID.get(sessionID)
        if (!worker) return assignment
        if (worker.last_event === "startup.reconcile.execution.succeeded") {
          const validResult = assignment.status === "claimed" && hasMatchingWorkerResult(assignment, sessionID)
          return {
            ...assignment,
            status: validResult ? "ready_for_verification" as const : "blocked" as const,
            updated_at: now,
          }
        }
        // Only positively confirmed terminal outcomes mark the assignment blocked.
        // "stale" (failed/missing session lookup) is not proof of termination.
        if (["failed", "interrupted", "deleted"].includes(worker.status)
          || (assignment.status === "dispatched" && worker.status === "idle")) {
          return { ...assignment, status: "blocked" as const, updated_at: now }
        }
        return assignment
      })
      registry = { ...registry, updated_at: now, workers, assignments }
    }
    // Release scheduler slots for assignments whose child session is terminal
    // and replay interrupted verification verdicts under the deterministic lock
    // order (worker-registry.json.lock -> scheduler.json.lock).
    try {
      const schedulerFile = join(stateDir, "scheduler.json")
      if (existsSync(schedulerFile)) {
        await withWorkerRegistryLock(file + ".lock", async () => {
          await withWorkerRegistryLock(schedulerFile + ".lock", async () => {
            const diskRegistry = await readWorkerRegistry(file, true)
            const merged = mergeWorkerRegistries(diskRegistry, registry, now)
            const state = await readScheduler(schedulerFile, true)
            let changed = false
            let regChanged = false
            const updatedAssignments = [...merged.assignments]

            const clearRetryMarker = (assignmentId: string) => {
              const idx = updatedAssignments.findIndex((entry) => entry.assignment_id === assignmentId)
              if (idx >= 0 && updatedAssignments[idx].pending_retry_from_lease_epoch !== null) {
                updatedAssignments[idx] = { ...updatedAssignments[idx], pending_retry_from_lease_epoch: null, updated_at: now }
                regChanged = true
              }
            }

            // Dispatch recovery (Instruction 028):
            // 1) Incomplete reservation: reg=dispatching (no session_id) with dispatch_lease_epoch
            //    while scheduler is still at pre-dispatch epoch (lease_epoch === expected - 1) and
            //    has no active attempt -> safe rollback to ready.
            // 2) Committed session identity: reg=dispatched (with dispatch_session_id and
            //    dispatch_lease_epoch) while scheduler is running at matching epoch with
            //    active_attempt.session_id === null -> attach exact session_id so positive-stop
            //    reconciliation can run.
            for (const assignment of updatedAssignments) {
              const dispatchEpoch = assignment.dispatch_lease_epoch
              if (dispatchEpoch === undefined || dispatchEpoch === null) continue
              if (!Number.isInteger(dispatchEpoch) || dispatchEpoch < 1) {
                console.warn("[worker-registry] dispatch replay skipped for", assignment.assignment_id, "malformed dispatch_lease_epoch")
                continue
              }
              const task = state.tasks.find((entry) => entry.task_id === assignment.assignment_id)
              if (assignment.status === "dispatching" && !assignment.dispatch_session_id) {
                if (!task) {
                  console.warn("[worker-registry] dispatch reservation rollback skipped for", assignment.assignment_id, "missing scheduler task")
                  continue
                }
                if (task.lease_epoch === dispatchEpoch - 1 && !task.active_attempt
                  && (task.status === "ready" || task.status === "pending")) {
                  const idx = updatedAssignments.findIndex((entry) => entry.assignment_id === assignment.assignment_id)
                  if (idx >= 0) {
                    updatedAssignments[idx] = {
                      ...updatedAssignments[idx],
                      status: "ready",
                      dispatch_nonce: null,
                      dispatch_lease_epoch: null,
                      dispatch_ambiguous_reason: null,
                      updated_at: now,
                    }
                    regChanged = true
                  }
                  continue
                }
                if (task.status === "running" && task.lease_epoch === dispatchEpoch && task.active_attempt) {
                  // Reservation succeeded on both stores; session.create outcome may be unknown.
                  // Retain dispatching state and scheduler slot (fail closed, never auto-redispatch).
                  console.warn("[worker-registry] dispatch reservation retained for", assignment.assignment_id, "session.create outcome unknown at epoch", dispatchEpoch)
                  continue
                }
                console.warn("[worker-registry] dispatch reservation conflict for", assignment.assignment_id, "reg_epoch=" + dispatchEpoch + " sched_epoch=" + task.lease_epoch + " sched_status=" + task.status)
                continue
              }
              if (assignment.status === "dispatched" && assignment.dispatch_session_id) {
                if (!task) {
                  console.warn("[worker-registry] dispatch attach skipped for", assignment.assignment_id, "missing scheduler task")
                  continue
                }
                if (task.lease_epoch !== dispatchEpoch) {
                  console.warn("[worker-registry] dispatch attach skipped for", assignment.assignment_id, "epoch mismatch reg=" + dispatchEpoch + " sched=" + task.lease_epoch)
                  continue
                }
                if (task.status === "running" && task.active_attempt) {
                  if (task.active_attempt.session_id === assignment.dispatch_session_id) {
                    continue // Already attached (idempotent).
                  }
                  if (task.active_attempt.session_id) {
                    console.warn("[worker-registry] dispatch attach conflict for", assignment.assignment_id, "active session=" + task.active_attempt.session_id + " vs reg=" + assignment.dispatch_session_id)
                    continue
                  }
                  attachSession(state, task.task_id, dispatchEpoch, assignment.dispatch_session_id, now)
                  changed = true
                }
              }
            }

            // First replay any pending durable retry markers (Cases A–D).
            for (const assignment of updatedAssignments) {
              const marker = assignment.pending_retry_from_lease_epoch
              if (marker === undefined || marker === null) continue
              if (!Number.isInteger(marker) || marker < 1) {
                console.warn("[worker-registry] retry replay skipped for", assignment.assignment_id, "malformed marker")
                continue
              }
              const task = state.tasks.find((entry) => entry.task_id === assignment.assignment_id)
              if (!task) {
                console.warn("[worker-registry] retry replay skipped for", assignment.assignment_id, "missing scheduler task")
                continue
              }
              // Case C: newer attempt already exists -> clear obsolete marker without mutating newer attempt.
              if (task.lease_epoch > marker) {
                clearRetryMarker(assignment.assignment_id)
                continue
              }
              // Case D: scheduler epoch lower than marker -> conflict, preserve both states.
              if (task.lease_epoch < marker) {
                console.warn("[worker-registry] retry replay skipped for", assignment.assignment_id, "scheduler epoch lower than marker", task.lease_epoch, "<", marker)
                continue
              }
              // Case B: scheduler requeue already succeeded at the same epoch.
              if (assignment.status === "ready" && (task.status === "ready" || task.status === "pending")) {
                clearRetryMarker(assignment.assignment_id)
                continue
              }
              // Case A: registry ready, scheduler still blocked at exact marker epoch -> replay requeue.
              if (assignment.status === "ready" && task.status === "blocked") {
                const reason = assignment.close_reason?.startsWith("retry: ") ? assignment.close_reason : "retry: startup replay"
                requeueBlockedTask(state, task.task_id, reason, now)
                changed = true
                clearRetryMarker(assignment.assignment_id)
                continue
              }
              console.warn("[worker-registry] retry replay skipped for", assignment.assignment_id, "incompatible state reg=" + assignment.status + " sched=" + task.status)
            }

            const clearAbandonMarker = (assignmentId: string) => {
              const idx = updatedAssignments.findIndex((entry) => entry.assignment_id === assignmentId)
              if (idx >= 0 && updatedAssignments[idx].pending_abandon_from_lease_epoch !== null) {
                updatedAssignments[idx] = { ...updatedAssignments[idx], pending_abandon_from_lease_epoch: null, updated_at: now }
                regChanged = true
              }
            }

            // Replay any pending durable abandonment markers (Cases A–F).
            for (const assignment of updatedAssignments) {
              const marker = assignment.pending_abandon_from_lease_epoch
              if (marker === undefined || marker === null) continue
              if (!Number.isInteger(marker) || marker < 0) {
                console.warn("[worker-registry] abandon replay skipped for", assignment.assignment_id, "malformed marker")
                continue
              }
              if (assignment.status !== "abandoned") {
                console.warn("[worker-registry] abandon replay skipped for", assignment.assignment_id, "assignment status=" + assignment.status)
                continue
              }
              const task = state.tasks.find((entry) => entry.task_id === assignment.assignment_id)
              if (!task) {
                console.warn("[worker-registry] abandon replay skipped for", assignment.assignment_id, "missing scheduler task")
                continue
              }
              // Case A: scheduler already terminal abandoned with no active attempt -> idempotent cleanup.
              if (task.status === "abandoned" && !task.active_attempt) {
                clearAbandonMarker(assignment.assignment_id)
                continue
              }
              if (task.active_attempt && task.active_attempt.lease_epoch !== task.lease_epoch) {
                console.warn("[worker-registry] abandon replay skipped for", assignment.assignment_id, "lease epoch conflict")
                continue
              }
              // Case E: newer scheduler epoch does NOT prove abandonment was superseded.
              if (task.lease_epoch > marker) {
                console.warn("[worker-registry] abandon replay conflict for", assignment.assignment_id, "scheduler epoch newer than marker", task.lease_epoch, ">", marker)
                continue
              }
              // Case F: older epoch -> fail closed, preserve both states.
              if (task.lease_epoch < marker) {
                console.warn("[worker-registry] abandon replay skipped for", assignment.assignment_id, "scheduler epoch lower than marker", task.lease_epoch, "<", marker)
                continue
              }
              // Case B: matching epoch, no active attempt, compatible nonterminal state.
              if (!task.active_attempt && (task.status === "ready" || task.status === "pending" || task.status === "blocked" || task.status === "awaiting_verification")) {
                const reason = assignment.close_reason ? "abandoned: " + assignment.close_reason : "abandoned: startup replay"
                if (task.status === "blocked") {
                  task.status = "abandoned"
                  task.reason = reason
                } else {
                  requestStopAssignment(state, task.task_id, marker, "abandoned", reason, now)
                }
                changed = true
                clearAbandonMarker(assignment.assignment_id)
                continue
              }
              // Case C / D: active running attempt.
              if (task.status === "running" && task.active_attempt) {
                // Case D: active attempt without session_id -> never infer non-execution.
                if (!task.active_attempt.session_id) {
                  console.warn("[worker-registry] abandon replay retained slot for", assignment.assignment_id, "active attempt has no session_id")
                  continue
                }
                const reason = assignment.close_reason ? "abandoned: " + assignment.close_reason : "abandoned: startup replay"
                const worker = merged.workers.find((entry) => entry.session_id === task.active_attempt!.session_id)
                const safelyStopped = worker !== undefined && SAFELY_STOPPED_STATUSES.has(worker.status)
                if (safelyStopped) {
                  stopAttempt(state, task.task_id, task.active_attempt.lease_epoch, "abandoned", "assignment abandoned (worker " + worker.status + ")", now)
                  changed = true
                  clearAbandonMarker(assignment.assignment_id)
                } else if (!task.active_attempt.stop_requested_at || task.active_attempt.stop_disposition !== "abandoned") {
                  requestStopAssignment(state, task.task_id, marker, "abandoned", reason, now)
                  changed = true
                }
                continue
              }
              console.warn("[worker-registry] abandon replay skipped for", assignment.assignment_id, "incompatible scheduler status=" + task.status)
            }

            for (const task of state.tasks) {
              const assignment = updatedAssignments.find((entry) => entry.assignment_id === task.task_id)
              if (!assignment) continue

              // Interrupted verification replay: only when registry carries an
              // explicit verification outcome AND immutable (session_id, lease_epoch)
              // identity matching the current registry and scheduler state.
              if (assignment.verification_outcome === "pass" || assignment.verification_outcome === "fail") {
                const expectedOutcomeStatus = assignment.verification_outcome === "pass" ? "completed" : "blocked"
                if (assignment.status !== expectedOutcomeStatus) {
                  console.warn("[worker-registry] verification replay skipped for", task.task_id, "outcome/status mismatch")
                  continue
                }
                if (task.status === expectedOutcomeStatus) continue
                const verifiedSession = assignment.verified_worker_session_id
                const verifiedEpoch = assignment.verified_lease_epoch
                if (!verifiedSession || !Number.isInteger(verifiedEpoch)) {
                  console.warn("[worker-registry] verification replay skipped for", task.task_id, "missing verified identity fields")
                  continue
                }
                if (assignment.claimed_session_id !== verifiedSession || !hasMatchingWorkerResult(assignment, verifiedSession)) {
                  console.warn("[worker-registry] verification replay skipped for", task.task_id, "worker session or result provenance mismatch")
                  continue
                }
                const currentEpoch = task.status === "running" && task.active_attempt
                  ? task.active_attempt.lease_epoch
                  : task.lease_epoch
                if (currentEpoch !== verifiedEpoch) {
                  console.warn("[worker-registry] verification replay skipped for", task.task_id, "stale lease epoch", verifiedEpoch, "vs", currentEpoch)
                  continue
                }
                if (task.status === "awaiting_verification") {
                  settleVerification(
                    state,
                    task.task_id,
                    assignment.verification_outcome === "pass",
                    "replayed verification " + assignment.verification_outcome.toUpperCase() + " recorded",
                    now,
                    verifiedEpoch,
                  )
                  changed = true
                  continue
                }
                if (task.status === "running" && task.active_attempt?.session_id === verifiedSession) {
                  settleVerification(
                    state,
                    task.task_id,
                    assignment.verification_outcome === "pass",
                    "replayed verification " + assignment.verification_outcome.toUpperCase() + " recorded",
                    now,
                    verifiedEpoch,
                  )
                  changed = true
                  continue
                }
                console.warn("[worker-registry] verification replay skipped for", task.task_id, "incompatible scheduler status=" + task.status)
                continue
              }

              if (task.status !== "running" || !task.active_attempt?.session_id) continue
              // Require positive stop evidence for the exact session ID bound to
              // this active attempt before releasing any scheduler slot. Assignment
              // status ("blocked"/"abandoned") alone is never proof of termination.
              const worker = merged.workers.find((entry) => entry.session_id === task.active_attempt!.session_id)
              const safelyStopped = worker !== undefined && SAFELY_STOPPED_STATUSES.has(worker.status)
              if (!safelyStopped) continue
              if (assignment.status === "ready_for_verification") {
                // Worker slot is released, but dependents stay gated until independent PASS.
                awaitVerification(state, task.task_id, task.active_attempt.lease_epoch, now)
                changed = true
              } else if (assignment.status === "completed") {
                completeAttempt(state, task.task_id, task.active_attempt.lease_epoch, now)
                changed = true
              } else if (assignment.status === "blocked" || assignment.status === "abandoned") {
                stopAttempt(state, task.task_id, task.active_attempt.lease_epoch, assignment.status === "blocked" ? "blocked" : "abandoned", "assignment " + assignment.status + " (worker " + worker.status + ")", now)
                changed = true
                if (assignment.status === "abandoned") clearAbandonMarker(assignment.assignment_id)
              } else if (task.active_attempt.stop_requested_at) {
                stopAttempt(state, task.task_id, task.active_attempt.lease_epoch, task.active_attempt.stop_disposition ?? "blocked", task.active_attempt.stop_reason ?? "worker " + worker.status, now)
                changed = true
              }
            }

            if (changed) await writeScheduler(schedulerFile, state)
            if (regChanged) {
              registry = { ...merged, updated_at: now, assignments: updatedAssignments }
              await writeWorkerRegistry(file, registry)
            } else {
              registry = merged
            }
          })
        })
      }
    } catch (error) {
      console.warn("[worker-registry] scheduler update failed:", error instanceof Error ? error.message : String(error))
    }

    let timer: ReturnType<typeof setTimeout> | undefined
    let writeQueue = Promise.resolve()
    let closed = false

    const persistNow = async () => {
      await withWorkerRegistryLock(file + ".lock", async () => {
        const disk = await readWorkerRegistry(file, true)
        registry = mergeWorkerRegistries(disk, registry)
        await writeWorkerRegistry(file, registry)
      })
    }

    const persist = () => {
      if (closed) return writeQueue
      if (timer) clearTimeout(timer)
      timer = setTimeout(() => {
        timer = undefined
        writeQueue = writeQueue.then(persistNow).catch((error) => {
          console.warn("[worker-registry] persist failed; write gate remains closed:", error instanceof Error ? error.message : String(error))
        })
      }, 250)
      timer.unref?.()
      return writeQueue
    }

    await persistNow()

    const schedulerFile = join(stateDir, "scheduler.json")
    const schedulerSessionEvent = async (type: string, data: Record<string, any>) => {
      if (!existsSync(schedulerFile)) return
      const sessionID = typeof data.sessionID === "string" ? data.sessionID : ""
      if (!sessionID) return
      try {
        await updateScheduler(schedulerFile, (state) => {
          const task = state.tasks.find((entry) => entry.status === "running" && entry.active_attempt?.session_id === sessionID)
          if (!task?.active_attempt) return state
          const epoch = task.active_attempt.lease_epoch
          const at = new Date().toISOString()
          if (type === "permission.asked") {
            markTaskAskPending(state, task.task_id, epoch, at)
          } else if (type === "permission.replied") {
            clearTaskAskPending(state, task.task_id, epoch, at)
          } else if (type === "mcp.status.changed" || type === "experimental.mcp.event") {
            // In-flight MCP activity is provisional until a subsequent tool/step event.
            markTaskMcpPending(state, task.task_id, epoch, at)
          } else if (["session.tool.success", "session.tool.failed", "session.tool.called", "session.step.started"].includes(type)) {
            recordTaskActivity(state, task.task_id, epoch, at)
            clearTaskMcpPending(state, task.task_id, epoch, at)
          } else if (type === "session.step.ended") {
            recordTaskActivity(state, task.task_id, epoch, at)
            const tokens = data.tokens && typeof data.tokens === "object" ? data.tokens : {}
            const totalTokens = (Number(tokens.input) || 0) + (Number(tokens.output) || 0) + (Number(tokens.reasoning) || 0)
            const model = data.model && typeof data.model === "object" ? data.model : null
            const routeId = model?.providerID && (model?.id || model?.modelID)
              ? `${model.providerID}:${model.id ?? model.modelID}`
              : null
            if (routeId && totalTokens > 0) recordRouteUsage(state, routeId, totalTokens, at)
          } else if (["session.text.ended", "session.inbox.delivered"].includes(type)) {
            recordTaskActivity(state, task.task_id, epoch, at)
          }
          return state
        })
      } catch (error) {
        console.warn("[worker-registry] scheduler watchdog event update failed:", error instanceof Error ? error.message : String(error))
      }
    }
    const watchdog = setInterval(() => {
      if (closed || !existsSync(schedulerFile)) return
      void updateScheduler(schedulerFile, (state) => {
        for (const expired of evaluateSchedulerWatchdogs(state, new Date().toISOString())) {
          const task = state.tasks.find((entry) => entry.task_id === expired.task_id)
          if (!task?.active_attempt || task.active_attempt.lease_epoch !== expired.lease_epoch) continue
          if (!expired.timeout_kind || !expired.detail) continue
          markWatchdogExpired(state, expired.task_id, expired.lease_epoch, expired.timeout_kind, expired.detail, new Date().toISOString())
        }
        return state
      }).catch((error) => {
        console.warn("[worker-registry] watchdog evaluation failed:", error instanceof Error ? error.message : String(error))
      })
    }, 15_000)
    watchdog.unref?.()

    const controller = new AbortController()
    void (async () => {
      try {
        for await (const event of ctx.event.subscribe({ signal: controller.signal })) {
          if (event?.location && event.location.directory !== root) continue
          const type = String(event?.type ?? "")
          if (![
            "session.step.started",
            "session.text.ended",
            "session.step.ended",
            "session.idle",
            "session.execution.succeeded",
            "session.execution.failed",
            "session.execution.interrupted",
            "session.deleted",
            "session.tool.called",
            "session.tool.success",
            "session.tool.failed",
            "permission.asked",
            "permission.replied",
            "mcp.status.changed",
            "experimental.mcp.event",
            "session.inbox.delivered",
          ].includes(type)) continue
          const data = event?.data ?? {}
          const eventNow = new Date().toISOString()
          if ([
            "session.step.started",
            "session.text.ended",
            "session.step.ended",
            "session.idle",
            "session.execution.succeeded",
            "session.execution.failed",
            "session.execution.interrupted",
            "session.deleted",
          ].includes(type)) {
            const disk = await readWorkerRegistry(file, true)
            registry = mergeWorkerRegistries(disk, registry, eventNow)
            const slice = type === "session.step.started" ? readActiveSlice(root) : null
            registry = applyWorkerEvent(registry, { type, data }, slice, eventNow)
            persist()
          }
          await schedulerSessionEvent(type, data)
          if (["session.execution.succeeded", "session.execution.failed", "session.execution.interrupted", "session.deleted"].includes(type) && existsSync(schedulerFile)) {
            const sessionID = typeof data.sessionID === "string" ? data.sessionID : ""
            if (sessionID) {
              try {
                await withWorkerRegistryLock(file + ".lock", async () => {
                  await withWorkerRegistryLock(schedulerFile + ".lock", async () => {
                    const disk = await readWorkerRegistry(file, true)
                    const mergedReg = mergeWorkerRegistries(disk, registry, eventNow)
                    const state = await readScheduler(schedulerFile, true)
                    let schedChanged = false
                    let regChanged = false
                    const nextAssignments = [...mergedReg.assignments]
                    for (const task of state.tasks) {
                      if (task.status !== "running" || task.active_attempt?.session_id !== sessionID) continue
                      const idx = nextAssignments.findIndex((entry) => entry.assignment_id === task.task_id)
                      if (idx < 0) continue
                      const assignment = nextAssignments[idx]
                      if (assignment.status === "ready_for_verification") {
                        awaitVerification(state, task.task_id, task.active_attempt.lease_epoch, eventNow)
                        schedChanged = true
                      } else if (assignment.status === "completed") {
                        completeAttempt(state, task.task_id, task.active_attempt.lease_epoch, eventNow)
                        schedChanged = true
                      } else if (assignment.status === "blocked" || assignment.status === "abandoned") {
                        stopAttempt(state, task.task_id, task.active_attempt.lease_epoch, assignment.status, "assignment " + assignment.status, eventNow)
                        schedChanged = true
                        if (assignment.status === "abandoned" && assignment.pending_abandon_from_lease_epoch !== null) {
                          nextAssignments[idx] = { ...assignment, pending_abandon_from_lease_epoch: null, updated_at: eventNow }
                          regChanged = true
                        }
                      }
                    }
                    if (schedChanged) await writeScheduler(schedulerFile, state)
                    if (regChanged) {
                      const nextRegistry = { ...mergedReg, updated_at: eventNow, assignments: nextAssignments }
                      await writeWorkerRegistry(file, nextRegistry)
                      registry = nextRegistry
                    }
                  })
                })
              } catch (error) {
                console.warn("[worker-registry] scheduler terminal sync failed:", error instanceof Error ? error.message : String(error))
              }
            }
          }
        }
      } catch (error) {
        if (!controller.signal.aborted) {
          console.warn("[worker-registry] event stream ended; write gate remains fail-closed:", error instanceof Error ? error.message : String(error))
        }
      }
    })()

    console.info("[worker-registry] durable worker state active for", root)
    return async () => {
      closed = true
      controller.abort()
      clearInterval(watchdog)
      if (timer) clearTimeout(timer)
      await writeQueue
      await persistNow()
    }
  },
})
