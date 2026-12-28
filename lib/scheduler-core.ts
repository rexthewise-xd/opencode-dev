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
export type SchedulerTaskStatus = "pending" | "ready" | "running" | "awaiting_verification" | "completed" | "blocked" | "abandoned"

export interface SchedulerTaskSpec {
  task_id: string
  depends_on: string[]
  role: SchedulerRole
  slots: number
  priority: number
  max_attempts?: number
}

export interface ActiveAttempt {
  attempt: number
  lease_epoch: number
  session_id: string | null
  started_at: string | null
  last_activity_at: string | null
  pending_ask_at: string | null
  pending_mcp_at: string | null
  watchdog_expired_at: string | null
  watchdog_expired_kind: "ask_inactivity" | "mcp_inactivity" | "wall_clock" | "inactivity" | null
  stop_requested_at?: string | null
  stop_disposition?: "blocked" | "abandoned" | null
  stop_reason?: string | null
}

export interface SchedulerTask extends SchedulerTaskSpec {
  status: SchedulerTaskStatus
  sequence: number
  active_attempt: ActiveAttempt | null
  lease_epoch: number
  attempts: number
  max_attempts: number
  reason: string | null
}

export interface RouteCapacityLimit {
  rpm?: number | null
  tpm?: number | null
}

export interface RouteCapacitySample {
  route_id: string
  at: string
  tokens: number
}

export interface SchedulerCapacity {
  total_slots: number
  reserved: Record<Exclude<SchedulerRole, "worker">, number>
  route_limits?: Record<string, RouteCapacityLimit>
}

export interface SchedulerDecision {
  at: string
  kind: "admit" | "schedule" | "start" | "complete" | "block" | "abandon" | "stale-rejected" | "pause" | "resume" | "requeue"
  task_id: string | null
  detail: string
}

export interface SchedulerState {
  version: 1
  capacity: SchedulerCapacity
  /** Phase 12 guarded control: refuses new admissions without touching live sessions. */
  admission_paused: boolean
  tasks: SchedulerTask[]
  decisions: SchedulerDecision[]
  /** Rolling 60s route request/token samples for Phase 3/4A RPM/TPM admission. */
  route_samples?: RouteCapacitySample[]
  next_sequence: number
}

const MAX_TASKS = 512
const MAX_DECISIONS = 256
const DEFAULT_MAX_ATTEMPTS = 3
const MAX_ATTEMPTS_CAP = 10
const ROLES = new Set<SchedulerRole>(["worker", "verifier", "coordinator", "recovery"])
const TASK_STATUSES = new Set<SchedulerTaskStatus>(["pending", "ready", "running", "awaiting_verification", "completed", "blocked", "abandoned"])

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
    capacity: {
      total_slots: capacity.total_slots,
      reserved: { ...capacity.reserved },
      ...(capacity.route_limits ? { route_limits: { ...capacity.route_limits } } : {}),
    },
    admission_paused: false,
    tasks: [],
    decisions: [{ at: now, kind: "admit", task_id: null, detail: "scheduler initialized with " + capacity.total_slots + " slots" }],
    route_samples: [],
    next_sequence: 1,
  }
}

const ROUTE_WINDOW_MS = 60_000
const MAX_ROUTE_SAMPLES = 512

export function pruneRouteSamples(state: SchedulerState, now = new Date().toISOString()): RouteCapacitySample[] {
  const cutoff = Date.parse(now) - ROUTE_WINDOW_MS
  const samples = (state.route_samples ?? []).filter((s) => {
    const ts = Date.parse(s.at)
    return Number.isFinite(ts) && ts >= cutoff
  })
  state.route_samples = samples.slice(-MAX_ROUTE_SAMPLES)
  return state.route_samples
}

export function recordRouteUsage(state: SchedulerState, routeId: string, tokens = 0, now = new Date().toISOString()): void {
  const samples = pruneRouteSamples(state, now)
  samples.push({ route_id: routeId, at: now, tokens: Math.max(0, Math.floor(tokens)) })
  state.route_samples = samples.slice(-MAX_ROUTE_SAMPLES)
}

