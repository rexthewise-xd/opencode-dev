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
import { join, resolve } from "node:path"
import { AGENT_CAPABILITIES } from "./agent-capabilities"
import { readProvidersRegistry } from "./provider-registry"
import { readyQueue, runningSlots, stopAssignment, type SchedulerState } from "./scheduler-core"
import { readScheduler, updateScheduler } from "./scheduler-store"
import { abandonWorkPackage, type WorkerRegistry } from "./worker-registry-core"
import { readWorkerRegistry, updateWorkerRegistry } from "./worker-registry-store"
import { readWorktreeRegistry, type WorktreeRegistry } from "./worktree-manager"

export interface OperationalSnapshot {
  generated_at: string
  workspace_root: string
  task_assignment_tree: Array<{
    assignment_id: string
    target_agent: string
    status: string
    dispatch_session_id: string | null
    claimed_session_id: string | null
    writable_paths: string[]
    verification_outcome: string | null
    close_reason: string | null
  }>
  dependency_graph: {
    capacity: SchedulerState["capacity"]
    running_slots: ReturnType<typeof runningSlots>
    ready_queue: string[]
    tasks: Array<{
      task_id: string
      depends_on: string[]
      role: string
      status: string
      lease_epoch: number
      active_session_id: string | null
      reason: string | null
    }>
    recent_decisions: SchedulerState["decisions"]
  }
  role_contracts: typeof AGENT_CAPABILITIES
  configured_providers: Array<{ provider_id: string; models: Array<{ model_id: string; variant: string }> }>
  active_sessions: WorkerRegistry["workers"]
  resource_claims: WorkerRegistry["conflicts"]
  worktree_boundaries: WorktreeRegistry["worktrees"]
  pending_verification: string[]
  failures_and_abandoned: Array<{ assignment_id: string; status: string; reason: string | null }>
}

export async function buildOperationalSnapshot(workspaceRoot: string): Promise<OperationalSnapshot> {
  const root = resolve(workspaceRoot)
  const stateDir = join(root, ".opencode", "state")

  const registry = await readWorkerRegistry(join(stateDir, "worker-registry.json"), true)
  const scheduler = await readScheduler(join(stateDir, "scheduler.json"), true)
  const worktrees = await readWorktreeRegistry(root)
  const providers = await readProvidersRegistry(root)

  return {
    generated_at: new Date().toISOString(),
    workspace_root: root,
    task_assignment_tree: registry.assignments.map((a) => ({
      assignment_id: a.assignment_id,
      target_agent: a.target_agent,
      status: a.status,
      dispatch_session_id: a.dispatch_session_id ?? null,
      claimed_session_id: a.claimed_session_id ?? null,
      writable_paths: a.writable_paths,
      verification_outcome: a.verification_outcome ?? null,
      close_reason: a.close_reason ?? null,
    })),
    dependency_graph: {
      capacity: scheduler.capacity,
      running_slots: runningSlots(scheduler),
      ready_queue: readyQueue(scheduler).map((t) => t.task_id),
      tasks: scheduler.tasks.map((t) => ({
        task_id: t.task_id,
        depends_on: t.depends_on,
        role: t.role,
        status: t.status,
        lease_epoch: t.lease_epoch,
        active_session_id: t.active_attempt?.session_id ?? null,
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
    pending_verification: registry.assignments
      .filter((a) => a.status === "ready_for_verification")
      .map((a) => a.assignment_id),
    failures_and_abandoned: registry.assignments
      .filter((a) => a.status === "blocked" || a.status === "abandoned")
      .map((a) => ({ assignment_id: a.assignment_id, status: a.status, reason: a.close_reason ?? null })),
  }
}

export interface GuardedControlResult {
  action: "abandon_assignment" | "request_verification"
  assignment_id: string
  status: string
  active_worker_session_terminated: false
  note: string
}

/**
 * Guarded operational control: obeys lifecycle rules and never implies that
 * scheduler/registry state transitions terminate a live worker session.
 */
export async function executeGuardedControl(input: {
  workspaceRoot: string
  action: "abandon_assignment" | "request_verification"
  assignmentId: string
  actor: string
  reason: string
}): Promise<GuardedControlResult> {
  const root = resolve(input.workspaceRoot)
  const stateDir = join(root, ".opencode", "state")
  const registryFile = join(stateDir, "worker-registry.json")
  const schedulerFile = join(stateDir, "scheduler.json")

  if (input.action === "abandon_assignment") {
    const nextReg = await updateWorkerRegistry(registryFile, (current) =>
      abandonWorkPackage(current, {
        assignmentID: input.assignmentId,
        actor: input.actor,
        reason: input.reason,
      }),
    )
    const updated = nextReg.assignments.find((a) => a.assignment_id === input.assignmentId)
    await updateScheduler(schedulerFile, (state) => {
      stopAssignment(state, input.assignmentId, "abandoned", "guarded control abandon: " + input.reason)
      return state
    })
    return {
      action: "abandon_assignment",
      assignment_id: input.assignmentId,
      status: updated?.status ?? "unknown",
      active_worker_session_terminated: false,
      note: "Assignment abandoned in registry and scheduler slot released; any live OpenCode worker session is NOT terminated by this control.",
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
