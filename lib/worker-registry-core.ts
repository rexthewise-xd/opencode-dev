import { getAgentCapability, pathDenialForAgent, scopedFilesForAgent } from "./agent-capabilities"

export type WorkerStatus = "active" | "idle" | "failed" | "interrupted" | "stale" | "unknown" | "deleted"
export type AssignmentStatus = "ready" | "dispatching" | "dispatched" | "claimed" | "ready_for_verification" | "blocked" | "completed" | "abandoned"

export interface ActiveSlice {
  sliceId: string
  filesByScope: Record<string, string[]>
}

export interface WorkerRecord {
  session_id: string
  agent: string
  status: WorkerStatus
  slice_id: string | null
  assignment_id: string | null
  owned_files: string[]
  parent_id: string | null
  started_at: string
  last_seen_at: string
  last_event: string
  last_assistant_message_id?: string | null
  last_assistant_text_nonempty?: boolean
  last_assistant_finish?: "stop" | "length" | "tool-calls" | "content-filter" | "error" | "unknown" | null
}

export interface WorkPackageResult {
  summary: string
  changed_paths: string[]
  decisions: string[]
  blockers: string[]
  checks_run: string[]
  submitted_at: string
  submitted_by: string
}

export interface WorkerSelfCheckRecord {
  check_id: string
  assignment_id: string
  session_id: string
  agent: string
  lease_epoch: number
  mode: "compile" | "fmt"
  package_scope: string
  command: string
  started_at: string
  completed_at: string
  duration_ms: number
  exit_code: number
  outcome: "passed" | "failed" | "timeout" | "error"
  diagnostic_excerpt: string
}

export interface WorkPackageRecord {
  assignment_id: string
  target_agent: string
  objective: string
  slice_id: string
  input_paths: string[]
  writable_paths: string[]
  expected_outputs: string[]
  acceptance_criteria: string[]
  verification_agent: string
  depends_on?: string[]
  max_attempts?: number
  attempts?: number
  status: AssignmentStatus
  dispatch_nonce?: string | null
  dispatch_lease_epoch?: number | null
  dispatch_session_id?: string | null
  dispatch_parent_session_id?: string | null
  dispatch_ambiguous_reason?: string | null
  claimed_session_id: string | null
  worker_result?: WorkPackageResult | null
  worker_self_checks?: WorkerSelfCheckRecord[]
  verification_outcome?: "pass" | "fail" | null
  verification_evidence?: string[]
  verified_by?: string | null
  verified_at?: string | null
  verified_worker_session_id?: string | null
  verified_lease_epoch?: number | null
  pending_retry_from_lease_epoch?: number | null
  pending_abandon_from_lease_epoch?: number | null
  close_reason?: string | null
  created_at: string
  updated_at: string
}

export interface NewWorkPackage {
  assignment_id: string
  target_agent: string
  objective: string
  slice_id: string
  input_paths: string[]
  writable_paths: string[]
  expected_outputs: string[]
  acceptance_criteria: string[]
  verification_agent: string
  depends_on?: string[]
  max_attempts?: number
}

export interface WorkerConflict {
  path: string
  sessions: string[]
  agents: string[]
}

export interface WorkerRegistry {
  version: 3
  updated_at: string
  workers: WorkerRecord[]
  assignments: WorkPackageRecord[]
  conflicts: WorkerConflict[]
}

const MAX_WORKERS = 256
const MAX_ASSIGNMENTS = 512
const RETAIN_AFTER_MS = 7 * 24 * 60 * 60 * 1000
const VALID_STATUSES = new Set<WorkerStatus>(["active", "idle", "failed", "interrupted", "stale", "unknown", "deleted"])
const VALID_ASSIGNMENT_STATUSES = new Set<AssignmentStatus>(["ready", "dispatching", "dispatched", "claimed", "ready_for_verification", "blocked", "completed", "abandoned"])

export function emptyWorkerRegistry(now = new Date().toISOString()): WorkerRegistry {
  return { version: 3, updated_at: now, workers: [], assignments: [], conflicts: [] }
}

function trimWorkers(workers: WorkerRecord[]): WorkerRecord[] {
  const active = workers.filter((worker) => worker.status === "active")
  const inactive = workers.filter((worker) => worker.status !== "active")
    .sort((left, right) => Date.parse(left.last_seen_at) - Date.parse(right.last_seen_at))
  return [...inactive.slice(-Math.max(0, MAX_WORKERS - active.length)), ...active]
}

function trimAssignments(assignments: WorkPackageRecord[]): WorkPackageRecord[] {
  const reserved = assignments.filter(assignmentHoldsFiles)
  const terminal = assignments.filter((assignment) => !assignmentHoldsFiles(assignment))
    .sort((left, right) => Date.parse(left.updated_at) - Date.parse(right.updated_at))
  return [...terminal.slice(-Math.max(0, MAX_ASSIGNMENTS - reserved.length)), ...reserved]
}

export function assignmentHoldsFiles(assignment: WorkPackageRecord): boolean {
  return assignment.status === "ready" || assignment.status === "dispatching" || assignment.status === "dispatched"
    || assignment.status === "claimed" || assignment.status === "ready_for_verification"
    || assignment.status === "blocked"
}

