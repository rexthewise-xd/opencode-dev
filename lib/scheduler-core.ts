/**
 * Deterministic DAG scheduler core (Gate 2 / Phase 3).
 *
 * Pure domain logic: no filesystem, network or runtime access. The calling
 * plugin persists `SchedulerState` under the worker-registry lock and decides
 * when to dispatch; every decision here is deterministic so the same state
 * always yields the same schedule.
 *
 * Invariants:
 * - Cycles, duplicate ids and unknown dependencies are rejected at admission.
 * - A failed or abandoned task cascades BLOCKED to all transitive dependents.
 * - Reserved capacity (coordinator/verifier/recovery) is a hard floor: workers
 *   can never consume it, so blocked workers cannot starve verification or
 *   recovery (T-13).
 * - Execution slots are separate from file reservations: stopping a running
 *   attempt frees its slot but never releases its registry file claims.
 * - Every mutation is fenced by the attempt's lease epoch (T-12): a stale
 *   attempt cannot mutate scheduler state.
 */

export type SchedulerRole = "worker" | "verifier" | "coordinator" | "recovery"
export type SchedulerTaskStatus = "pending" | "ready" | "running" | "completed" | "blocked" | "abandoned"

export interface SchedulerTaskSpec {
  task_id: string
  depends_on: string[]
  role: SchedulerRole
  slots: number
  priority: number
}

export interface ActiveAttempt {
  attempt: number
  lease_epoch: number
  session_id: string | null
}

export interface SchedulerTask extends SchedulerTaskSpec {
  status: SchedulerTaskStatus
  sequence: number
  active_attempt: ActiveAttempt | null
  lease_epoch: number
  reason: string | null
}

export interface SchedulerCapacity {
  total_slots: number
  reserved: Record<Exclude<SchedulerRole, "worker">, number>
}

export interface SchedulerDecision {
  at: string
  kind: "admit" | "schedule" | "start" | "complete" | "block" | "abandon" | "stale-rejected"
  task_id: string | null
  detail: string
}

export interface SchedulerState {
  version: 1
  capacity: SchedulerCapacity
  tasks: SchedulerTask[]
  decisions: SchedulerDecision[]
  next_sequence: number
}

const MAX_TASKS = 512
const MAX_DECISIONS = 256
const ROLES = new Set<SchedulerRole>(["worker", "verifier", "coordinator", "recovery"])

export function emptyScheduler(
  capacity: SchedulerCapacity = { total_slots: 4, reserved: { coordinator: 0, verifier: 1, recovery: 1 } },
  now = new Date().toISOString(),
): SchedulerState {
  if (!Number.isInteger(capacity.total_slots) || capacity.total_slots < 1) throw new Error("total_slots must be a positive integer")
  for (const role of ["coordinator", "verifier", "recovery"] as const) {
    const value = capacity.reserved[role] ?? 0
    if (!Number.isInteger(value) || value < 0) throw new Error("reserved." + role + " must be a non-negative integer")
  }
  const reservedTotal = capacity.reserved.coordinator + capacity.reserved.verifier + capacity.reserved.recovery
  if (reservedTotal >= capacity.total_slots) throw new Error("reserved slots must leave at least one worker slot")
  return {
    version: 1,
    capacity: { total_slots: capacity.total_slots, reserved: { ...capacity.reserved } },
    tasks: [],
    decisions: [{ at: now, kind: "admit", task_id: null, detail: "scheduler initialized with " + capacity.total_slots + " slots" }],
    next_sequence: 1,
  }
}

function record(state: SchedulerState, kind: SchedulerDecision["kind"], taskID: string | null, detail: string, now: string): void {
  state.decisions.push({ at: now, kind, task_id: taskID, detail })
  if (state.decisions.length > MAX_DECISIONS) state.decisions.splice(0, state.decisions.length - MAX_DECISIONS)
}

