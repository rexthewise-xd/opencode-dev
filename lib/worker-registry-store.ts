import { dlopen, FFIType } from "bun:ffi"
import { randomUUID } from "node:crypto"
import { open, mkdir, chmod, readFile, rename, unlink, writeFile } from "node:fs/promises"
import { dirname } from "node:path"
import { emptyWorkerRegistry, normalizeWorkerRegistry, type WorkerRegistry } from "./worker-registry-core"

const LOCK_ATTEMPTS = 100
const LOCK_DELAY_MS = 25
const VALID_STATUSES = new Set(["active", "idle", "failed", "interrupted", "stale", "unknown", "deleted"])

function validRelativePath(value: string): boolean {
  const path = value.replace(/\\/g, "/")
  return Boolean(path) && !path.startsWith("/") && !/^[a-zA-Z]:\//.test(path)
    && !path.includes("*") && !path.includes("?")
    && !path.split("/").some((part) => !part || part === "." || part === "..")
}

export function assertWorkerRegistryShape(value: unknown): asserts value is Record<string, any> {
  if (!value || typeof value !== "object") throw new Error("worker registry must be a JSON object")
  const source = value as Record<string, any>
  if (![1, 2, 3].includes(source.version)) throw new Error("worker registry has an unsupported version")
  if (typeof source.updated_at !== "string" || !Array.isArray(source.workers)) {
    throw new Error("worker registry is missing updated_at or workers")
  }
  if (source.version === 3 && !Array.isArray(source.assignments)) {
    throw new Error("worker registry v3 is missing assignments")
  }
  if (source.conflicts !== undefined && !Array.isArray(source.conflicts)) {
    throw new Error("worker registry conflicts field is malformed")
  }
  for (const [index, worker] of source.workers.entries()) {
    if (!worker || typeof worker !== "object"
      || typeof worker.session_id !== "string" || !worker.session_id
      || typeof worker.agent !== "string" || !worker.agent
      || !VALID_STATUSES.has(worker.status)
      || !Array.isArray(worker.owned_files)
      || !worker.owned_files.every((file: unknown) => typeof file === "string" && validRelativePath(file))
      || typeof worker.started_at !== "string"
      || typeof worker.last_seen_at !== "string"
      || typeof worker.last_event !== "string"
      || (worker.slice_id !== null && worker.slice_id !== undefined && typeof worker.slice_id !== "string")
      || (worker.parent_id !== null && worker.parent_id !== undefined && typeof worker.parent_id !== "string")
      || (worker.assignment_id !== null && worker.assignment_id !== undefined && typeof worker.assignment_id !== "string")
      || (worker.last_assistant_message_id !== undefined && worker.last_assistant_message_id !== null && typeof worker.last_assistant_message_id !== "string")
      || (worker.last_assistant_text_nonempty !== undefined && typeof worker.last_assistant_text_nonempty !== "boolean")
      || (worker.last_assistant_finish !== undefined && worker.last_assistant_finish !== null
        && !["stop", "length", "tool-calls", "content-filter", "error", "unknown"].includes(worker.last_assistant_finish))) {
      throw new Error(`worker registry record ${index} is malformed`)
    }
  }

  const assignmentStatuses = new Set(["ready", "dispatching", "dispatched", "claimed", "ready_for_verification", "blocked", "completed", "abandoned"])
  for (const [index, assignment] of (Array.isArray(source.assignments) ? source.assignments : []).entries()) {
    if (!assignment || typeof assignment !== "object"
      || typeof assignment.assignment_id !== "string" || !assignment.assignment_id
      || typeof assignment.target_agent !== "string" || !assignment.target_agent
      || typeof assignment.objective !== "string" || !assignment.objective
      || typeof assignment.slice_id !== "string" || !assignment.slice_id
      || !Array.isArray(assignment.input_paths)
      || !assignment.input_paths.every((file: unknown) => typeof file === "string" && validRelativePath(file))
      || !Array.isArray(assignment.writable_paths) || assignment.writable_paths.length === 0
      || !assignment.writable_paths.every((file: unknown) => typeof file === "string" && validRelativePath(file))
      || !Array.isArray(assignment.expected_outputs) || assignment.expected_outputs.length === 0
      || !assignment.expected_outputs.every((entry: unknown) => typeof entry === "string" && entry.trim())
      || !Array.isArray(assignment.acceptance_criteria) || assignment.acceptance_criteria.length === 0
      || !assignment.acceptance_criteria.every((entry: unknown) => typeof entry === "string" && entry.trim())
      || typeof assignment.verification_agent !== "string" || !assignment.verification_agent
      || !assignmentStatuses.has(assignment.status)
      || (assignment.dispatch_session_id !== null && assignment.dispatch_session_id !== undefined && typeof assignment.dispatch_session_id !== "string")
      || (assignment.dispatch_nonce !== undefined && assignment.dispatch_nonce !== null && typeof assignment.dispatch_nonce !== "string")
      || (assignment.dispatch_lease_epoch !== undefined && assignment.dispatch_lease_epoch !== null
        && (!Number.isInteger(assignment.dispatch_lease_epoch) || assignment.dispatch_lease_epoch < 1))
      || (assignment.dispatch_ambiguous_reason !== undefined && assignment.dispatch_ambiguous_reason !== null && typeof assignment.dispatch_ambiguous_reason !== "string")
      || (assignment.depends_on !== undefined && (!Array.isArray(assignment.depends_on) || !assignment.depends_on.every((entry: unknown) => typeof entry === "string" && entry.trim())))
      || (assignment.max_attempts !== undefined && (!Number.isInteger(assignment.max_attempts) || assignment.max_attempts < 1 || assignment.max_attempts > 10))
      || (assignment.attempts !== undefined && (!Number.isInteger(assignment.attempts) || assignment.attempts < 0))
      || (assignment.status === "dispatched" && typeof assignment.dispatch_session_id !== "string")
      || (assignment.claimed_session_id !== null && assignment.claimed_session_id !== undefined && typeof assignment.claimed_session_id !== "string")
      || (["claimed", "ready_for_verification"].includes(assignment.status) && typeof assignment.claimed_session_id !== "string")
      || (assignment.status === "blocked" && typeof assignment.claimed_session_id !== "string" && typeof assignment.dispatch_session_id !== "string")
      || (assignment.worker_result !== undefined && assignment.worker_result !== null && (
        typeof assignment.worker_result !== "object"
        || typeof assignment.worker_result.summary !== "string" || !assignment.worker_result.summary.trim()
        || assignment.worker_result.summary.length > 2_000
        || !Array.isArray(assignment.worker_result.changed_paths)
        || !assignment.worker_result.changed_paths.every((entry: unknown) => typeof entry === "string" && validRelativePath(entry))
        || !Array.isArray(assignment.worker_result.decisions) || assignment.worker_result.decisions.length > 10
        || !assignment.worker_result.decisions.every((entry: unknown) => typeof entry === "string" && entry.trim() && entry.length <= 1_000)
        || !Array.isArray(assignment.worker_result.blockers) || assignment.worker_result.blockers.length > 10
        || !assignment.worker_result.blockers.every((entry: unknown) => typeof entry === "string" && entry.trim() && entry.length <= 1_000)
        || !Array.isArray(assignment.worker_result.checks_run) || assignment.worker_result.checks_run.length > 10
        || !assignment.worker_result.checks_run.every((entry: unknown) => typeof entry === "string" && entry.trim() && entry.length <= 1_000)
        || typeof assignment.worker_result.submitted_at !== "string"
        || typeof assignment.worker_result.submitted_by !== "string"
        || assignment.worker_result.submitted_by !== assignment.claimed_session_id
      ))
      || (assignment.worker_self_checks !== undefined && (!Array.isArray(assignment.worker_self_checks)
        || assignment.worker_self_checks.length > 10
        || !assignment.worker_self_checks.every((check: any) =>
          check && typeof check === "object"
          && typeof check.check_id === "string" && check.check_id.length > 0
          && typeof check.assignment_id === "string" && check.assignment_id === assignment.assignment_id
          && typeof check.session_id === "string" && check.session_id.length > 0
          && typeof check.agent === "string" && check.agent.length > 0
          && Number.isInteger(check.lease_epoch) && check.lease_epoch >= 1
          && (check.mode === "compile" || check.mode === "fmt")
          && typeof check.package_scope === "string" && check.package_scope.length > 0
          && typeof check.command === "string" && check.command.length > 0
          && typeof check.started_at === "string"
          && typeof check.completed_at === "string"
          && Number.isFinite(check.duration_ms) && check.duration_ms >= 0
          && Number.isInteger(check.exit_code)
          && ["passed", "failed", "timeout", "error"].includes(check.outcome)
          && typeof check.diagnostic_excerpt === "string" && check.diagnostic_excerpt.length <= 2_000)))
      || (assignment.verification_outcome !== undefined && assignment.verification_outcome !== null && !["pass", "fail"].includes(assignment.verification_outcome))
      || (assignment.verification_evidence !== undefined && (!Array.isArray(assignment.verification_evidence) || !assignment.verification_evidence.every((entry: unknown) => typeof entry === "string")))
      || (assignment.verified_by !== undefined && assignment.verified_by !== null && typeof assignment.verified_by !== "string")
      || (assignment.verified_at !== undefined && assignment.verified_at !== null && typeof assignment.verified_at !== "string")
      || (assignment.verified_worker_session_id !== undefined && assignment.verified_worker_session_id !== null && typeof assignment.verified_worker_session_id !== "string")
      || (assignment.verified_lease_epoch !== undefined && assignment.verified_lease_epoch !== null
        && (!Number.isInteger(assignment.verified_lease_epoch) || assignment.verified_lease_epoch < 1))
      || (assignment.pending_retry_from_lease_epoch !== undefined && assignment.pending_retry_from_lease_epoch !== null
        && (!Number.isInteger(assignment.pending_retry_from_lease_epoch) || assignment.pending_retry_from_lease_epoch < 1))
      || (assignment.pending_abandon_from_lease_epoch !== undefined && assignment.pending_abandon_from_lease_epoch !== null
        && (!Number.isInteger(assignment.pending_abandon_from_lease_epoch) || assignment.pending_abandon_from_lease_epoch < 0))
      || (assignment.close_reason !== undefined && assignment.close_reason !== null && typeof assignment.close_reason !== "string")
      || typeof assignment.created_at !== "string"
      || typeof assignment.updated_at !== "string") {
      throw new Error(`worker registry assignment ${index} is malformed`)
    }
  }
}