export function routeCapacityPressure(
  state: SchedulerState,
  now = new Date().toISOString(),
): Record<string, { rpm_used: number; rpm_limit: number | null; tpm_used: number; tpm_limit: number | null; pressure: number | null }> {
  const samples = pruneRouteSamples(state, now)
  const limits = state.capacity.route_limits ?? {}
  const routes = new Set<string>([...Object.keys(limits), ...samples.map((s) => s.route_id)])
  const result: Record<string, { rpm_used: number; rpm_limit: number | null; tpm_used: number; tpm_limit: number | null; pressure: number | null }> = {}
  for (const route of routes) {
    const routeSamples = samples.filter((s) => s.route_id === route)
    const rpmUsed = routeSamples.length
    const tpmUsed = routeSamples.reduce((acc, s) => acc + s.tokens, 0)
    const limit = limits[route]
    const rpmLimit = typeof limit?.rpm === "number" && limit.rpm > 0 ? limit.rpm : null
    const tpmLimit = typeof limit?.tpm === "number" && limit.tpm > 0 ? limit.tpm : null
    const ratios: number[] = []
    if (rpmLimit !== null) ratios.push(rpmUsed / rpmLimit)
    if (tpmLimit !== null) ratios.push(tpmUsed / tpmLimit)
    result[route] = {
      rpm_used: rpmUsed,
      rpm_limit: rpmLimit,
      tpm_used: tpmUsed,
      tpm_limit: tpmLimit,
      pressure: ratios.length ? Math.max(...ratios) : null,
    }
  }
  return result
}

export function canAdmitRouteCapacity(state: SchedulerState, routeId: string, estimatedTokens = 0, now = new Date().toISOString()): boolean {
  const limit = state.capacity.route_limits?.[routeId]
  if (!limit) return true
  const entry = routeCapacityPressure(state, now)[routeId]
  if (!entry) return true
  if (entry.rpm_limit !== null && entry.rpm_used + 1 > entry.rpm_limit) return false
  if (entry.tpm_limit !== null && entry.tpm_used + Math.max(0, estimatedTokens) > entry.tpm_limit) return false
  return true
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
    if (spec.max_attempts !== undefined && (!Number.isInteger(spec.max_attempts) || spec.max_attempts < 1 || spec.max_attempts > MAX_ATTEMPTS_CAP)) {
      throw new Error("task '" + spec.task_id + "' max_attempts must be 1.." + MAX_ATTEMPTS_CAP)
    }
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
      attempts: 0,
      max_attempts: spec.max_attempts ?? DEFAULT_MAX_ATTEMPTS,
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
    if (task.attempts >= task.max_attempts) {
      task.status = "blocked"
      task.reason = "RETRY_LIMIT_EXCEEDED: max_attempts=" + task.max_attempts
      record(state, "block", task.task_id, task.reason, now)
      propagateFailure(state, task.task_id, "dependency '" + task.task_id + "' is blocked", now)
      continue
    }
    task.status = "running"
    task.lease_epoch += 1
    task.attempts += 1
    task.active_attempt = {
      attempt: task.lease_epoch, lease_epoch: task.lease_epoch, session_id: null,
      started_at: now, last_activity_at: now, pending_ask_at: null, pending_mcp_at: null,
      watchdog_expired_at: null, watchdog_expired_kind: null,
      stop_requested_at: null, stop_disposition: null, stop_reason: null,
    }
    started.push(task.task_id)
    record(state, "schedule", task.task_id, "started attempt " + task.lease_epoch + " (" + task.role + ")", now)
  }
  return started
}

export function attachSession(state: SchedulerState, taskID: string, leaseEpoch: number, sessionID: string, now = new Date().toISOString()): void {
  const task = assertLeaseEpoch(state, taskID, leaseEpoch, now)
  task.active_attempt!.session_id = sessionID
  task.active_attempt!.last_activity_at = now
}

export function recordTaskActivity(state: SchedulerState, taskID: string, leaseEpoch: number, now = new Date().toISOString()): void {
  const task = assertLeaseEpoch(state, taskID, leaseEpoch, now)
  task.active_attempt!.last_activity_at = now
}

export function markTaskAskPending(state: SchedulerState, taskID: string, leaseEpoch: number, now = new Date().toISOString()): void {
  const task = assertLeaseEpoch(state, taskID, leaseEpoch, now)
  task.active_attempt!.pending_ask_at = now
  task.active_attempt!.last_activity_at = now
}

export function clearTaskAskPending(state: SchedulerState, taskID: string, leaseEpoch: number, now = new Date().toISOString()): void {
  const task = assertLeaseEpoch(state, taskID, leaseEpoch, now)
  task.active_attempt!.pending_ask_at = null
  task.active_attempt!.last_activity_at = now
}