/** Reject duplicate ids, unknown dependencies and cycles. Returns a topological order. */
export function validateDag(specs: Array<Pick<SchedulerTaskSpec, "task_id" | "depends_on">>): string[] {
  const ids = new Set<string>()
  for (const spec of specs) {
    if (!/^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(spec.task_id)) throw new Error("invalid task id '" + spec.task_id + "'")
    if (ids.has(spec.task_id)) throw new Error("duplicate task id '" + spec.task_id + "'")
    ids.add(spec.task_id)
  }
  for (const spec of specs) {
    for (const dependency of spec.depends_on) {
      if (dependency === spec.task_id) throw new Error("task '" + spec.task_id + "' depends on itself")
      if (!ids.has(dependency)) throw new Error("task '" + spec.task_id + "' depends on unknown task '" + dependency + "'")
    }
  }
  // Iterative DFS with colors: 0 unvisited, 1 in stack, 2 done.
  const byID = new Map(specs.map((spec) => [spec.task_id, spec]))
  const color = new Map<string, 0 | 1 | 2>()
  const order: string[] = []
  for (const spec of specs) {
    if (color.get(spec.task_id) === 2) continue
    const stack: Array<{ id: string; index: number }> = [{ id: spec.task_id, index: 0 }]
    color.set(spec.task_id, 1)
    while (stack.length) {
      const frame = stack[stack.length - 1]
      const dependencies = byID.get(frame.id)!.depends_on
      if (frame.index < dependencies.length) {
        const dependency = dependencies[frame.index++]
        const state = color.get(dependency) ?? 0
        if (state === 1) throw new Error("dependency cycle detected through '" + dependency + "'")
        if (state === 0) {
          color.set(dependency, 1)
          stack.push({ id: dependency, index: 0 })
        }
      } else {
        color.set(frame.id, 2)
        order.push(frame.id)
        stack.pop()
      }
    }
  }
  return order
}

export function addTasks(state: SchedulerState, specs: SchedulerTaskSpec[], now = new Date().toISOString()): SchedulerState {
  if (state.tasks.length + specs.length > MAX_TASKS) throw new Error("scheduler task limit exceeded")
  for (const spec of specs) {
    if (!ROLES.has(spec.role)) throw new Error("unknown role '" + spec.role + "' for task '" + spec.task_id + "'")
    if (!Number.isInteger(spec.slots) || spec.slots < 1) throw new Error("task '" + spec.task_id + "' must request a positive slot count")
    if (!Number.isInteger(spec.priority)) throw new Error("task '" + spec.task_id + "' priority must be an integer")
  }
  // Validate the combined graph, not just the new specs.
  validateDag([...state.tasks, ...specs])
  for (const spec of specs) {
    state.tasks.push({
      ...spec,
      depends_on: [...spec.depends_on],
      status: "pending",
      sequence: state.next_sequence++,
      active_attempt: null,
      lease_epoch: 0,
      reason: null,
    })
    record(state, "admit", spec.task_id, "admitted " + spec.role + " with " + spec.slots + " slot(s)", now)
  }
  refreshReady(state)
  return state
}

/** Move pending tasks whose dependencies all completed into the ready queue. */
export function refreshReady(state: SchedulerState): string[] {
  const completed = new Set(state.tasks.filter((task) => task.status === "completed").map((task) => task.task_id))
  const promoted: string[] = []
  for (const task of state.tasks) {
    if (task.status !== "pending") continue
    if (task.depends_on.every((dependency) => completed.has(dependency))) {
      task.status = "ready"
      promoted.push(task.task_id)
    }
  }
  return promoted
}

/** Deterministic order: higher priority first, then admission order. */
export function readyQueue(state: SchedulerState): SchedulerTask[] {
  return state.tasks
    .filter((task) => task.status === "ready")
    .sort((a, b) => b.priority - a.priority || a.sequence - b.sequence)
}

export function runningSlots(state: SchedulerState): { total: number; byRole: Record<SchedulerRole, number> } {
  const byRole: Record<SchedulerRole, number> = { worker: 0, verifier: 0, coordinator: 0, recovery: 0 }
  for (const task of state.tasks) {
    if (task.status === "running") byRole[task.role] += task.slots
  }
  return { total: byRole.worker + byRole.verifier + byRole.coordinator + byRole.recovery, byRole }
}

