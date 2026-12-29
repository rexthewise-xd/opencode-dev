/**
 * Phase 12 — Operational visibility (read-only JSON snapshot) & guarded controls.
 *
 * Exposes a unified read-only view across the control-plane hub (`worker-registry.json`,
 * `scheduler.json`, `worktrees.json`, `providers.json`, and `AGENT_CAPABILITIES`)
 * without duplicating telemetry.
 *
 * Guarded controls obey lifecycle rules and explicitly clarify that pausing
 * admission or stopping scheduler admission NEVER terminates a live worker session.
 */
import { existsSync } from "node:fs"
import { readFile } from "node:fs/promises"
import { join, resolve } from "node:path"
import { AGENT_CAPABILITIES, getAgentCapability } from "./agent-capabilities"
import { readProvidersRegistry } from "./provider-registry"
import { pauseAdmission, readyQueue, requestStopAssignment, requeueBlockedTask, routeCapacityPressure, runningSlots, schedule, type SchedulerState } from "./scheduler-core"
import { readScheduler, updateScheduler, writeScheduler } from "./scheduler-store"
import { abandonWorkPackage, reassignWorkPackage, retryWorkPackage, type WorkerRegistry } from "./worker-registry-core"
import { readWorkerRegistry, updateWorkerRegistry, withWorkerRegistryLock, writeWorkerRegistry } from "./worker-registry-store"
import { readWorktreeRegistry, type WorktreeRegistry } from "./worktree-manager"

export interface OperationalSnapshot {
  generated_at: string
  workspace_root: string
  task_assignment_tree: Array<{
    assignment_id: string
    slice_id: string
    target_agent: string
    selected_profile: string
    role_contract: ReturnType<typeof getAgentCapability> | null
    logical_model: string | null
    actual_model: string | null
    status: string
    dispatch_session_id: string | null
    claimed_session_id: string | null
    writable_paths: string[]
    worktree_boundary: { worktree_path: string; branch: string; cargo_target_dir: string; phase: string } | null
    verification_outcome: string | null
    close_reason: string | null
    created_at: string
    updated_at: string
  }>
  dependency_graph: {
    admission_paused: boolean
    capacity: SchedulerState["capacity"]
    running_slots: ReturnType<typeof runningSlots>
    ready_queue: string[]
    tasks: Array<{
      task_id: string
      depends_on: string[]
      role: string
      status: string
      lease_epoch: number
      attempts: number
      max_attempts: number
      active_session_id: string | null
      watchdog_expired_kind: string | null
      reason: string | null
    }>
    recent_decisions: SchedulerState["decisions"]
  }
  role_contracts: typeof AGENT_CAPABILITIES
  configured_providers: Array<{ provider_id: string; models: Array<{ model_id: string; variant: string }> }>
  active_sessions: WorkerRegistry["workers"]
  resource_claims: WorkerRegistry["conflicts"]
  worktree_boundaries: WorktreeRegistry["worktrees"]
  budget_and_usage: {
    observed_requests: number | null
    observed_cost_usd: number | null
    rpm_tpm_pressure: string | null
    source: string | null
  }
  pending_verification: string[]
  remediation_candidates: string[]
  failures_and_abandoned: Array<{ assignment_id: string; status: string; reason: string | null }>
  event_timeline: Array<{ at: string; source: "scheduler" | "assignment" | "worktree"; id: string | null; detail: string }>
}

async function readProfileDeclaredModel(workspaceRoot: string, agent: string): Promise<string | null> {
  const candidates = [
    join(workspaceRoot, "agents", agent + ".md"),
    process.env.OPENCODE_CONFIG_DIR ? join(process.env.OPENCODE_CONFIG_DIR, "agents", agent + ".md") : "",
  ].filter(Boolean)
  for (const file of candidates) {
    if (!existsSync(file)) continue
    try {
      const content = await readFile(file, "utf8")
      const match = content.match(/^model:\s*(\S+)\s*$/m)
      if (match) return match[1]
    } catch {
      /* ignore unreadable profile */
    }
  }
  return null
}