export function markTaskMcpPending(state: SchedulerState, taskID: string, leaseEpoch: number, now = new Date().toISOString()): void {
  const task = assertLeaseEpoch(state, taskID, leaseEpoch, now)
  task.active_attempt!.pending_mcp_at = now
  task.active_attempt!.last_activity_at = now
}

export function clearTaskMcpPending(state: SchedulerState, taskID: string, leaseEpoch: number, now = new Date().toISOString()): void {
  const task = assertLeaseEpoch(state, taskID, leaseEpoch, now)
  task.active_attempt!.pending_mcp_at = null
  task.active_attempt!.last_activity_at = now
}

export function markWatchdogExpired(
  state: SchedulerState,
  taskID: string,
  leaseEpoch: number,
  kind: NonNullable<ActiveAttempt["watchdog_expired_kind"]>,
  detail: string,
  now = new Date().toISOString(),
): void {
  const task = assertLeaseEpoch(state, taskID, leaseEpoch, now)
  if (task.active_attempt!.watchdog_expired_at) return
  task.active_attempt!.watchdog_expired_at = now
  task.active_attempt!.watchdog_expired_kind = kind
  record(state, "block", taskID, "WATCHDOG_TIMEOUT " + kind + ": " + detail + "; execution slot retained pending reconciliation", now)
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

/** Stop the assignment's current attempt only if the caller's expected lease epoch matches. */
export function stopAssignment(
  state: SchedulerState,
  taskID: string,
  expectedLeaseEpoch: number | null,
  status: "blocked" | "abandoned",
  reason: string,
  now = new Date().toISOString(),
): void {
  const task = state.tasks.find((entry) => entry.task_id === taskID)
  if (!task) return
  if (task.status === "running" && task.active_attempt) {
    if (expectedLeaseEpoch === null || expectedLeaseEpoch === undefined) {
      record(state, "stale-rejected", taskID, "STALE_LEASE_EPOCH: missing expected epoch for running task (current " + task.active_attempt.lease_epoch + ")", now)
      throw new Error("STALE_LEASE_EPOCH: expected lease epoch is required to stop running task '" + taskID + "'")
    }
    stopAttempt(state, taskID, expectedLeaseEpoch, status, reason, now)
    return
  }
  if (task.status === "ready" || task.status === "pending" || task.status === "awaiting_verification") {
    if (expectedLeaseEpoch !== null && expectedLeaseEpoch !== undefined && task.lease_epoch !== expectedLeaseEpoch) {
      record(state, "stale-rejected", taskID, "STALE_LEASE_EPOCH: presented " + expectedLeaseEpoch + ", current " + task.lease_epoch, now)
      throw new Error("STALE_LEASE_EPOCH: task '" + taskID + "' lease epoch " + expectedLeaseEpoch + " is no longer current")
    }
    task.status = status
    task.reason = reason
    record(state, status === "blocked" ? "block" : "abandon", taskID, reason, now)
    if (status === "blocked") propagateFailure(state, taskID, "dependency '" + taskID + "' is blocked", now)
  }
}

/**
 * Request a stop for an active attempt without releasing its scheduler slot.
 * Slot release happens only when a matching terminal event confirms execution
 * has stopped (or via an explicit epoch-fenced pre-execution release).
 */
export function requestStopAttempt(
  state: SchedulerState,
  taskID: string,
  leaseEpoch: number,
  disposition: "blocked" | "abandoned",
  reason: string,
  now = new Date().toISOString(),
): void {
  const task = assertLeaseEpoch(state, taskID, leaseEpoch, now)
  const attempt = task.active_attempt!
  if (!attempt.stop_requested_at) {
    attempt.stop_requested_at = now
    attempt.stop_disposition = disposition
    attempt.stop_reason = reason
  } else if (disposition === "abandoned" && attempt.stop_disposition !== "abandoned") {
    attempt.stop_disposition = "abandoned"
  }
  record(state, disposition === "blocked" ? "block" : "abandon", taskID, "STOP_REQUESTED (" + disposition + "): " + reason + "; execution slot retained pending termination confirmation", now)
  if (disposition === "blocked") propagateFailure(state, taskID, "dependency '" + taskID + "' is blocked", now)
}

/** Request a stop for an assignment; retains capacity if an active attempt exists. */
export function requestStopAssignment(
  state: SchedulerState,
  taskID: string,
  expectedLeaseEpoch: number | null,
  disposition: "blocked" | "abandoned",
  reason: string,
  now = new Date().toISOString(),
): { pending_stop: boolean } {
  const task = state.tasks.find((entry) => entry.task_id === taskID)
  if (!task) return { pending_stop: false }
  if (task.status === "running" && task.active_attempt) {
    if (expectedLeaseEpoch === null || expectedLeaseEpoch === undefined) {
      record(state, "stale-rejected", taskID, "STALE_LEASE_EPOCH: missing expected epoch for running task (current " + task.active_attempt.lease_epoch + ")", now)
      throw new Error("STALE_LEASE_EPOCH: expected lease epoch is required to stop running task '" + taskID + "'")
    }
    requestStopAttempt(state, taskID, expectedLeaseEpoch, disposition, reason, now)
    return { pending_stop: true }
  }
  if (task.status === "ready" || task.status === "pending" || task.status === "awaiting_verification") {
    if (expectedLeaseEpoch !== null && expectedLeaseEpoch !== undefined && task.lease_epoch !== expectedLeaseEpoch) {
      record(state, "stale-rejected", taskID, "STALE_LEASE_EPOCH: presented " + expectedLeaseEpoch + ", current " + task.lease_epoch, now)
      throw new Error("STALE_LEASE_EPOCH: task '" + taskID + "' lease epoch " + expectedLeaseEpoch + " is no longer current")
    }
    task.status = disposition
    task.reason = reason
    record(state, disposition === "blocked" ? "block" : "abandon", taskID, reason, now)
    if (disposition === "blocked") propagateFailure(state, taskID, "dependency '" + taskID + "' is blocked", now)
  }
  return { pending_stop: false }
}

function failedDependencyReason(state: SchedulerState, task: SchedulerTask): string | null {
  for (const dep of task.depends_on) {
    const upstream = state.tasks.find((entry) => entry.task_id === dep)
    if (!upstream || upstream.status !== "completed") {
      return "dependency '" + dep + "' is not completed (status=" + (upstream?.status ?? "missing") + ")"
    }
  }
  return null
}

function finalizeStoppedAttempt(
  state: SchedulerState,
  task: SchedulerTask,
  leaseEpoch: number,
  disposition: "blocked" | "abandoned",
  reason: string,
  now: string,
): void {
  task.status = disposition
  task.reason = reason
  task.active_attempt = null
  record(state, disposition === "blocked" ? "block" : "abandon", task.task_id, "attempt " + leaseEpoch + " finalized as " + disposition + ": " + reason + "; execution slot released", now)
  if (disposition === "blocked") propagateFailure(state, task.task_id, "dependency '" + task.task_id + "' is blocked", now)
}

/** Release the execution slot for independent verification without unlocking dependents. */
export function awaitVerification(state: SchedulerState, taskID: string, leaseEpoch: number, now = new Date().toISOString()): void {
  const task = assertLeaseEpoch(state, taskID, leaseEpoch, now)
  const attempt = task.active_attempt!
  if (attempt.stop_requested_at) {
    finalizeStoppedAttempt(state, task, leaseEpoch, attempt.stop_disposition ?? "blocked", attempt.stop_reason ?? "stop requested before verification", now)
    return
  }
  const depError = failedDependencyReason(state, task)
  if (depError) {
    finalizeStoppedAttempt(state, task, leaseEpoch, "blocked", depError, now)
    return
  }
  task.status = "awaiting_verification"
  task.active_attempt = null
  record(state, "complete", taskID, "attempt " + leaseEpoch + " released worker slot pending independent verification", now)
}

/** Settle independent verification: PASS unlocks dependents, FAIL blocks and cascades. */
export function settleVerification(
  state: SchedulerState,
  taskID: string,
  passed: boolean,
  reason: string,
  now = new Date().toISOString(),
  expectedLeaseEpoch?: number | null,
): void {
  const task = state.tasks.find((entry) => entry.task_id === taskID)
  if (!task || (task.status !== "awaiting_verification" && task.status !== "running")) return
  if (task.status === "running" && task.active_attempt) {
    if (expectedLeaseEpoch === null || expectedLeaseEpoch === undefined) {
      record(state, "stale-rejected", taskID, "STALE_LEASE_EPOCH: missing expected epoch for verification on running task (current " + task.active_attempt.lease_epoch + ")", now)
      throw new Error("STALE_LEASE_EPOCH: expected lease epoch is required to verify running task '" + taskID + "'")
    }
    assertLeaseEpoch(state, taskID, expectedLeaseEpoch, now)
    if (task.active_attempt.stop_requested_at) {
      finalizeStoppedAttempt(state, task, expectedLeaseEpoch, task.active_attempt.stop_disposition ?? "blocked", task.active_attempt.stop_reason ?? reason, now)
      return
    }
    if (passed) {
      const depError = failedDependencyReason(state, task)
      if (depError) {
        finalizeStoppedAttempt(state, task, expectedLeaseEpoch, "blocked", depError, now)
        return
      }
    }
  } else if (expectedLeaseEpoch !== null && expectedLeaseEpoch !== undefined && task.lease_epoch !== expectedLeaseEpoch) {
    record(state, "stale-rejected", taskID, "STALE_LEASE_EPOCH: presented " + expectedLeaseEpoch + ", current " + task.lease_epoch, now)
    throw new Error("STALE_LEASE_EPOCH: verification for '" + taskID + "' with lease epoch " + expectedLeaseEpoch + " is no longer current")
  }
  if (passed) {
    const depError = failedDependencyReason(state, task)
    if (depError) {
      task.status = "blocked"
      task.active_attempt = null
      task.reason = depError
      record(state, "block", taskID, depError, now)
      propagateFailure(state, taskID, "dependency '" + taskID + "' is blocked", now)
      return
    }
    task.status = "completed"
    task.active_attempt = null
    task.reason = reason
    record(state, "complete", taskID, reason, now)
    refreshReady(state)
    return
  }
  task.status = "blocked"
  task.active_attempt = null
  task.reason = reason
  record(state, "block", taskID, reason, now)
  propagateFailure(state, taskID, "dependency '" + taskID + "' is blocked", now)
}

/** Phase 12 guarded admission control: pause or resume new admissions only. */
export function pauseAdmission(state: SchedulerState, paused: boolean, now = new Date().toISOString()): SchedulerState {
  if (state.admission_paused === paused) return state
  state.admission_paused = paused
  record(state, paused ? "pause" : "resume", null, paused ? "admission paused by guarded control" : "admission resumed by guarded control", now)
  return state
}

/**
 * Requeue a blocked task back to ready (Phase 12 retry/reassign). Preserves
 * monotonic `lease_epoch` so prior attempts remain fenced (`STALE_LEASE_EPOCH`).
 */
export function assertRequeueAllowed(state: SchedulerState, taskID: string): void {
  const task = state.tasks.find((entry) => entry.task_id === taskID)
  if (!task) throw new Error("cannot requeue unknown task '" + taskID + "'")
  if (task.status !== "blocked") {
    throw new Error("cannot requeue task '" + taskID + "' in status=" + task.status)
  }
  if (task.attempts >= task.max_attempts) {
    throw new Error("RETRY_LIMIT_EXCEEDED: task '" + taskID + "' reached max_attempts=" + task.max_attempts)
  }
}

export function requeueBlockedTask(state: SchedulerState, taskID: string, reason: string, now = new Date().toISOString()): SchedulerState {
  const task = state.tasks.find((entry) => entry.task_id === taskID)
  if (!task) return state
  assertRequeueAllowed(state, taskID)
  const completed = new Set(state.tasks.filter((t) => t.status === "completed").map((t) => t.task_id))
  task.status = task.depends_on.every((dep) => completed.has(dep)) ? "ready" : "pending"
  task.active_attempt = null
  task.reason = reason
  record(state, "requeue", taskID, reason, now)
  // Unblock dependents that were only blocked due to this upstream dependency.
  const queue = [taskID]
  const seen = new Set<string>([taskID])
  while (queue.length) {
    const current = queue.shift()!
    for (const dependent of state.tasks) {
      if (!dependent.depends_on.includes(current) || seen.has(dependent.task_id)) continue
      seen.add(dependent.task_id)
      if (dependent.status === "blocked" && dependent.reason === "dependency '" + current + "' is blocked" && !dependent.active_attempt) {
        dependent.status = dependent.depends_on.every((dep) => completed.has(dep)) ? "ready" : "pending"
        dependent.reason = null
        queue.push(dependent.task_id)
      }
    }
  }
  return state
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
  const attempt = task.active_attempt!
  if (attempt.stop_requested_at) {
    finalizeStoppedAttempt(state, task, leaseEpoch, attempt.stop_disposition ?? "blocked", attempt.stop_reason ?? "stop requested before completion", now)
    return
  }
  const depError = failedDependencyReason(state, task)
  if (depError) {
    finalizeStoppedAttempt(state, task, leaseEpoch, "blocked", depError, now)
    return
  }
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

/**
 * Cascade BLOCKED to every transitive dependent. Running dependents retain
 * their active attempt and execution slot with a pending-stop marker until
 * their execution is confirmed terminal. Returns the affected ids.
 */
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
      if (task.status === "running" && task.active_attempt) {
        if (!task.active_attempt.stop_requested_at) {
          task.active_attempt.stop_requested_at = now
          task.active_attempt.stop_disposition = "blocked"
          task.active_attempt.stop_reason = reason
          record(state, "block", task.task_id, "STOP_REQUESTED (blocked): " + reason + "; dependent execution slot retained pending termination confirmation", now)
        }
        blocked.push(task.task_id)
        queue.push(task.task_id)
        continue
      }
      task.status = "blocked"
      task.reason = reason
      blocked.push(task.task_id)
      queue.push(task.task_id)
      record(state, "block", task.task_id, reason, now)
    }
  }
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
          ? {
              attempt: Number(task.active_attempt.attempt),
              lease_epoch: Number(task.active_attempt.lease_epoch),
              session_id: task.active_attempt.session_id ?? null,
              started_at: task.active_attempt.started_at ?? null,
              last_activity_at: task.active_attempt.last_activity_at ?? null,
              pending_ask_at: task.active_attempt.pending_ask_at ?? null,
              pending_mcp_at: task.active_attempt.pending_mcp_at ?? null,
              watchdog_expired_at: task.active_attempt.watchdog_expired_at ?? null,
              watchdog_expired_kind: task.active_attempt.watchdog_expired_kind ?? null,
              stop_requested_at: task.active_attempt.stop_requested_at ?? null,
              stop_disposition: task.active_attempt.stop_disposition ?? null,
              stop_reason: task.active_attempt.stop_reason ?? null,
            }
          : null,
        lease_epoch: Number(task.lease_epoch ?? 0),
        attempts: Number(task.attempts ?? 0),
        max_attempts: Number(task.max_attempts ?? DEFAULT_MAX_ATTEMPTS),
        reason: task.reason ?? null,
      }))
    : []
  if (tasks.length > MAX_TASKS) throw new Error("scheduler task limit exceeded")
  validateDag(tasks)
  for (const task of tasks) {
    if (!TASK_STATUSES.has(task.status)) throw new Error("unknown status in persisted task '" + task.task_id + "'")
    if (!Number.isInteger(task.attempts) || task.attempts < 0) throw new Error("invalid attempts in persisted task '" + task.task_id + "'")
    if (!Number.isInteger(task.max_attempts) || task.max_attempts < 1 || task.max_attempts > MAX_ATTEMPTS_CAP) {
      throw new Error("invalid max_attempts in persisted task '" + task.task_id + "'")
    }
  }
  return {
    version: 1,
    admission_paused: Boolean(input.admission_paused),
    capacity: {
      total_slots: Number(input.capacity?.total_slots ?? 4),
      reserved: {
        coordinator: Number(input.capacity?.reserved?.coordinator ?? 0),
        verifier: Number(input.capacity?.reserved?.verifier ?? 0),
        recovery: Number(input.capacity?.reserved?.recovery ?? 0),
      },
      ...(input.capacity?.route_limits && typeof input.capacity.route_limits === "object"
        ? { route_limits: input.capacity.route_limits }
        : {}),
    },
    tasks,
    decisions: Array.isArray(input.decisions) ? input.decisions.slice(-MAX_DECISIONS) : [],
    route_samples: Array.isArray(input.route_samples)
      ? input.route_samples.filter((s: any) => s && typeof s.route_id === "string" && typeof s.at === "string" && typeof s.tokens === "number").slice(-MAX_ROUTE_SAMPLES)
      : [],
    next_sequence: Number(input.next_sequence ?? tasks.length + 1),
  }
}
