import { Plugin } from "@opencode/plugin"
import { existsSync, readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { parseSliceAuthorization } from "../lib/slice-policy"
import {
  applyWorkerEvent,
  emptyWorkerRegistry,
  mergeWorkerRegistries,
  reconcileWorker,
  type ActiveSlice,
  type WorkerRegistry,
} from "../lib/worker-registry-core"
import { completeAttempt, stopAttempt } from "../lib/scheduler-core"
import {
  readWorkerRegistry,
  withWorkerRegistryLock,
  writeWorkerRegistry,
} from "../lib/worker-registry-store"
import { updateScheduler } from "../lib/scheduler-store"

type Loose = Record<string, any>
const ID = "worker-registry"
const MAX_RECONCILE = 64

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
          return {
            ...assignment,
            status: assignment.worker_result ? "ready_for_verification" as const : "blocked" as const,
            updated_at: now,
          }
        }
        if (["failed", "interrupted", "deleted", "stale"].includes(worker.status)
          || (assignment.status === "dispatched" && worker.status === "idle")) {
          return { ...assignment, status: "blocked" as const, updated_at: now }
        }
        return assignment
      })
      registry = { ...registry, updated_at: now, workers, assignments }
    }
    // Release scheduler slots for assignments whose child session is terminal.
    // Execution slots are separate from registry file claims: completing or
    // blocking here never releases the assignment's reserved files.
    try {
      const schedulerFile = join(stateDir, "scheduler.json")
      if (existsSync(schedulerFile)) {
        await updateScheduler(schedulerFile, (state) => {
          for (const task of state.tasks) {
            if (task.status !== "running" || !task.active_attempt?.session_id) continue
            const assignment = registry.assignments.find((entry) => entry.assignment_id === task.task_id)
            if (!assignment) continue
            if (assignment.status === "ready_for_verification" || assignment.status === "completed") {
              completeAttempt(state, task.task_id, task.active_attempt.lease_epoch, now)
            } else if (assignment.status === "blocked" || assignment.status === "abandoned") {
              stopAttempt(state, task.task_id, task.active_attempt.lease_epoch, assignment.status === "blocked" ? "blocked" : "abandoned", "assignment " + assignment.status, now)
            }
          }
          return state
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
          ].includes(type)) continue
          const data = event?.data ?? {}
          const disk = await readWorkerRegistry(file, true)
          registry = mergeWorkerRegistries(disk, registry)
          const slice = type === "session.step.started" ? readActiveSlice(root) : null
          registry = applyWorkerEvent(registry, { type, data }, slice)
          persist()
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
      if (timer) clearTimeout(timer)
      await writeQueue
      await persistNow()
    }
  },
})