export async function buildOperationalSnapshot(workspaceRoot: string): Promise<OperationalSnapshot> {
  const root = resolve(workspaceRoot)
  const stateDir = join(root, ".opencode", "state")

  const registry = await readWorkerRegistry(join(stateDir, "worker-registry.json"), true)
  const scheduler = await readScheduler(join(stateDir, "scheduler.json"), true)
  const worktrees = await readWorktreeRegistry(root)
  const providers = await readProvidersRegistry(root)

  const worktreeByAssignment = new Map(worktrees.worktrees.map((w) => [w.assignment_id, w]))
  const modelCache = new Map<string, string | null>()
  for (const a of registry.assignments) {
    if (!modelCache.has(a.target_agent)) {
      modelCache.set(a.target_agent, await readProfileDeclaredModel(root, a.target_agent))
    }
  }

  const timeline: OperationalSnapshot["event_timeline"] = [
    ...scheduler.decisions.slice(-20).map((d) => ({
      at: d.at,
      source: "scheduler" as const,
      id: d.task_id,
      detail: `${d.kind}: ${d.detail}`,
    })),
    ...registry.assignments.map((a) => ({
      at: a.updated_at,
      source: "assignment" as const,
      id: a.assignment_id,
      detail: `status=${a.status}${a.verification_outcome ? ` verify=${a.verification_outcome}` : ""}`,
    })),
    ...worktrees.worktrees.map((w) => ({
      at: w.updated_at,
      source: "worktree" as const,
      id: w.assignment_id,
      detail: `phase=${w.phase} branch=${w.branch}`,
    })),
  ].sort((a, b) => a.at.localeCompare(b.at)).slice(-40)

  return {
    generated_at: new Date().toISOString(),
    workspace_root: root,
    task_assignment_tree: registry.assignments.map((a) => {
      const wt = worktreeByAssignment.get(a.assignment_id)
      return {
        assignment_id: a.assignment_id,
        slice_id: a.slice_id,
        target_agent: a.target_agent,
        selected_profile: a.target_agent,
        role_contract: getAgentCapability(a.target_agent)
          ? { agent: a.target_agent, ...getAgentCapability(a.target_agent) }
          : null,
        logical_model: modelCache.get(a.target_agent) ?? null,
        // Actual runtime model is only reported when telemetry evidence attests it.
        actual_model: null,
        status: a.status,
        dispatch_session_id: a.dispatch_session_id ?? null,
        claimed_session_id: a.claimed_session_id ?? null,
        writable_paths: a.writable_paths,
        worktree_boundary: wt
          ? { worktree_path: wt.worktree_path, branch: wt.branch, cargo_target_dir: wt.cargo_target_dir, phase: wt.phase }
          : null,
        verification_outcome: a.verification_outcome ?? null,
        close_reason: a.close_reason ?? null,
        created_at: a.created_at,
        updated_at: a.updated_at,
      }
    }),
    dependency_graph: {
      admission_paused: scheduler.admission_paused,
      capacity: scheduler.capacity,
      running_slots: runningSlots(scheduler),
      ready_queue: readyQueue(scheduler).map((t) => t.task_id),
      tasks: scheduler.tasks.map((t) => ({
        task_id: t.task_id,
        depends_on: t.depends_on,
        role: t.role,
        status: t.status,
        lease_epoch: t.lease_epoch,
        attempts: t.attempts,
        max_attempts: t.max_attempts,
        active_session_id: t.active_attempt?.session_id ?? null,
        watchdog_expired_kind: t.active_attempt?.watchdog_expired_kind ?? null,
        reason: t.reason,
      })),
      recent_decisions: scheduler.decisions.slice(-20),
    },
    role_contracts: AGENT_CAPABILITIES,
    configured_providers: (providers?.providers ?? []).map((p) => ({
      provider_id: p.provider_id,
      models: p.models.map((m) => ({ model_id: m.model_id, variant: m.variant })),
    })),
    active_sessions: registry.workers,
    resource_claims: registry.conflicts,
    worktree_boundaries: worktrees.worktrees,
    budget_and_usage: (() => {
      const pressureMap = routeCapacityPressure(scheduler)
      const routes = Object.entries(pressureMap)
      const pressureSummary = routes.length
        ? routes
            .map(([route, p]) => `${route}:rpm=${p.rpm_used}/${p.rpm_limit ?? "unknown"},tpm=${p.tpm_used}/${p.tpm_limit ?? "unknown"}`)
            .join("; ")
        : null
      return {
        // Unknown usage/cost stays null unless live telemetry/spool evidence is wired.
        observed_requests: routes.reduce((sum, [, p]) => sum + p.rpm_used, 0) || null,
        observed_cost_usd: null,
        rpm_tpm_pressure: pressureSummary,
        source: pressureSummary ? "scheduler.route_samples" : null,
      }
    })(),
    pending_verification: registry.assignments
      .filter((a) => a.status === "ready_for_verification")
      .map((a) => a.assignment_id),
    remediation_candidates: registry.assignments
      .filter((a) => a.status === "blocked" && a.verification_outcome === "fail")
      .map((a) => a.assignment_id),
    failures_and_abandoned: registry.assignments
      .filter((a) => a.status === "blocked" || a.status === "abandoned")
      .map((a) => ({ assignment_id: a.assignment_id, status: a.status, reason: a.close_reason ?? null })),
    event_timeline: timeline,
  }
}