export async function readWorkerRegistry(file: string, allowMissing = false): Promise<WorkerRegistry> {
  let raw: string
  try {
    raw = await readFile(file, "utf8")
  } catch (error) {
    if (allowMissing && (error as NodeJS.ErrnoException)?.code === "ENOENT") return emptyWorkerRegistry()
    throw error
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (error) {
    throw new Error("worker registry JSON is corrupt: " + (error instanceof Error ? error.message : String(error)))
  }
  assertWorkerRegistryShape(parsed)
  return normalizeWorkerRegistry(parsed)
}

// Linux kernel-managed advisory lock via flock(2) on a stable inode.
// Never unlink the lock file on release: all processes must lock the same inode.
// SIGKILL automatically releases the lock via kernel fd cleanup.
const LOCK_EX = 2
const LOCK_NB = 4
const LOCK_UN = 8

let cachedFlock: ((fd: number, op: number) => number) | null = null
function getFlock(): (fd: number, op: number) => number {
  if (cachedFlock) return cachedFlock
  if (process.platform !== "linux") {
    throw new Error("kernel flock(2) locking is required and supported on Linux only (platform=" + process.platform + ")")
  }
  const libc = dlopen("libc.so.6", {
    flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 },
  })
  cachedFlock = libc.symbols.flock
  return cachedFlock
}