function safeRelativePath(value: string): boolean {
  const path = String(value ?? "").trim().replace(/\\/g, "/")
  if (!path || path.startsWith("/") || /^[a-zA-Z]:\//.test(path)) return false
  if (path.includes("*") || path.includes("?")) return false
  return !path.split("/").some((part) => !part || part === "." || part === "..")
}

function samePaths(left: string[], right: string[]): boolean {
  return left.length === right.length
    && [...left].sort().every((path, index) => path === [...right].sort()[index])
}

export function buildWorkerConflicts(workers: WorkerRecord[]): WorkerConflict[] {
  const byPath = new Map<string, WorkerRecord[]>()
  for (const worker of workers) {
    if (worker.status !== "active") continue
    for (const path of worker.owned_files) {
      const entries = byPath.get(path) ?? []
      entries.push(worker)
      byPath.set(path, entries)
    }
  }
  return [...byPath.entries()]
    .filter(([, entries]) => new Set(entries.map((entry) => entry.session_id)).size > 1)
    .map(([path, entries]) => ({
      path,
      sessions: [...new Set(entries.map((entry) => entry.session_id))],
      agents: [...new Set(entries.map((entry) => entry.agent))],
    }))
    .sort((a, b) => a.path.localeCompare(b.path))
}

export function mergeWorkerRegistries(a: WorkerRegistry, b: WorkerRegistry, now = new Date().toISOString()): WorkerRegistry {
  const mergedWorkers = new Map<string, WorkerRecord>()
  for (const worker of [...a.workers, ...b.workers]) {
    const previous = mergedWorkers.get(worker.session_id)
    // Callers pass the fresher in-memory registry as b, so equal timestamps
    // (same-millisecond events) must prefer b; a strict > check would silently
    // discard just-applied state during a same-millisecond reconcile.
    if (!previous || Date.parse(worker.last_seen_at) >= Date.parse(previous.last_seen_at)) {
      mergedWorkers.set(worker.session_id, worker)
    }
  }
  const workers = trimWorkers([...mergedWorkers.values()].filter((worker) => {
    const seen = Date.parse(worker.last_seen_at)
    return Number.isFinite(seen) && (worker.status === "active" || Date.parse(now) - seen <= RETAIN_AFTER_MS)
  }))

  const mergedAssignments = new Map<string, WorkPackageRecord>()
  for (const assignment of [...a.assignments, ...b.assignments]) {
    const previous = mergedAssignments.get(assignment.assignment_id)
    // Same tie-break rule: b is the fresher registry on equal updated_at.
    if (!previous || Date.parse(assignment.updated_at) >= Date.parse(previous.updated_at)) {
      mergedAssignments.set(assignment.assignment_id, assignment)
    }
  }
  const assignments = trimAssignments([...mergedAssignments.values()])

  // Never let an in-flight session.step.started (owned_files=[]) overwrite
  // an already-claimed assignment's owned_files during a concurrent claim.
  const claimedBySession = new Map<string, WorkPackageRecord>()
  for (const assignment of assignments) {
    if (assignment.status === "claimed" && assignment.claimed_session_id) {
      claimedBySession.set(assignment.claimed_session_id, assignment)
    }
  }
  for (let i = 0; i < workers.length; i++) {
    const w = workers[i]
    const claimed = claimedBySession.get(w.session_id)
    if (claimed && w.status === "active" && w.owned_files.length === 0) {
      workers[i] = { ...w, assignment_id: claimed.assignment_id, owned_files: [...claimed.writable_paths] }
    }
  }

  const registry: WorkerRegistry = {
    version: 3,
    updated_at: [a.updated_at, b.updated_at, now].sort().at(-1) ?? now,
    workers,
    assignments,
    conflicts: [],
  }
  registry.conflicts = buildWorkerConflicts(workers)
  return registry
}

export function registerWorkPackage(
  current: WorkerRegistry,
  input: NewWorkPackage,
  now = new Date().toISOString(),
): WorkerRegistry {
  const assignmentID = String(input.assignment_id ?? "").trim()
  const agent = String(input.target_agent ?? "").trim().toLowerCase()
  const sliceID = String(input.slice_id ?? "").trim()
  if (!assignmentID || !agent || !sliceID) throw new Error("work package requires assignment ID, target agent and slice ID")
  if (current.assignments.some((assignment) => assignment.assignment_id === assignmentID)) {
    throw new Error("assignment_id '" + assignmentID + "' has already been registered")
  }
  if (!Array.isArray(input.writable_paths) || input.writable_paths.length === 0) {
    throw new Error("registered worker package requires exact writable paths")
  }
  const writablePaths = [...new Set(input.writable_paths.map((file) => String(file ?? "").trim().replace(/\\/g, "/")))]
  if (writablePaths.length !== input.writable_paths.length || writablePaths.some((file) => !safeRelativePath(file))) {
    throw new Error("work package contains duplicate or unsafe writable paths")
  }

  const pending = current.assignments.filter(assignmentHoldsFiles)
  const assignedConflicts = pending.filter((assignment) =>
    assignment.writable_paths.some((file) => writablePaths.includes(file)),
  )
  if (assignedConflicts.length) {
    const details = assignedConflicts.flatMap((assignment) =>
      assignment.writable_paths.filter((file) => writablePaths.includes(file))
        .map((file) => file + " reserved by assignment " + assignment.assignment_id),
    )
    throw new Error("assignment reservation conflict: " + details.join("; "))
  }

  const workerConflicts = current.workers.filter((worker) =>
    worker.status === "active" && worker.owned_files.some((file) => writablePaths.includes(file)),
  )
  if (workerConflicts.length) {
    const details = workerConflicts.flatMap((worker) =>
      worker.owned_files.filter((file) => writablePaths.includes(file))
        .map((file) => file + " owned by " + worker.agent + ":" + worker.session_id),
    )
    throw new Error("assignment conflicts with active worker: " + details.join("; "))
  }

  const assignment: WorkPackageRecord = {
    ...input,
    assignment_id: assignmentID,
    target_agent: agent,
    slice_id: sliceID,
    input_paths: [...(input.input_paths ?? [])],
    writable_paths: writablePaths,
    expected_outputs: [...input.expected_outputs],
    acceptance_criteria: [...input.acceptance_criteria],
    verification_agent: String(input.verification_agent ?? "").trim().toLowerCase(),
    depends_on: [...new Set((input.depends_on ?? []).map((value) => String(value ?? "").trim()).filter(Boolean))],
    max_attempts: Number.isInteger(input.max_attempts) && (input.max_attempts ?? 0) >= 1 && (input.max_attempts ?? 0) <= 10
      ? Number(input.max_attempts) : 3,
    attempts: 0,
    status: "ready",
    dispatch_session_id: null,
    dispatch_parent_session_id: null,
    claimed_session_id: null,
    worker_result: null,
    verification_outcome: null,
    verification_evidence: [],
    verified_by: null,
    verified_at: null,
    close_reason: null,
    created_at: now,
    updated_at: now,
  }
  if (pending.length >= MAX_ASSIGNMENTS) {
    throw new Error("work package capacity reached; close or reconcile existing assignments before dispatching more")
  }
  const next: WorkerRegistry = {
    ...current,
    version: 3,
    updated_at: now,
    assignments: trimAssignments([...current.assignments, assignment]),
  }
  return next
}

export function dispatchWorkPackage(
  current: WorkerRegistry,
  input: { assignmentID: string; agent: string; sessionID: string },
  now = new Date().toISOString(),
): WorkerRegistry {
  const assignment = current.assignments.find((entry) => entry.assignment_id === input.assignmentID)
  if (!assignment) throw new Error("dispatch references unknown assignment '" + input.assignmentID + "'")
  if (assignment.status !== "ready" && assignment.status !== "dispatching") {
    throw new Error("assignment '" + input.assignmentID + "' is not ready to dispatch (status=" + assignment.status + ")")
  }
  const agent = String(input.agent ?? "").trim().toLowerCase()
  if (assignment.target_agent !== agent) {
    throw new Error("dispatch agent mismatch: package=" + assignment.target_agent + ", requested=" + agent)
  }
  const sessionID = String(input.sessionID ?? "").trim()
  if (!sessionID) throw new Error("dispatch requires the created child session ID")
  if (current.assignments.some((entry) => entry.assignment_id !== input.assignmentID && entry.dispatch_session_id === sessionID)) {
    throw new Error("child session " + sessionID + " is already linked to another work package")
  }
  const assignments = current.assignments.map((entry) => entry.assignment_id === input.assignmentID
    ? { ...entry, status: "dispatched" as AssignmentStatus, dispatch_session_id: sessionID, dispatch_ambiguous_reason: null, updated_at: now }
    : entry)
  return { ...current, version: 3, updated_at: now, assignments }
}

/**
 * Phase 1 of two-phase dispatch (T-11): persist the intent to create a session
 * before any SDK call. The nonce identifies the attempt if the process crashes
 * between session creation and the session-ID commit.
 */
export function beginWorkPackageDispatch(
  current: WorkerRegistry,
  input: { assignmentID: string; dispatchNonce: string; dispatchLeaseEpoch: number },
  now = new Date().toISOString(),
): WorkerRegistry {
  if (!Number.isInteger(input.dispatchLeaseEpoch) || input.dispatchLeaseEpoch < 1) {
    throw new Error("dispatchLeaseEpoch must be a positive integer")
  }
  const assignment = current.assignments.find((entry) => entry.assignment_id === input.assignmentID)
  if (!assignment) throw new Error("dispatch intent references unknown assignment '" + input.assignmentID + "'")
  if (assignment.status !== "ready") {
    if (assignment.status === "dispatching") {
      throw new Error("assignment '" + input.assignmentID + "' has an unresolved dispatch intent (nonce " + (assignment.dispatch_nonce ?? "unknown") + "); reconcile or explicitly close it before dispatching again")
    }
    throw new Error("assignment '" + input.assignmentID + "' is not ready to dispatch (status=" + assignment.status + ")")
  }
  const nonce = String(input.dispatchNonce ?? "").trim()
  if (!/^[A-Za-z0-9-]{8,80}$/.test(nonce)) throw new Error("dispatch nonce must be 8-80 idempotency characters")
  const assignments = current.assignments.map((entry) => entry.assignment_id === input.assignmentID
    ? {
        ...entry,
        status: "dispatching" as AssignmentStatus,
        dispatch_nonce: nonce,
        dispatch_lease_epoch: input.dispatchLeaseEpoch,
        dispatch_session_id: null,
        updated_at: now,
      }
    : entry)
  return { ...current, version: 3, updated_at: now, assignments }
}

/**
 * Mark an unresolved dispatch as ambiguous: the session may or may not exist.
 * It stays non-dispatchable (never redispatched blindly) until an operator or
 * reconciler proves the outcome by nonce.
 */
export function markWorkPackageDispatchAmbiguous(
  current: WorkerRegistry,
  input: { assignmentID: string; dispatchNonce: string; reason: string },
  now = new Date().toISOString(),
): WorkerRegistry {
  const assignment = current.assignments.find((entry) => entry.assignment_id === input.assignmentID)
  if (!assignment) throw new Error("ambiguous dispatch references unknown assignment '" + input.assignmentID + "'")
  if (assignment.status !== "dispatching" || assignment.dispatch_nonce !== input.dispatchNonce) {
    return current
  }
  const reason = String(input.reason ?? "").trim()
  if (!reason || reason.length > 1_000) throw new Error("ambiguous dispatch reason is required and must be <=1000 characters")
  const assignments = current.assignments.map((entry) => entry.assignment_id === input.assignmentID
    ? { ...entry, dispatch_ambiguous_reason: reason, updated_at: now }
    : entry)
  return { ...current, version: 3, updated_at: now, assignments }
}

/**
 * Phase 2 of two-phase dispatch: durably record the created session ID for the
 * exact intent nonce. A mismatch is refused so a stale attempt cannot adopt a
 * session created by a different intent.
 */
export function commitWorkPackageDispatch(
  current: WorkerRegistry,
  input: { assignmentID: string; dispatchNonce: string; dispatchLeaseEpoch: number; sessionID: string; agent: string; parentSessionID?: string | null },
  now = new Date().toISOString(),
): WorkerRegistry {
  if (!Number.isInteger(input.dispatchLeaseEpoch) || input.dispatchLeaseEpoch < 1) {
    throw new Error("dispatchLeaseEpoch must be a positive integer")
  }
  const assignment = current.assignments.find((entry) => entry.assignment_id === input.assignmentID)
  if (!assignment) throw new Error("dispatch commit references unknown assignment '" + input.assignmentID + "'")
  if (assignment.status !== "dispatching" || assignment.dispatch_nonce !== input.dispatchNonce) {
    throw new Error("STALE_DISPATCH_NONCE: assignment '" + input.assignmentID + "' no longer matches this dispatch intent")
  }
  if (assignment.dispatch_lease_epoch !== input.dispatchLeaseEpoch) {
    throw new Error("STALE_LEASE_EPOCH: assignment '" + input.assignmentID + "' expected dispatch lease epoch " + (assignment.dispatch_lease_epoch ?? "none") + ", got " + input.dispatchLeaseEpoch)
  }
  const agent = String(input.agent ?? "").trim().toLowerCase()
  if (assignment.target_agent !== agent) throw new Error("dispatch agent mismatch: package=" + assignment.target_agent + ", requested=" + agent)
  const sessionID = String(input.sessionID ?? "").trim()
  if (!sessionID) throw new Error("dispatch commit requires the created child session ID")
  if (current.assignments.some((entry) => entry.assignment_id !== input.assignmentID && entry.dispatch_session_id === sessionID)) {
    throw new Error("child session " + sessionID + " is already linked to another work package")
  }
  const assignments = current.assignments.map((entry) => entry.assignment_id === input.assignmentID
    ? {
        ...entry,
        status: "dispatched" as AssignmentStatus,
        dispatch_session_id: sessionID,
        dispatch_parent_session_id: input.parentSessionID ?? entry.dispatch_parent_session_id ?? null,
        dispatch_ambiguous_reason: null,
        updated_at: now,
      }
    : entry)
  return { ...current, version: 3, updated_at: now, assignments }
}

/**
 * Reconcile an unresolved dispatch after a crash or ambiguous result. Adoption
 * requires proof that a specific session ID belongs to this intent; otherwise
 * the assignment is closed as blocked rather than redispatched.
 */
export function reconcileWorkPackageDispatch(
  current: WorkerRegistry,
  input: { assignmentID: string; dispatchNonce: string; dispatchLeaseEpoch?: number | null; provedSessionID?: string | null; actor: string; reason: string },
  now = new Date().toISOString(),
): WorkerRegistry {
  const assignment = current.assignments.find((entry) => entry.assignment_id === input.assignmentID)
  if (!assignment) throw new Error("dispatch reconcile references unknown assignment '" + input.assignmentID + "'")
  if (assignment.status !== "dispatching" || assignment.dispatch_nonce !== input.dispatchNonce) {
    throw new Error("STALE_DISPATCH_NONCE: assignment '" + input.assignmentID + "' no longer matches this dispatch intent")
  }
  if (assignment.dispatch_lease_epoch !== undefined && assignment.dispatch_lease_epoch !== null) {
    if (!Number.isInteger(input.dispatchLeaseEpoch) || input.dispatchLeaseEpoch !== assignment.dispatch_lease_epoch) {
      throw new Error("STALE_LEASE_EPOCH: assignment '" + input.assignmentID + "' expected dispatch lease epoch " + assignment.dispatch_lease_epoch + ", got " + (input.dispatchLeaseEpoch ?? "none"))
    }
  } else if (input.dispatchLeaseEpoch !== undefined && input.dispatchLeaseEpoch !== null) {
    throw new Error("STALE_LEASE_EPOCH: legacy dispatch intent for '" + input.assignmentID + "' has no persisted dispatch_lease_epoch; refusing epoch-bound reconcile")
  }
  const proved = String(input.provedSessionID ?? "").trim()
  const reason = String(input.reason ?? "").trim()
  if (!reason || reason.length > 1_000) throw new Error("reconcile reason is required and must be <=1000 characters")
  const assignments = current.assignments.map((entry) => {
    if (entry.assignment_id !== input.assignmentID) return entry
    if (proved) {
      return { ...entry, status: "dispatched" as AssignmentStatus, dispatch_session_id: proved, dispatch_ambiguous_reason: null, updated_at: now }
    }
    return { ...entry, status: "blocked" as AssignmentStatus, close_reason: "Dispatch outcome unproven; reconciled by " + input.actor + ": " + reason, updated_at: now }
  })
  return { ...current, version: 3, updated_at: now, assignments }
}

export function failWorkPackageDispatch(
  current: WorkerRegistry,
  input: { assignmentID: string; sessionID: string; reason: string },
  now = new Date().toISOString(),
): WorkerRegistry {
  const assignment = current.assignments.find((entry) => entry.assignment_id === input.assignmentID)
  if (!assignment) throw new Error("dispatch failure references unknown assignment '" + input.assignmentID + "'")
  const matchesIntent = assignment.status === "dispatching"
    || (assignment.status === "dispatched" && assignment.dispatch_session_id === input.sessionID)
  if (!matchesIntent) {
    return current
  }
  const reason = String(input.reason ?? "").trim()
  if (!reason || reason.length > 1_000) throw new Error("dispatch failure reason is required and must be <=1000 characters")
  const assignments = current.assignments.map((entry) => entry.assignment_id === input.assignmentID
    ? { ...entry, status: "blocked" as AssignmentStatus, close_reason: "Dispatch failed: " + reason, updated_at: now }
    : entry)
  return { ...current, version: 3, updated_at: now, assignments }
}

/**
 * Claim exactly the files in a registered work package.
 * The caller must serialize this operation under the registry lock.
 */
export function claimWorkerFiles(
  current: WorkerRegistry,
  input: {
    sessionID: string
    agent: string
    slice: ActiveSlice
    files: string[]
    assignmentID: string
    parentID?: string | null
  },
  now = new Date().toISOString(),
): WorkerRegistry {
  const sessionID = String(input.sessionID ?? "").trim()
  const agent = String(input.agent ?? "").trim().toLowerCase()
  const assignmentID = String(input.assignmentID ?? "").trim()
  if (!sessionID || !agent) throw new Error("worker claim requires an authenticated session ID and agent identity")
  if (!assignmentID) throw new Error("worker claim requires a registered assignment ID")
  if (!input.slice?.sliceId) throw new Error("worker claim requires exactly one active slice")
  if (!Array.isArray(input.files) || input.files.length === 0) throw new Error("worker claim requires at least one exact file path")

  const requested = input.files.map((file) => String(file ?? "").trim().replace(/\\/g, "/"))
  if (requested.some((file) => !safeRelativePath(file))) {
    throw new Error("worker claim contains an unsafe, absolute, wildcard, or traversal path")
  }
  if (new Set(requested).size !== requested.length) throw new Error("worker claim contains duplicate paths")

  const assignment = current.assignments.find((entry) => entry.assignment_id === assignmentID)
  if (!assignment) throw new Error("worker claim has no validated work package for assignment '" + assignmentID + "'")
  if (assignment.target_agent !== agent) {
    throw new Error("assignment agent mismatch: package=" + assignment.target_agent + ", caller=" + agent)
  }
  if (assignment.slice_id !== input.slice.sliceId) {
    throw new Error("assignment slice mismatch: package=" + assignment.slice_id + ", active=" + input.slice.sliceId)
  }
  if (!samePaths(assignment.writable_paths, requested)) {
    throw new Error("worker claim paths do not exactly match the registered work package")
  }

  const currentWorker = current.workers.find((worker) => worker.session_id === sessionID)
  if (currentWorker && currentWorker.agent !== agent) {
    throw new Error("worker identity mismatch for session " + sessionID + ": registry=" + currentWorker.agent + ", caller=" + agent)
  }
  if (assignment.status === "claimed" && assignment.claimed_session_id !== sessionID) {
    throw new Error("assignment '" + assignmentID + "' is already claimed by session " + assignment.claimed_session_id)
  }
  if (assignment.status === "dispatched" && assignment.dispatch_session_id !== sessionID) {
    throw new Error("assignment '" + assignmentID + "' was dispatched to session " + assignment.dispatch_session_id + ", not " + sessionID)
  }
  if (assignment.status !== "ready" && assignment.status !== "dispatched"
    && !(assignment.status === "claimed" && assignment.claimed_session_id === sessionID)) {
    throw new Error("assignment '" + assignmentID + "' is not claimable in status '" + assignment.status + "'")
  }

  const conflicts = current.workers.filter((worker) =>
    worker.status === "active" && worker.session_id !== sessionID
      && worker.owned_files.some((file) => requested.includes(file)),
  )
  if (conflicts.length) {
    const details = conflicts.flatMap((worker) =>
      worker.owned_files.filter((file) => requested.includes(file)).map((file) => file + " owned by " + worker.agent + ":" + worker.session_id),
    )
    throw new Error("worker claim conflict: " + details.join("; "))
  }

  const competingAssignments = current.assignments.filter((other) =>
    other.assignment_id !== assignmentID && assignmentHoldsFiles(other)
      && other.writable_paths.some((file) => requested.includes(file)),
  )
  if (competingAssignments.length) {
    throw new Error("worker claim conflicts with another registered work package: " + competingAssignments.map((entry) => entry.assignment_id).join(", "))
  }

  const allowed = new Set(scopedFilesForAgent(agent, input.slice.filesByScope))
  if (!allowed.size) throw new Error("agent '" + agent + "' has no declared writable slice scope")
  const unassigned = requested.filter((file) => !allowed.has(file))
  if (unassigned.length) {
    throw new Error("worker claim exceeds '" + agent + "' slice scope: " + unassigned.join(", "))
  }

  const record: WorkerRecord = {
    session_id: sessionID,
    agent,
    status: "active",
    slice_id: input.slice.sliceId,
    assignment_id: assignmentID,
    owned_files: requested,
    parent_id: input.parentID ?? currentWorker?.parent_id ?? null,
    started_at: currentWorker?.started_at ?? now,
    last_seen_at: now,
    last_event: "worker.files.claimed",
  }
  const workers = [...current.workers.filter((worker) => worker.session_id !== sessionID), record]
  const assignments = current.assignments.map((entry) => entry.assignment_id === assignmentID
    ? { ...entry, status: "claimed" as AssignmentStatus, claimed_session_id: sessionID, updated_at: now }
    : entry)
  const next: WorkerRegistry = { ...current, version: 3, updated_at: now, workers, assignments, conflicts: [] }
  next.conflicts = buildWorkerConflicts(workers)
  return mergeWorkerRegistries(emptyWorkerRegistry(now), next, now)
}

export function submitWorkPackageResult(
  current: WorkerRegistry,
  input: {
    assignmentID: string
    agent: string
    sessionID: string
    summary: string
    changedPaths: string[]
    decisions: string[]
    blockers: string[]
    checksRun: string[]
  },
  now = new Date().toISOString(),
): WorkerRegistry {
  const assignment = current.assignments.find((entry) => entry.assignment_id === input.assignmentID)
  if (!assignment) throw new Error("result references unknown assignment '" + input.assignmentID + "'")
  if (assignment.status !== "claimed") {
    throw new Error("assignment '" + input.assignmentID + "' is not accepting a worker result (status=" + assignment.status + ")")
  }
  const agent = String(input.agent ?? "").trim().toLowerCase()
  if (assignment.target_agent !== agent || assignment.claimed_session_id !== input.sessionID) {
    throw new Error("worker result identity does not match the claimed assignment session")
  }
  const summary = String(input.summary ?? "").trim()
  if (!summary || summary.length > 2_000) throw new Error("worker result summary is required and must be <=2000 characters")
  const changedPaths = [...new Set((input.changedPaths ?? []).map((path) => String(path ?? "").trim().replace(/\\/g, "/")))]
  if (changedPaths.length !== (input.changedPaths ?? []).length
    || changedPaths.some((path) => !assignment.writable_paths.includes(path))) {
    throw new Error("worker result changed_paths must be unique paths inside the exact registered writable_paths")
  }
  const boundedList = (values: string[], label: string, max: number) => {
    if (!Array.isArray(values) || values.length > max
      || values.some((value) => typeof value !== "string" || !value.trim() || value.length > 1_000)) {
      throw new Error(label + " must contain at most " + max + " non-empty entries of <=1000 characters")
    }
    return values.map((value) => value.trim())
  }
  const workerResult: WorkPackageResult = {
    summary,
    changed_paths: changedPaths,
    decisions: boundedList(input.decisions ?? [], "decisions", 10),
    blockers: boundedList(input.blockers ?? [], "blockers", 10),
    checks_run: boundedList(input.checksRun ?? [], "checks_run", 10),
    submitted_at: now,
    submitted_by: input.sessionID,
  }
  const assignments = current.assignments.map((entry) => entry.assignment_id === input.assignmentID
    ? { ...entry, worker_result: workerResult, updated_at: now }
    : entry)
  return { ...current, version: 3, updated_at: now, assignments }
}

const MAX_SELF_CHECKS_PER_ASSIGNMENT = 10
const MAX_SELF_CHECK_DIAGNOSTIC_CHARS = 2_000

/**
 * Append a bounded worker self-check record to a claimed assignment.
 * Strictly separated from authoritative verification: never mutates status,
 * verification_outcome, verification_evidence, verified_by, or lease state.
 */
export function recordWorkPackageSelfCheck(
  current: WorkerRegistry,
  input: WorkerSelfCheckRecord,
  now = new Date().toISOString(),
): WorkerRegistry {
  const assignment = current.assignments.find((entry) => entry.assignment_id === input.assignment_id)
  if (!assignment) throw new Error("self-check references unknown assignment '" + input.assignment_id + "'")
  if (assignment.status !== "claimed") {
    throw new Error("assignment '" + input.assignment_id + "' is not active/claimed for self-check (status=" + assignment.status + ")")
  }
  const agent = String(input.agent ?? "").trim().toLowerCase()
  const capability = getAgentCapability(agent)
  if (!capability?.sliceScopes.length) {
    throw new Error("agent '" + agent + "' is not authorized to record worker self-checks")
  }
  if (assignment.target_agent !== agent || assignment.claimed_session_id !== input.session_id) {
    throw new Error("STALE_WORKER_ATTEMPT: self-check identity does not match the claimed assignment session")
  }
  if (!Number.isInteger(input.lease_epoch) || input.lease_epoch < 1) {
    throw new Error("self-check requires a positive integer lease_epoch")
  }
  if (assignment.dispatch_lease_epoch !== null && assignment.dispatch_lease_epoch !== undefined
    && assignment.dispatch_lease_epoch !== input.lease_epoch) {
    throw new Error("STALE_LEASE_EPOCH: self-check expected lease epoch " + assignment.dispatch_lease_epoch + ", got " + input.lease_epoch)
  }
  const worker = current.workers.find((entry) => entry.session_id === input.session_id)
  if (worker && ["stale", "failed", "interrupted", "deleted"].includes(worker.status)) {
    throw new Error("STALE_WORKER_ATTEMPT: worker session '" + input.session_id + "' is " + worker.status)
  }
  const record: WorkerSelfCheckRecord = {
    ...input,
    agent,
    diagnostic_excerpt: String(input.diagnostic_excerpt ?? "").slice(0, MAX_SELF_CHECK_DIAGNOSTIC_CHARS),
  }
  const assignments = current.assignments.map((entry) => {
    if (entry.assignment_id !== input.assignment_id) return entry
    const existing = Array.isArray(entry.worker_self_checks) ? entry.worker_self_checks : []
    const nextChecks = [...existing, record].slice(-MAX_SELF_CHECKS_PER_ASSIGNMENT)
    return { ...entry, worker_self_checks: nextChecks, updated_at: now }
  })
  return { ...current, version: 3, updated_at: now, assignments }
}

/**
 * True only when a persisted worker result exists and was submitted by the
 * exact session currently claiming the assignment (matching `sessionID` when provided).
 */
export function hasMatchingWorkerResult(
  assignment: Pick<WorkPackageRecord, "worker_result" | "claimed_session_id">,
  sessionID?: string | null,
): boolean {
  if (!assignment.worker_result?.submitted_by) return false
  if (!assignment.claimed_session_id) return false
  if (assignment.worker_result.submitted_by !== assignment.claimed_session_id) return false
  if (sessionID !== undefined && sessionID !== null && assignment.worker_result.submitted_by !== sessionID) return false
  return true
}

export function recordWorkPackageVerification(
  current: WorkerRegistry,
  input: {
    assignmentID: string
    agent: string
    sessionID: string
    expectedWorkerSessionID: string
    expectedLeaseEpoch: number
    outcome: "pass" | "fail"
    evidence: string[]
  },
  now = new Date().toISOString(),
): WorkerRegistry {
  if (!Number.isInteger(input.expectedLeaseEpoch) || input.expectedLeaseEpoch < 1) {
    throw new Error("verification expected_lease_epoch must be a positive integer")
  }
  const assignment = current.assignments.find((entry) => entry.assignment_id === input.assignmentID)
  if (!assignment) throw new Error("verification references unknown assignment '" + input.assignmentID + "'")
  if (assignment.status !== "ready_for_verification") {
    throw new Error("assignment '" + input.assignmentID + "' is not ready for verification (status=" + assignment.status + ")")
  }
  const expectedWorkerSessionID = String(input.expectedWorkerSessionID ?? "").trim()
  if (!expectedWorkerSessionID) {
    throw new Error("verification requires expected_worker_session_id identifying the worker attempt being verified")
  }
  if (assignment.claimed_session_id !== expectedWorkerSessionID) {
    throw new Error("STALE_WORKER_ATTEMPT: assignment '" + input.assignmentID + "' expected worker session '" + expectedWorkerSessionID + "', current claimed_session_id='" + (assignment.claimed_session_id ?? "none") + "'")
  }
  if (!assignment.worker_result) {
    throw new Error("assignment '" + input.assignmentID + "' has no persisted worker result; verification cannot be recorded")
  }
  if (!hasMatchingWorkerResult(assignment, expectedWorkerSessionID)) {
    throw new Error("assignment '" + input.assignmentID + "' worker result provenance mismatch: submitted_by='" + assignment.worker_result.submitted_by + "', expected='" + expectedWorkerSessionID + "', claimed_session_id='" + (assignment.claimed_session_id ?? "none") + "'")
  }
  const agent = String(input.agent ?? "").trim().toLowerCase()
  const capability = getAgentCapability(agent)
  if (!capability?.canVerify || assignment.verification_agent !== agent) {
    throw new Error("agent '" + agent + "' is not the assigned verifier for '" + input.assignmentID + "'")
  }
  if (!input.sessionID) throw new Error("verification requires an authenticated verifier session")
  if (!Array.isArray(input.evidence) || input.evidence.length < 1 || input.evidence.length > 10
    || input.evidence.some((entry) => typeof entry !== "string" || !entry.trim() || entry.length > 1_000)) {
    throw new Error("verification requires 1-10 non-empty evidence references or concise results (max 1000 characters each)")
  }

  const assignments = current.assignments.map((entry) => entry.assignment_id === input.assignmentID
    ? {
        ...entry,
        status: input.outcome === "pass" ? "completed" as AssignmentStatus : "blocked" as AssignmentStatus,
        verification_outcome: input.outcome,
        verification_evidence: input.evidence.map((value) => value.trim()),
        verified_by: input.sessionID,
        verified_at: now,
        verified_worker_session_id: expectedWorkerSessionID,
        verified_lease_epoch: input.expectedLeaseEpoch,
        updated_at: now,
      }
    : entry)
  return { ...current, version: 3, updated_at: now, assignments }
}

export function abandonWorkPackage(
  current: WorkerRegistry,
  input: { assignmentID: string; actor: string; reason: string; abandonFromLeaseEpoch?: number | null },
  now = new Date().toISOString(),
): WorkerRegistry {
  const assignment = current.assignments.find((entry) => entry.assignment_id === input.assignmentID)
  if (!assignment) throw new Error("cannot abandon unknown assignment '" + input.assignmentID + "'")
  if (assignment.status === "completed" || assignment.status === "abandoned") {
    throw new Error("assignment '" + input.assignmentID + "' is already terminal")
  }
  const actor = String(input.actor ?? "").trim().toLowerCase()
  if (!getAgentCapability(actor)?.mayDelegate) {
    throw new Error("only Root or Orchestrator may abandon a work package")
  }
  const reason = String(input.reason ?? "").trim()
  if (!reason || reason.length > 1_000) throw new Error("abandon reason is required and must be <=1000 characters")
  const workerSessionID = assignment.claimed_session_id ?? assignment.dispatch_session_id ?? null
  const worker = workerSessionID
    ? current.workers.find((entry) => entry.session_id === workerSessionID)
    : undefined
  // "stale" means the session lookup failed or the session is missing; that is
  // not proof that the child cannot resume, so it must not release a reservation.
  const safelyStopped = worker && ["idle", "failed", "interrupted", "deleted"].includes(worker.status)
  if (assignment.status === "claimed" && !safelyStopped) {
    throw new Error("cannot abandon a claimed assignment while its worker is active or its state is unknown; reconcile it to idle/terminal first")
  }
  if (assignment.status === "dispatched" && !safelyStopped) {
    throw new Error("cannot abandon a dispatched assignment while its child session may still start or run; reconcile it to idle/terminal first")
  }
  if (assignment.status === "blocked" && assignment.dispatch_session_id && !assignment.claimed_session_id && !safelyStopped) {
    throw new Error("cannot close a failed dispatch until its child session is reconciled to idle/terminal")
  }
  if (worker?.status === "active") {
    throw new Error("cannot abandon an assignment while its worker is active")
  }

  if (input.abandonFromLeaseEpoch !== undefined && input.abandonFromLeaseEpoch !== null
    && (!Number.isInteger(input.abandonFromLeaseEpoch) || input.abandonFromLeaseEpoch < 0)) {
    throw new Error("abandonFromLeaseEpoch must be a non-negative integer")
  }
  const assignments = current.assignments.map((entry) => entry.assignment_id === input.assignmentID
    ? {
        ...entry,
        status: "abandoned" as AssignmentStatus,
        dispatch_lease_epoch: input.abandonFromLeaseEpoch === undefined || input.abandonFromLeaseEpoch === null ? entry.dispatch_lease_epoch ?? null : null,
        pending_abandon_from_lease_epoch: input.abandonFromLeaseEpoch ?? null,
        close_reason: reason,
        updated_at: now,
      }
    : entry)
  return { ...current, version: 3, updated_at: now, assignments }
}

function assertSafelyStoppedForControl(current: WorkerRegistry, assignment: WorkPackageRecord, action: string): void {
  if (assignment.dispatch_ambiguous_reason) {
    throw new Error("cannot " + action + " assignment '" + assignment.assignment_id + "' with ambiguous dispatch outcome until operator reconciles it")
  }
  const workerSessionID = assignment.claimed_session_id ?? assignment.dispatch_session_id ?? null
  if (!workerSessionID) return
  const worker = current.workers.find((entry) => entry.session_id === workerSessionID)
  const safelyStopped = worker && ["idle", "failed", "interrupted", "deleted"].includes(worker.status)
  if (!safelyStopped || worker?.status === "active") {
    throw new Error("cannot " + action + " assignment '" + assignment.assignment_id + "' while its worker session is active or unknown; reconcile to idle/terminal first")
  }
}

export function retryWorkPackage(
  current: WorkerRegistry,
  input: { assignmentID: string; actor: string; reason: string; retryFromLeaseEpoch?: number | null },
  now = new Date().toISOString(),
): WorkerRegistry {
  const assignment = current.assignments.find((entry) => entry.assignment_id === input.assignmentID)
  if (!assignment) throw new Error("cannot retry unknown assignment '" + input.assignmentID + "'")
  if (assignment.status !== "blocked") {
    throw new Error("only blocked assignments may be retried (status=" + assignment.status + ")")
  }
  const actor = String(input.actor ?? "").trim().toLowerCase()
  if (!getAgentCapability(actor)?.mayDelegate) {
    throw new Error("only Root or Orchestrator may retry a work package")
  }
  const reason = String(input.reason ?? "").trim()
  if (!reason || reason.length > 1_000) throw new Error("retry reason is required and must be <=1000 characters")
  assertSafelyStoppedForControl(current, assignment, "retry")

  const maxAttempts = Number.isInteger(assignment.max_attempts) ? Number(assignment.max_attempts) : 3
  const attempts = Number.isInteger(assignment.attempts) ? Number(assignment.attempts) : 0
  if (attempts >= maxAttempts) {
    throw new Error("RETRY_LIMIT_EXCEEDED: assignment '" + input.assignmentID + "' reached max_attempts=" + maxAttempts)
  }
  if (input.retryFromLeaseEpoch !== undefined && input.retryFromLeaseEpoch !== null
    && (!Number.isInteger(input.retryFromLeaseEpoch) || input.retryFromLeaseEpoch < 1)) {
    throw new Error("retryFromLeaseEpoch must be a positive integer")
  }
  const assignments = current.assignments.map((entry) => entry.assignment_id === input.assignmentID
    ? {
        ...entry,
        status: "ready" as AssignmentStatus,
        attempts: attempts + 1,
        dispatch_nonce: null,
        dispatch_lease_epoch: null,
        dispatch_session_id: null,
        claimed_session_id: null,
        worker_result: null,
        verification_outcome: null,
        verification_evidence: [],
        verified_by: null,
        verified_at: null,
        verified_worker_session_id: null,
        verified_lease_epoch: null,
        pending_retry_from_lease_epoch: input.retryFromLeaseEpoch ?? null,
        pending_abandon_from_lease_epoch: null,
        close_reason: "retry: " + reason,
        updated_at: now,
      }
    : entry)
  return { ...current, version: 3, updated_at: now, assignments, workers: current.workers, conflicts: current.conflicts }
}

export function reassignWorkPackage(
  current: WorkerRegistry,
  input: { assignmentID: string; actor: string; targetAgent: string; verificationAgent?: string; reason: string; retryFromLeaseEpoch?: number | null },
  now = new Date().toISOString(),
): WorkerRegistry {
  const assignment = current.assignments.find((entry) => entry.assignment_id === input.assignmentID)
  if (!assignment) throw new Error("cannot reassign unknown assignment '" + input.assignmentID + "'")
  if (assignment.status !== "ready" && assignment.status !== "blocked") {
    throw new Error("only ready or blocked assignments may be reassigned (status=" + assignment.status + ")")
  }
  const actor = String(input.actor ?? "").trim().toLowerCase()
  if (!getAgentCapability(actor)?.mayDelegate) {
    throw new Error("only Root or Orchestrator may reassign a work package")
  }
  const targetAgent = String(input.targetAgent ?? "").trim().toLowerCase()
  const cap = getAgentCapability(targetAgent)
  if (!cap || !cap.sliceScopes.length) {
    throw new Error("target agent '" + targetAgent + "' is not a registered slice-writing agent")
  }
  for (const path of assignment.writable_paths) {
    const denial = pathDenialForAgent(targetAgent, path)
    if (denial) {
      throw new Error("path '" + path + "' is denied for reassigned agent '" + targetAgent + "' (" + denial + ")")
    }
  }
  const verificationAgent = input.verificationAgent
    ? String(input.verificationAgent).trim().toLowerCase()
    : assignment.verification_agent
  if (!getAgentCapability(verificationAgent)?.canVerify) {
    throw new Error("verification agent '" + verificationAgent + "' is not declared as a verifier or reviewer")
  }
  const reason = String(input.reason ?? "").trim()
  if (!reason || reason.length > 1_000) throw new Error("reassign reason is required and must be <=1000 characters")
  assertSafelyStoppedForControl(current, assignment, "reassign")

  if (input.retryFromLeaseEpoch !== undefined && input.retryFromLeaseEpoch !== null
    && (!Number.isInteger(input.retryFromLeaseEpoch) || input.retryFromLeaseEpoch < 1)) {
    throw new Error("retryFromLeaseEpoch must be a positive integer")
  }
  const assignments = current.assignments.map((entry) => entry.assignment_id === input.assignmentID
    ? {
        ...entry,
        target_agent: targetAgent,
        verification_agent: verificationAgent,
        status: "ready" as AssignmentStatus,
        dispatch_nonce: null,
        dispatch_lease_epoch: null,
        dispatch_session_id: null,
        claimed_session_id: null,
        worker_result: null,
        verification_outcome: null,
        verification_evidence: [],
        verified_by: null,
        verified_at: null,
        verified_worker_session_id: null,
        verified_lease_epoch: null,
        pending_retry_from_lease_epoch: input.retryFromLeaseEpoch ?? null,
        pending_abandon_from_lease_epoch: null,
        close_reason: "reassigned: " + reason,
        updated_at: now,
      }
    : entry)
  return { ...current, version: 3, updated_at: now, assignments }
}

export function applyWorkerEvent(
  current: WorkerRegistry,
  event: { type?: string; data?: Record<string, any> },
  slice: ActiveSlice | null,
  now = new Date().toISOString(),
): WorkerRegistry {
  const type = String(event?.type ?? "")
  const data = event?.data ?? {}
  const sessionID = typeof data.sessionID === "string" ? data.sessionID : ""
  if (!sessionID) return current

  let workers = [...current.workers]
  const index = workers.findIndex((worker) => worker.session_id === sessionID)
  if (type === "session.step.started") {
    const previous = index >= 0 ? workers[index] : undefined
    const dispatchedAssignment = current.assignments.find((entry) =>
      entry.status === "dispatched" && entry.dispatch_session_id === sessionID,
    )
    const agent = typeof data.agent === "string"
      ? data.agent.toLowerCase()
      : previous?.agent ?? dispatchedAssignment?.target_agent ?? "unknown"
    const sliceID = slice?.sliceId ?? null
    const previousAssignment = previous?.assignment_id
      ? current.assignments.find((entry) => entry.assignment_id === previous.assignment_id)
      : undefined
    const claimedAssignment = current.assignments.find((entry) =>
      entry.status === "claimed" && entry.claimed_session_id === sessionID,
    )
    const retainClaim = previous?.slice_id === sliceID
      && previousAssignment?.status === "claimed"
      && previousAssignment.claimed_session_id === sessionID
    const linkedAssignmentID = retainClaim
      ? previous?.assignment_id ?? null
      : claimedAssignment?.assignment_id ?? dispatchedAssignment?.assignment_id ?? null
    const record: WorkerRecord = {
      session_id: sessionID,
      agent,
      status: "active",
      slice_id: sliceID,
      assignment_id: linkedAssignmentID,
      owned_files: retainClaim ? previous?.owned_files ?? [] : [],
      parent_id: typeof data.parentID === "string" ? data.parentID : previous?.parent_id ?? null,
      started_at: previous?.started_at ?? now,
      last_seen_at: now,
      last_event: type,
      last_assistant_message_id: null,
      last_assistant_text_nonempty: false,
      last_assistant_finish: null,
    }
    if (index >= 0) workers[index] = record
    else workers.push(record)
  } else if (type === "session.text.ended") {
    if (index < 0) return current
    const previous = workers[index]
    const messageID = typeof data.assistantMessageID === "string" ? data.assistantMessageID : null
    workers[index] = {
      ...previous!,
      last_assistant_message_id: messageID,
      last_assistant_text_nonempty: typeof data.text === "string" && data.text.trim().length > 0,
      last_seen_at: now,
      last_event: type,
    }
  } else if (type === "session.step.ended") {
    if (index < 0) return current
    const previous = workers[index]
    const messageID = typeof data.assistantMessageID === "string" ? data.assistantMessageID : null
    const finish = ["stop", "length", "tool-calls", "content-filter", "error", "unknown"].includes(data.finish)
      ? data.finish as WorkerRecord["last_assistant_finish"]
      : "unknown"
    const outputNonempty = previous?.last_assistant_message_id === messageID
      && previous?.last_assistant_text_nonempty === true
    workers[index] = {
      ...previous!,
      last_assistant_message_id: messageID,
      last_assistant_text_nonempty: outputNonempty,
      last_assistant_finish: finish,
      last_seen_at: now,
      last_event: type,
    }
  } else if (["session.idle", "session.execution.succeeded", "session.execution.failed", "session.execution.interrupted", "session.deleted"].includes(type)) {
    const status: WorkerStatus = type === "session.execution.failed" ? "failed"
      : type === "session.execution.interrupted" ? "interrupted"
      : type === "session.deleted" ? "deleted"
      : "idle"
    if (index >= 0) {
      workers[index] = { ...workers[index], status, last_seen_at: now, last_event: type }
    } else {
      const dispatched = current.assignments.find((entry) =>
        (entry.status === "dispatched" || entry.status === "blocked")
        && entry.dispatch_session_id === sessionID && !entry.claimed_session_id,
      )
      if (dispatched) {
        workers.push({
          session_id: sessionID,
          agent: dispatched.target_agent,
          status,
          slice_id: dispatched.slice_id,
          assignment_id: dispatched.assignment_id,
          owned_files: [],
          parent_id: null,
          started_at: now,
          last_seen_at: now,
          last_event: type,
        })
      }
    }
  } else {
    return current
  }

  let assignments = current.assignments
  if (type === "session.step.ended") {
    const worker = workers.find((entry) => entry.session_id === sessionID)
    const assignment = worker?.assignment_id
      ? assignments.find((entry) => entry.assignment_id === worker.assignment_id)
      : assignments.find((entry) => entry.dispatch_session_id === sessionID && ["dispatched", "claimed"].includes(entry.status))
    if (assignment && ["dispatched", "claimed"].includes(assignment.status)) {
      const finish = worker?.last_assistant_finish ?? "unknown"
      const completeText = finish === "stop"
        && worker?.last_assistant_message_id === data.assistantMessageID
        && worker?.last_assistant_text_nonempty === true
      const reason = finish === "length"
        ? "Incomplete model output: finish=length"
        : finish === "content-filter"
          ? "Incomplete model output: finish=content-filter"
          : finish === "error" || finish === "unknown"
            ? "Incomplete model output: finish=" + finish
            : !completeText && finish === "stop"
              ? "Incomplete model output: empty or missing final text"
              : null
      if (reason) {
        assignments = assignments.map((entry) => entry.assignment_id === assignment.assignment_id
          ? { ...entry, status: "blocked" as const, close_reason: reason, updated_at: now }
          : entry)
      }
    }
  }
  if (["session.execution.succeeded", "session.execution.failed", "session.execution.interrupted", "session.deleted"].includes(type)) {
    const worker = workers.find((entry) => entry.session_id === sessionID)
    const assignment = worker?.assignment_id
      ? assignments.find((entry) => entry.assignment_id === worker.assignment_id)
      : assignments.find((entry) => entry.status === "dispatched" && entry.dispatch_session_id === sessionID)
    const isClaimedSession = assignment?.status === "claimed" && assignment.claimed_session_id === sessionID
    const isDispatchedSession = assignment?.status === "dispatched" && assignment.dispatch_session_id === sessionID
    const outputComplete = worker?.last_assistant_finish === "stop"
      && worker.last_assistant_text_nonempty === true
    const validResult = assignment ? hasMatchingWorkerResult(assignment, sessionID) : false
    const targetStatus: AssignmentStatus = type === "session.execution.succeeded"
      ? validResult && outputComplete ? "ready_for_verification" : "blocked"
      : "blocked"
    if (assignment && (isClaimedSession || isDispatchedSession)) {
      assignments = assignments.map((entry) => entry.assignment_id === assignment.assignment_id
        ? {
            ...entry,
            status: targetStatus,
            close_reason: targetStatus === "blocked"
              ? entry.close_reason ?? (type === "session.execution.succeeded"
                  ? !hasMatchingWorkerResult(entry, sessionID) ? "Worker completed without a persisted structured result from the current session"
                    : "Worker completed without a non-empty final assistant response"
                  : "Worker session ended without successful completion")
              : entry.close_reason,
            updated_at: now,
          }
        : entry)
    }
  }

  const next: WorkerRegistry = { ...current, version: 3, updated_at: now, workers, assignments, conflicts: [] }
  next.conflicts = buildWorkerConflicts(workers)
  return mergeWorkerRegistries(emptyWorkerRegistry(now), next, now)
}

export function reconcileWorker(
  worker: WorkerRecord,
  session: Record<string, any> | null,
): WorkerRecord {
  if (!session) return { ...worker, status: "stale", last_event: "startup.reconcile.missing" }
  const time = session.time ?? {}
  const outcome = String(session.outcome ?? "").toLowerCase()
  const status: WorkerStatus = time.idle === undefined ? "active"
    : outcome === "failed" ? "failed"
    : outcome === "interrupted" ? "interrupted"
    : "idle"
  const lastEvent = ["success", "succeeded"].includes(outcome)
    ? "startup.reconcile.execution.succeeded"
    : status === "failed" || status === "interrupted"
      ? "startup.reconcile.execution." + status
      : "startup.reconcile"
  return {
    ...worker,
    status,
    parent_id: typeof session.parentID === "string" ? session.parentID : worker.parent_id,
    last_event: lastEvent,
  }
}

export const DEFAULT_MAX_COORDINATOR_CHILDREN = 24
export const DEFAULT_MAX_COORDINATOR_DEPTH = 3

export function coordinatorSessionLineage(
  registry: WorkerRegistry,
  sessionID: string,
  limits: { maxChildren?: number; maxDepth?: number } = {},
): { child_count: number; depth: number; max_children: number; max_depth: number; rotation_required: boolean; reason: string | null } {
  const maxChildren = limits.maxChildren ?? DEFAULT_MAX_COORDINATOR_CHILDREN
  const maxDepth = limits.maxDepth ?? DEFAULT_MAX_COORDINATOR_DEPTH
  const childCount = registry.assignments.filter((a) => a.dispatch_parent_session_id === sessionID).length
  const workerBySession = new Map(registry.workers.map((w) => [w.session_id, w]))
  let depth = 0
  let cursor: string | null = sessionID
  const seen = new Set<string>()
  while (cursor && !seen.has(cursor)) {
    seen.add(cursor)
    const parent = workerBySession.get(cursor)?.parent_id ?? null
    if (!parent) break
    depth += 1
    cursor = parent
  }
  const reasons: string[] = []
  if (childCount >= maxChildren) reasons.push(`child_count ${childCount} >= max ${maxChildren}`)
  if (depth >= maxDepth) reasons.push(`depth ${depth} >= max ${maxDepth}`)
  return {
    child_count: childCount,
    depth,
    max_children: maxChildren,
    max_depth: maxDepth,
    rotation_required: reasons.length > 0,
    reason: reasons.length ? reasons.join("; ") : null,
  }
}

export function normalizeWorkerRegistry(value: unknown, now = new Date().toISOString()): WorkerRegistry {
  if (!value || typeof value !== "object") return emptyWorkerRegistry(now)
  const source = value as Record<string, any>
  if (![1, 2, 3].includes(source.version) || !Array.isArray(source.workers)) return emptyWorkerRegistry(now)
  const legacyRegistry = source.version < 3
  const workers = trimWorkers(source.workers.filter((worker: any) =>
    worker && typeof worker.session_id === "string" && typeof worker.agent === "string"
      && VALID_STATUSES.has(worker.status) && Array.isArray(worker.owned_files)
      && typeof worker.last_seen_at === "string",
  ).map((worker: any) => ({
    ...worker,
    assignment_id: legacyRegistry ? null : typeof worker.assignment_id === "string" ? worker.assignment_id : null,
    owned_files: legacyRegistry ? [] : worker.owned_files,
    slice_id: typeof worker.slice_id === "string" ? worker.slice_id : null,
    parent_id: typeof worker.parent_id === "string" ? worker.parent_id : null,
    last_event: legacyRegistry ? "registry.v3.migration.requires_new_assignment" : worker.last_event,
  })) as WorkerRecord[])

  const assignments = trimAssignments((legacyRegistry ? [] : Array.isArray(source.assignments) ? source.assignments : [])
    .filter((assignment: any) =>
      assignment && typeof assignment.assignment_id === "string"
      && typeof assignment.target_agent === "string"
      && typeof assignment.slice_id === "string"
      && VALID_ASSIGNMENT_STATUSES.has(assignment.status)
      && Array.isArray(assignment.input_paths)
      && Array.isArray(assignment.writable_paths)
      && Array.isArray(assignment.expected_outputs)
      && Array.isArray(assignment.acceptance_criteria)
      && typeof assignment.verification_agent === "string"
      && typeof assignment.created_at === "string"
      && typeof assignment.updated_at === "string",
    ).map((assignment: any) => ({
      ...assignment,
      dispatch_session_id: typeof assignment.dispatch_session_id === "string" ? assignment.dispatch_session_id : null,
      depends_on: Array.isArray(assignment.depends_on) ? assignment.depends_on.filter((id: any) => typeof id === "string") : [],
      attempts: Number.isInteger(assignment.attempts) ? assignment.attempts : 0,
      max_attempts: Number.isInteger(assignment.max_attempts) ? assignment.max_attempts : 3,
      verified_worker_session_id: typeof assignment.verified_worker_session_id === "string" ? assignment.verified_worker_session_id : null,
      verified_lease_epoch: Number.isInteger(assignment.verified_lease_epoch) && assignment.verified_lease_epoch >= 1 ? assignment.verified_lease_epoch : null,
      pending_retry_from_lease_epoch: Number.isInteger(assignment.pending_retry_from_lease_epoch) && assignment.pending_retry_from_lease_epoch >= 1 ? assignment.pending_retry_from_lease_epoch : null,
      pending_abandon_from_lease_epoch: Number.isInteger(assignment.pending_abandon_from_lease_epoch) && assignment.pending_abandon_from_lease_epoch >= 0 ? assignment.pending_abandon_from_lease_epoch : null,
      dispatch_lease_epoch: Number.isInteger(assignment.dispatch_lease_epoch) && assignment.dispatch_lease_epoch >= 1 ? assignment.dispatch_lease_epoch : null,
    })) as WorkPackageRecord[])

  const registry: WorkerRegistry = {
    version: 3,
    updated_at: typeof source.updated_at === "string" ? source.updated_at : now,
    workers,
    assignments,
    conflicts: [],
  }
  registry.conflicts = buildWorkerConflicts(workers)
  return registry
}
