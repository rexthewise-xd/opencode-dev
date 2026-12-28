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
      || (assignment.verification_outcome !== undefined && assignment.verification_outcome !== null && !["pass", "fail"].includes(assignment.verification_outcome))
      || (assignment.verification_evidence !== undefined && (!Array.isArray(assignment.verification_evidence) || !assignment.verification_evidence.every((entry: unknown) => typeof entry === "string")))
      || (assignment.verified_by !== undefined && assignment.verified_by !== null && typeof assignment.verified_by !== "string")
      || (assignment.verified_at !== undefined && assignment.verified_at !== null && typeof assignment.verified_at !== "string")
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

export async function withWorkerRegistryLock<T>(lockFile: string, action: () => Promise<T>): Promise<T> {
  let handle: Awaited<ReturnType<typeof open>> | undefined
  for (let attempt = 0; attempt < LOCK_ATTEMPTS; attempt++) {
    let candidate: Awaited<ReturnType<typeof open>> | undefined
    try {
      candidate = await open(lockFile, "wx", 0o600)
      await candidate.writeFile(JSON.stringify({ pid: process.pid, created_at: new Date().toISOString() }))
      await candidate.sync()
      handle = candidate
      break
    } catch (error) {
      if (candidate) {
        await candidate.close().catch(() => {})
        await unlink(lockFile).catch(() => {})
      }
      if ((error as NodeJS.ErrnoException)?.code !== "EEXIST") throw error
      await new Promise((resolve) => setTimeout(resolve, LOCK_DELAY_MS))
    }
  }
  if (!handle) {
    throw new Error("exclusive operation lock timeout; inspect " + lockFile + " and confirm its owner process has exited before manual recovery. The harness will not delete another process's lock automatically.")
  }
  try {
    return await action()
  } finally {
    await handle.close().catch(() => {})
    await unlink(lockFile).catch(() => {})
  }
}

export async function writeWorkerRegistry(file: string, registry: WorkerRegistry): Promise<void> {
  const directory = dirname(file)
  await mkdir(directory, { recursive: true, mode: 0o700 })
  await chmod(directory, 0o700).catch(() => {})
  const temporary = file + ".tmp-" + process.pid + "-" + randomUUID()
  await writeFile(temporary, JSON.stringify(registry, null, 2) + "\n", { encoding: "utf8", mode: 0o600 })
  await chmod(temporary, 0o600).catch(() => {})
  await rename(temporary, file)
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