export async function withWorkerRegistryLock<T>(lockFile: string, action: () => Promise<T>): Promise<T> {
  const flock = getFlock()
  await mkdir(dirname(lockFile), { recursive: true, mode: 0o700 })
  const handle = await open(lockFile, "a+", 0o600)
  let locked = false
  try {
    for (let attempt = 0; attempt < LOCK_ATTEMPTS; attempt++) {
      if (flock(handle.fd, LOCK_EX | LOCK_NB) === 0) {
        locked = true
        break
      }
      await new Promise((resolve) => setTimeout(resolve, LOCK_DELAY_MS))
    }
    if (!locked) {
      throw new Error("exclusive operation lock timeout; live owner holds kernel lock on " + lockFile + ". Lock files are never unlinked or stolen automatically.")
    }
    return await action()
  } finally {
    if (locked) {
      try { flock(handle.fd, LOCK_UN) } catch { /* closing fd also releases flock */ }
    }
    await handle.close().catch(() => {})
  }
}

export async function writeWorkerRegistry(file: string, registry: WorkerRegistry): Promise<void> {
  const directory = dirname(file)
  await mkdir(directory, { recursive: true, mode: 0o700 })
  await chmod(directory, 0o700).catch(() => {})
  const temporary = file + ".tmp-" + process.pid + "-" + randomUUID()
  const handle = await open(temporary, "w", 0o600)
  try {
    await handle.writeFile(JSON.stringify(registry, null, 2) + "\n", "utf8")
    await chmod(temporary, 0o600).catch(() => {})
    await handle.sync()
  } catch (error) {
    await handle.close().catch(() => {})
    await unlink(temporary).catch(() => {})
    throw error
  }
  await handle.close()
  await rename(temporary, file).catch(async (error) => {
    await unlink(temporary).catch(() => {})
    throw error
  })
  const dirHandle = await open(directory, "r")
  try {
    await dirHandle.sync()
  } finally {
    await dirHandle.close().catch(() => {})
  }
}

export async function updateWorkerRegistry(
  file: string,
  mutate: (current: WorkerRegistry) => WorkerRegistry,
  allowMissing = false,
): Promise<WorkerRegistry> {
  return withWorkerRegistryLock(file + ".lock", async () => {
    const current = await readWorkerRegistry(file, allowMissing)
    const next = mutate(current)
    await writeWorkerRegistry(file, next)
    return next
  })
}