/**
 * Whether a task may start now. Reserved capacity is a floor for every role
 * other than the candidate's own: a worker can never take the slot reserved for
 * verification, while a verifier may use its own reservation.
 */
export function canStart(state: SchedulerState, task: SchedulerTask): boolean {
  const { total, byRole } = runningSlots(state)
  const free = state.capacity.total_slots - total
  if (free < task.slots) return false
  let neededForOthers = 0
  for (const role of ["coordinator", "verifier", "recovery"] as const) {
    if (role === task.role) continue
    neededForOthers += Math.max(0, (state.capacity.reserved[role] ?? 0) - byRole[role])
  }
  return free - task.slots >= neededForOthers
}

/** Start every ready task that fits, in deterministic order. Returns started ids. */
export function schedule(state: SchedulerState, now = new Date().toISOString()): string[] {
  const started: string[] = []
  for (const task of readyQueue(state)) {
    if (!canStart(state, task)) continue
    task.status = "running"
    task.lease_epoch += 1
    task.active_attempt = { attempt: task.lease_epoch, lease_epoch: task.lease_epoch, session_id: null }
    started.push(task.task_id)
    record(state, "schedule", task.task_id, "started attempt " + task.lease_epoch + " (" + task.role + ")", now)
  }
  return started
}

export function attachSession(state: SchedulerState, taskID: string, leaseEpoch: number, sessionID: string, now = new Date().toISOString()): void {
  const task = assertLeaseEpoch(state, taskID, leaseEpoch, now)
  task.active_attempt!.session_id = sessionID
}

/** Admission of one work package into the scheduler, keyed by assignment id. */
export function admitAssignment(
  state: SchedulerState,
  spec: SchedulerTaskSpec,
  now = new Date().toISOString(),
): SchedulerTask {
  if (state.tasks.some((task) => task.task_id === spec.task_id)) {
    return state.tasks.find((task) => task.task_id === spec.task_id)!
  }
  addTasks(state, [spec], now)
  return state.tasks.find((task) => task.task_id === spec.task_id)!
}

/** Start the assignment's task if capacity allows. Returns its lease epoch or null. */
export function startAssignment(state: SchedulerState, taskID: string, now = new Date().toISOString()): number | null {
  schedule(state, now)
  const task = state.tasks.find((entry) => entry.task_id === taskID)
  return task?.status === "running" ? task.active_attempt!.lease_epoch : null
}

/** Complete the assignment's current attempt (child session succeeded). */
export function completeAssignment(state: SchedulerState, taskID: string, now = new Date().toISOString()): void {
  const task = state.tasks.find((entry) => entry.task_id === taskID)
  if (!task || task.status !== "running" || !task.active_attempt) return
  completeAttempt(state, taskID, task.active_attempt.lease_epoch, now)
}

/** Stop the assignment's current attempt and cascade dependents to BLOCKED. */
export function stopAssignment(
  state: SchedulerState,
  taskID: string,
  status: "blocked" | "abandoned",
  reason: string,
  now = new Date().toISOString(),
): void {
  const task = state.tasks.find((entry) => entry.task_id === taskID)
  if (!task) return
  if (task.status === "running" && task.active_attempt) {
    stopAttempt(state, taskID, task.active_attempt.lease_epoch, status, reason, now)
    return
  }
  if (task.status === "ready" || task.status === "pending") {
    task.status = status
    task.reason = reason
    record(state, status === "blocked" ? "block" : "abandon", taskID, reason, now)
    if (status === "blocked") propagateFailure(state, taskID, "dependency '" + taskID + "' is blocked", now)
  }
}

/** Fencing check: a stale attempt cannot mutate scheduler state (T-12). */
export function assertLeaseEpoch(state: SchedulerState, taskID: string, leaseEpoch: number, now = new Date().toISOString()): SchedulerTask {
  const task = state.tasks.find((entry) => entry.task_id === taskID)
  if (!task) throw new Error("unknown task '" + taskID + "'")
  if (task.status !== "running" || !task.active_attempt || task.active_attempt.lease_epoch !== leaseEpoch) {
    record(state, "stale-rejected", taskID, "STALE_LEASE_EPOCH: presented " + leaseEpoch + ", current " + (task.active_attempt?.lease_epoch ?? "none"), now)
    throw new Error("STALE_LEASE_EPOCH: attempt for '" + taskID + "' with lease epoch " + leaseEpoch + " is no longer current")
  }
  return task
}