export type GuardedControlAction =
  | "pause_admission"
  | "resume_scheduling"
  | "cancel_assignment"
  | "reassign_assignment"
  | "retry_assignment"
  | "abandon_assignment"
  | "request_verification"

export interface GuardedControlResult {
  action: GuardedControlAction
  assignment_id: string
  status: string
  active_worker_session_terminated: false
  note: string
}

/**
 * Guarded operational control: obeys lifecycle rules and never implies that
 * scheduler/registry state transitions terminate a live worker session.
 */
function canonicalTaskLeaseEpoch(task: SchedulerState["tasks"][number]): number {
  if (task.active_attempt && task.active_attempt.lease_epoch !== task.lease_epoch) {
    throw new Error("LEASE_EPOCH_CONFLICT: task '" + task.task_id + "' lease_epoch=" + task.lease_epoch + " disagrees with active_attempt.lease_epoch=" + task.active_attempt.lease_epoch)
  }
  return task.lease_epoch
}

function applyAbandonSchedulerTransition(
  state: SchedulerState,
  assignmentId: string,
  expectedEpoch: number,
  reason: string,
): { pending_stop: boolean; terminal: boolean } {
  const task = state.tasks.find((t) => t.task_id === assignmentId)
  if (!task) {
    throw new Error("MISSING_SCHEDULER_TASK: scheduler task '" + assignmentId + "' does not exist")
  }
  canonicalTaskLeaseEpoch(task)
  if (task.status === "abandoned" && !task.active_attempt) {
    return { pending_stop: false, terminal: true }
  }
  if (task.status === "blocked") {
    if (task.lease_epoch !== expectedEpoch) {
      throw new Error("STALE_LEASE_EPOCH: task '" + assignmentId + "' lease epoch " + expectedEpoch + " is no longer current")
    }
    task.status = "abandoned"
    task.reason = reason
    return { pending_stop: false, terminal: true }
  }
  const res = requestStopAssignment(state, assignmentId, expectedEpoch, "abandoned", reason)
  return { pending_stop: res.pending_stop, terminal: !res.pending_stop && task.status === "abandoned" && !task.active_attempt }
}

export async function executeGuardedControl(input: {
  workspaceRoot: string
  action: GuardedControlAction
  assignmentId: string
  actor: string
  reason: string
  targetAgent?: string
  verificationAgent?: string
}): Promise<GuardedControlResult> {
  const root = resolve(input.workspaceRoot)
  const stateDir = join(root, ".opencode", "state")
  const registryFile = join(stateDir, "worker-registry.json")
  const schedulerFile = join(stateDir, "scheduler.json")

  if (input.action === "pause_admission" || input.action === "resume_scheduling") {
    const paused = input.action === "pause_admission"
    await updateScheduler(schedulerFile, (state) => {
      pauseAdmission(state, paused, new Date().toISOString())
      if (!paused) schedule(state, new Date().toISOString())
      return state
    })
    return {
      action: input.action,
      assignment_id: input.assignmentId,
      status: paused ? "admission_paused" : "admission_resumed",
      active_worker_session_terminated: false,
      note: paused
        ? "New admissions are refused; live worker sessions and their scheduler slots are untouched."
        : "Scheduling admission resumed; live worker sessions were not modified.",
    }
  }

function canonicalTaskLeaseEpoch(task: SchedulerState["tasks"][number]): number {
  if (task.active_attempt && task.active_attempt.lease_epoch !== task.lease_epoch) {
    throw new Error("LEASE_EPOCH_CONFLICT: task '" + task.task_id + "' lease_epoch=" + task.lease_epoch + " disagrees with active_attempt.lease_epoch=" + task.active_attempt.lease_epoch)
  }
  return task.lease_epoch
}

function isSchedulerTaskTerminalAbandoned(state: SchedulerState, assignmentId: string): boolean {
  const task = state.tasks.find((t) => t.task_id === assignmentId)
  return Boolean(task && task.status === "abandoned" && !task.active_attempt)
}

function applyAbandonSchedulerTransition(
  state: SchedulerState,
  assignmentId: string,
  expectedEpoch: number,
  reason: string,
): { pending_stop: boolean; terminal: boolean } {
  const task = state.tasks.find((t) => t.task_id === assignmentId)
  if (!task) {
    throw new Error("MISSING_SCHEDULER_TASK: scheduler task '" + assignmentId + "' does not exist")
  }
  canonicalTaskLeaseEpoch(task)
  if (task.status === "abandoned" && !task.active_attempt) {
    return { pending_stop: false, terminal: true }
  }
  if (task.status === "blocked") {
    if (task.lease_epoch !== expectedEpoch) {
      throw new Error("STALE_LEASE_EPOCH: task '" + assignmentId + "' lease epoch " + expectedEpoch + " is no longer current")
    }
    task.status = "abandoned"
    task.reason = reason
    return { pending_stop: false, terminal: true }
  }
  const res = requestStopAssignment(state, assignmentId, expectedEpoch, "abandoned", reason)
  return { pending_stop: res.pending_stop, terminal: !res.pending_stop && task.status === "abandoned" && !task.active_attempt }
}

  if (input.action === "cancel_assignment") {
    const result = await withWorkerRegistryLock(registryFile + ".lock", async () => {
      return withWorkerRegistryLock(schedulerFile + ".lock", async () => {
        const currentReg = await readWorkerRegistry(registryFile, false)
        const currentSched = await readScheduler(schedulerFile, true)
        const target = currentReg.assignments.find((a) => a.assignment_id === input.assignmentId)
        if (!target) throw new Error("cannot cancel unknown assignment '" + input.assignmentId + "'")
        if (target.status !== "ready" && target.status !== "dispatching") {
          throw new Error("cancel_assignment is only valid pre-claim (ready/dispatching); current status=" + target.status)
        }
        const task = currentSched.tasks.find((t) => t.task_id === input.assignmentId)
        if (!task) {
          throw new Error("MISSING_SCHEDULER_TASK: scheduler task '" + input.assignmentId + "' does not exist")
        }
        const fromEpoch = canonicalTaskLeaseEpoch(task)
        const nextReg = abandonWorkPackage(currentReg, {
          assignmentID: input.assignmentId,
          actor: input.actor,
          reason: "cancelled: " + input.reason,
          abandonFromLeaseEpoch: fromEpoch,
        })
        const schedRes = applyAbandonSchedulerTransition(currentSched, input.assignmentId, fromEpoch, "guarded control cancel: " + input.reason)
        await writeWorkerRegistry(registryFile, nextReg)
        await writeScheduler(schedulerFile, currentSched)
        let finalReg = nextReg
        if (schedRes.terminal) {
          finalReg = {
            ...nextReg,
            assignments: nextReg.assignments.map((a) =>
              a.assignment_id === input.assignmentId ? { ...a, pending_abandon_from_lease_epoch: null } : a),
          }
          await writeWorkerRegistry(registryFile, finalReg)
        }
        return {
          assignment: finalReg.assignments.find((a) => a.assignment_id === input.assignmentId),
          pendingStop: schedRes.pending_stop,
          terminal: schedRes.terminal,
        }
      })
    })
    return {
      action: "cancel_assignment",
      assignment_id: input.assignmentId,
      status: result.assignment?.status ?? "unknown",
      active_worker_session_terminated: false,
      note: result.pendingStop
        ? "Stop requested for assignment; execution slot remains reserved pending confirmed worker termination. Any running OpenCode session is NOT terminated by this control."
        : "Unclaimed assignment cancelled and scheduler task stopped; any running OpenCode session is NOT terminated by this control.",
    }
  }

  if (input.action === "retry_assignment") {
    // Deterministic lock order: worker-registry.json.lock -> scheduler.json.lock.
    // Validate and compute BOTH transitions before writing either store.
    // Persist registry with pending_retry_from_lease_epoch marker first, then
    // persist scheduler requeue, then clear the marker so crashes at either
    // boundary are deterministically recoverable on startup.
    const updated = await withWorkerRegistryLock(registryFile + ".lock", async () => {
      return withWorkerRegistryLock(schedulerFile + ".lock", async () => {
        const currentReg = await readWorkerRegistry(registryFile, false)
        const currentSched = await readScheduler(schedulerFile, true)
        const task = currentSched.tasks.find((t) => t.task_id === input.assignmentId)
        const fromEpoch = task?.lease_epoch ?? null
        const nextReg = retryWorkPackage(currentReg, {
          assignmentID: input.assignmentId,
          actor: input.actor,
          reason: input.reason,
          retryFromLeaseEpoch: fromEpoch,
        })
        const nextSched = requeueBlockedTask(currentSched, input.assignmentId, "retry: " + input.reason)
        await writeWorkerRegistry(registryFile, nextReg)
        await writeScheduler(schedulerFile, nextSched)
        const clearedReg: WorkerRegistry = {
          ...nextReg,
          assignments: nextReg.assignments.map((a) =>
            a.assignment_id === input.assignmentId ? { ...a, pending_retry_from_lease_epoch: null } : a),
        }
        await writeWorkerRegistry(registryFile, clearedReg)
        return clearedReg.assignments.find((a) => a.assignment_id === input.assignmentId)
      })
    })
    return {
      action: "retry_assignment",
      assignment_id: input.assignmentId,
      status: updated?.status ?? "unknown",
      active_worker_session_terminated: false,
      note: "Blocked assignment reset to ready for fresh dispatch; prior lease epochs remain fenced.",
    }
  }

  if (input.action === "reassign_assignment") {
    if (!input.targetAgent) throw new Error("reassign_assignment requires targetAgent")
    const updated = await withWorkerRegistryLock(registryFile + ".lock", async () => {
      return withWorkerRegistryLock(schedulerFile + ".lock", async () => {
        const currentReg = await readWorkerRegistry(registryFile, false)
        const currentSched = await readScheduler(schedulerFile, true)
        const task = currentSched.tasks.find((t) => t.task_id === input.assignmentId)
        if (!task) {
          throw new Error("MISSING_SCHEDULER_TASK: scheduler task '" + input.assignmentId + "' does not exist")
        }
        canonicalTaskLeaseEpoch(task)
        const needsRequeue = task.status === "blocked"
        if (!needsRequeue && task.status !== "ready" && task.status !== "pending") {
          throw new Error("cannot reassign assignment '" + input.assignmentId + "' while scheduler task is in incompatible status=" + task.status)
        }
        const fromEpoch = needsRequeue ? task.lease_epoch : null
        const nextReg = reassignWorkPackage(currentReg, {
          assignmentID: input.assignmentId,
          actor: input.actor,
          targetAgent: input.targetAgent!,
          verificationAgent: input.verificationAgent,
          reason: input.reason,
          retryFromLeaseEpoch: fromEpoch,
        })
        if (needsRequeue) {
          const nextSched = requeueBlockedTask(currentSched, input.assignmentId, "retry: reassigned to " + input.targetAgent)
          await writeWorkerRegistry(registryFile, nextReg)
          await writeScheduler(schedulerFile, nextSched)
          const clearedReg: WorkerRegistry = {
            ...nextReg,
            assignments: nextReg.assignments.map((a) =>
              a.assignment_id === input.assignmentId ? { ...a, pending_retry_from_lease_epoch: null } : a),
          }
          await writeWorkerRegistry(registryFile, clearedReg)
          return clearedReg.assignments.find((a) => a.assignment_id === input.assignmentId)
        }
        await writeWorkerRegistry(registryFile, nextReg)
        return nextReg.assignments.find((a) => a.assignment_id === input.assignmentId)
      })
    })
    return {
      action: "reassign_assignment",
      assignment_id: input.assignmentId,
      status: updated?.status ?? "unknown",
      active_worker_session_terminated: false,
      note: "Assignment reassigned to '" + input.targetAgent + "' and marked ready for dispatch.",
    }
  }

  if (input.action === "abandon_assignment") {
    const result = await withWorkerRegistryLock(registryFile + ".lock", async () => {
      return withWorkerRegistryLock(schedulerFile + ".lock", async () => {
        const currentReg = await readWorkerRegistry(registryFile, false)
        const currentSched = await readScheduler(schedulerFile, true)
        const task = currentSched.tasks.find((t) => t.task_id === input.assignmentId)
        if (!task) {
          throw new Error("MISSING_SCHEDULER_TASK: scheduler task '" + input.assignmentId + "' does not exist")
        }
        const fromEpoch = canonicalTaskLeaseEpoch(task)
        const nextReg = abandonWorkPackage(currentReg, {
          assignmentID: input.assignmentId,
          actor: input.actor,
          reason: input.reason,
          abandonFromLeaseEpoch: fromEpoch,
        })
        const schedRes = applyAbandonSchedulerTransition(currentSched, input.assignmentId, fromEpoch, "guarded control abandon: " + input.reason)
        await writeWorkerRegistry(registryFile, nextReg)
        await writeScheduler(schedulerFile, currentSched)
        let finalReg = nextReg
        if (schedRes.terminal) {
          finalReg = {
            ...nextReg,
            assignments: nextReg.assignments.map((a) =>
              a.assignment_id === input.assignmentId ? { ...a, pending_abandon_from_lease_epoch: null } : a),
          }
          await writeWorkerRegistry(registryFile, finalReg)
        }
        return {
          assignment: finalReg.assignments.find((a) => a.assignment_id === input.assignmentId),
          pendingStop: schedRes.pending_stop,
          terminal: schedRes.terminal,
        }
      })
    })
    return {
      action: "abandon_assignment",
      assignment_id: input.assignmentId,
      status: result.assignment?.status ?? "unknown",
      active_worker_session_terminated: false,
      note: result.pendingStop
        ? "Stop requested for assignment; execution slot remains reserved pending confirmed worker termination. Any live OpenCode worker session is NOT terminated by this control."
        : "Assignment abandoned in registry and scheduler slot released; any live OpenCode worker session is NOT terminated by this control.",
    }
  }

  // request_verification: only valid when the assignment is ready_for_verification.
  const registry = await readWorkerRegistry(registryFile, true)
  const assignment = registry.assignments.find((a) => a.assignment_id === input.assignmentId)
  if (!assignment) throw new Error("unknown assignment '" + input.assignmentId + "'")
  if (assignment.status !== "ready_for_verification") {
    throw new Error(
      "assignment '" + input.assignmentId + "' is not eligible for verification (status=" + assignment.status + ")",
    )
  }
  return {
    action: "request_verification",
    assignment_id: input.assignmentId,
    status: assignment.status,
    active_worker_session_terminated: false,
    note: "Verification eligibility confirmed for ready_for_verification assignment.",
  }
}