export function completeAttempt(state: SchedulerState, taskID: string, leaseEpoch: number, now = new Date().toISOString()): void {
  const task = assertLeaseEpoch(state, taskID, leaseEpoch, now)
  task.status = "completed"
  task.active_attempt = null
  record(state, "complete", taskID, "attempt " + leaseEpoch + " completed; execution slot released", now)
  refreshReady(state)
}

/**
 * Stop one attempt. Its execution slot is released; the task's registry file
 * reservation is deliberately untouched (the registry owns file claims).
 */
export function stopAttempt(
  state: SchedulerState,
  taskID: string,
  leaseEpoch: number,
  status: "blocked" | "abandoned",
  reason: string,
  now = new Date().toISOString(),
): void {
  const task = assertLeaseEpoch(state, taskID, leaseEpoch, now)
  task.status = status
  task.reason = reason
  task.active_attempt = null
  record(state, status === "blocked" ? "block" : "abandon", taskID, reason + "; execution slot released, file reservation unchanged", now)
  if (status === "blocked") propagateFailure(state, taskID, "dependency '" + taskID + "' is blocked", now)
}

/** Cascade BLOCKED to every transitive dependent. Returns the blocked ids. */
export function propagateFailure(state: SchedulerState, taskID: string, reason: string, now = new Date().toISOString()): string[] {
  const blocked: string[] = []
  const queue = [taskID]
  const seen = new Set<string>()
  while (queue.length) {
    const current = queue.shift()!
    for (const task of state.tasks) {
      if (!task.depends_on.includes(current) || seen.has(task.task_id)) continue
      seen.add(task.task_id)
      if (task.status === "completed" || task.status === "abandoned") continue
      task.status = "blocked"
      task.reason = reason
      if (task.active_attempt) task.active_attempt = null
      blocked.push(task.task_id)
      queue.push(task.task_id)
    }
  }
  for (const id of blocked) record(state, "block", id, reason, now)
  return blocked
}

export function normalizeScheduler(value: unknown): SchedulerState {
  const input = value && typeof value === "object" ? value as any : {}
  if (input.version !== 1) throw new Error("unsupported scheduler state version")
  const tasks: SchedulerTask[] = Array.isArray(input.tasks)
    ? input.tasks.map((task: any) => ({
        task_id: String(task.task_id),
        depends_on: Array.isArray(task.depends_on) ? task.depends_on.map(String) : [],
        role: ROLES.has(task.role) ? task.role : (() => { throw new Error("unknown role in persisted task '" + task.task_id + "'") })(),
        slots: Number(task.slots),
        priority: Number(task.priority ?? 0),
        status: task.status,
        sequence: Number(task.sequence),
        active_attempt: task.active_attempt
          ? { attempt: Number(task.active_attempt.attempt), lease_epoch: Number(task.active_attempt.lease_epoch), session_id: task.active_attempt.session_id ?? null }
          : null,
        lease_epoch: Number(task.lease_epoch ?? 0),
        reason: task.reason ?? null,
      }))
    : []
  if (tasks.length > MAX_TASKS) throw new Error("scheduler task limit exceeded")
  validateDag(tasks)
  return {
    version: 1,
    capacity: {
      total_slots: Number(input.capacity?.total_slots ?? 4),
      reserved: {
        coordinator: Number(input.capacity?.reserved?.coordinator ?? 0),
        verifier: Number(input.capacity?.reserved?.verifier ?? 0),
        recovery: Number(input.capacity?.reserved?.recovery ?? 0),
      },
    },
    tasks,
    decisions: Array.isArray(input.decisions) ? input.decisions.slice(-MAX_DECISIONS) : [],
    next_sequence: Number(input.next_sequence ?? tasks.length + 1),
  }
}
