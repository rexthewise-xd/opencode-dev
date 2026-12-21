/**
 * Trust-On-First-Use (TOFU) approval & content-fingerprint store (Phase 13).
 *
 * Repository-provided build/test/format commands are untrusted executable input.
 * Before any project-local command runs, its normalized command, environment,
 * executable identity, project config/lockfiles, and declared transitive
 * build-hook/script dependencies must match a user-local TOFU approval stored
 * OUTSIDE the repository (`XDG_STATE_HOME` / `~/.local/state/opencode-dev/`).
 *
 * Any change to a fingerprinted file's contents (not just its path) invalidates
 * approval and requires explicit human reapproval. Undeclared dynamic
 * dependencies are blocked.
 */
import { createHash, randomUUID } from "node:crypto"
import { accessSync, constants } from "node:fs"
import { mkdir, open, readFile, realpath, rename, stat, unlink } from "node:fs/promises"
import { homedir } from "node:os"
import { dirname, isAbsolute, join, relative, resolve } from "node:path"
import { withWorkerRegistryLock } from "./worker-registry-store"

const MAX_STORE_BYTES = 2 * 1024 * 1024
const MAX_DEPENDENCY_BYTES = 2 * 1024 * 1024

export interface TofuCommandSpec {
  workspaceRoot: string
  command: string
  args: string[]
  env?: Record<string, string>
  /** Explicit project config, lockfiles, and build-hook/script dependencies (workspace-relative). */
  declaredDependencies: string[]
}

export interface TofuFingerprint {
  fingerprint: string
  workspace_root: string
  normalized_command: string[]
  env_keys: Record<string, string>
  executable_path: string | null
  executable_sha256: string | null
  dependencies: Record<string, string>
}

export interface TofuApprovalRecord {
  approval_id: string
  workspace_root: string
  command_key: string
  fingerprint: string
  approved_by: string
  approved_at: string
  reason: string
  details: TofuFingerprint
}

export interface TofuApprovalStore {
  version: 1
  approvals: TofuApprovalRecord[]
}

export type TofuCheckResult =
  | { trusted: true; approval: TofuApprovalRecord; computed: TofuFingerprint }
  | { trusted: false; reason: "not_approved" | "fingerprint_changed" | "undeclared_dependency" | "workspace_missing"; message: string; computed?: TofuFingerprint }

export function defaultTofuStorePath(): string {
  const stateHome = process.env.XDG_STATE_HOME || join(homedir(), ".local", "state", "opencode-dev")
  return join(stateHome, "tofu-approvals.json")
}

function sha256Buffer(data: Buffer | string): string {
  return createHash("sha256").update(data).digest("hex")
}

function resolveExecutable(command: string, cwd: string): string | null {
  if (!command || typeof command !== "string") return null
  if (command.includes("/") || command.includes("\\")) {
    const candidate = isAbsolute(command) ? command : resolve(cwd, command)
    try {
      accessSync(candidate, constants.X_OK)
      return candidate
    } catch {
      return null
    }
  }
  const pathEntries = (process.env.PATH ?? "").split(":").filter(Boolean)
  for (const dir of pathEntries) {
    const candidate = join(dir, command)
    try {
      accessSync(candidate, constants.X_OK)
      return candidate
    } catch {
      /* continue */
    }
  }
  return null
}

function canonicalizeDependencyPath(workspaceReal: string, rel: string): string {
  if (!rel || typeof rel !== "string" || isAbsolute(rel) || rel.includes("\\") || rel.split("/").includes("..")) {
    throw new Error("TOFU dependency path must be a normalized workspace-relative path: " + rel)
  }
  const normalized = rel.replace(/\/+/g, "/").replace(/^\.\//, "")
  if (!normalized || normalized === ".") throw new Error("TOFU dependency path cannot be empty: " + rel)
  return normalized
}

/**
 * Computes a deterministic content fingerprint covering:
 * - canonical workspace root
 * - normalized command + args
 * - sorted environment overrides
 * - resolved executable path + binary SHA-256
 * - SHA-256 of every declared dependency file's contents
 */
export async function computeCommandFingerprint(spec: TofuCommandSpec): Promise<TofuFingerprint> {
  const workspaceReal = await realpath(resolve(spec.workspaceRoot))
  if (!spec.command || typeof spec.command !== "string") {
    throw new Error("TOFU command must be a non-empty string")
  }
  const normalizedCommand = [spec.command.trim(), ...spec.args.map((arg) => String(arg))]
  const envEntries = Object.entries(spec.env ?? {})
    .filter((entry): entry is [string, string] => typeof entry[1] === "string")
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  const envKeys = Object.fromEntries(envEntries)

  const resolvedExe = resolveExecutable(spec.command.trim(), workspaceReal)
  let exeReal: string | null = null
  let exeHash: string | null = null
  if (resolvedExe) {
    exeReal = await realpath(resolvedExe).catch(() => resolvedExe)
    const exeStat = await stat(exeReal).catch(() => null)
    if (exeStat && exeStat.isFile() && exeStat.size <= 128 * 1024 * 1024) {
      exeHash = sha256Buffer(await readFile(exeReal))
    }
  }

  const uniqueDeps = [...new Set(spec.declaredDependencies.map((dep) => canonicalizeDependencyPath(workspaceReal, dep)))].sort()
  const dependencies: Record<string, string> = {}
  for (const dep of uniqueDeps) {
    const abs = resolve(workspaceReal, dep)
    const real = await realpath(abs).catch((error: any) => {
      if (error?.code === "ENOENT") throw new Error("declared TOFU dependency is missing: " + dep)
      throw error
    })
    const relFromRoot = relative(workspaceReal, real)
    if (!relFromRoot || relFromRoot.startsWith("..") || isAbsolute(relFromRoot)) {
      throw new Error("declared TOFU dependency escapes workspace: " + dep)
    }
    const info = await stat(real)
    if (!info.isFile()) throw new Error("declared TOFU dependency must be a regular file: " + dep)
    if (info.size > MAX_DEPENDENCY_BYTES) throw new Error("declared TOFU dependency exceeds 2 MiB limit: " + dep)
    dependencies[dep] = sha256Buffer(await readFile(real))
  }

  const canonicalPayload = JSON.stringify({
    workspace_root: workspaceReal,
    normalized_command: normalizedCommand,
    env_keys: envKeys,
    executable_path: exeReal,
    executable_sha256: exeHash,
    dependencies,
  })

  return {
    fingerprint: sha256Buffer(canonicalPayload),
    workspace_root: workspaceReal,
    normalized_command: normalizedCommand,
    env_keys: envKeys,
    executable_path: exeReal,
    executable_sha256: exeHash,
    dependencies,
  }
}

export function commandKeyFor(fingerprint: Pick<TofuFingerprint, "workspace_root" | "normalized_command">): string {
  return fingerprint.workspace_root + "::" + fingerprint.normalized_command.join("\u0000")
}

export async function readTofuStore(storePath = defaultTofuStorePath()): Promise<TofuApprovalStore> {
  try {
    const info = await stat(storePath)
    if (info.size > MAX_STORE_BYTES) throw new Error("TOFU approval store exceeds " + MAX_STORE_BYTES + " bytes")
    const parsed = JSON.parse(await readFile(storePath, "utf8"))
    if (!parsed || parsed.version !== 1 || !Array.isArray(parsed.approvals)) {
      throw new Error("TOFU approval store has unsupported schema")
    }
    return parsed as TofuApprovalStore
  } catch (error: any) {
    if (error?.code === "ENOENT") return { version: 1, approvals: [] }
    if (error instanceof SyntaxError) throw new Error("TOFU approval store is malformed JSON")
    throw error
  }
}

export async function writeTofuStore(store: TofuApprovalStore, storePath = defaultTofuStorePath()): Promise<void> {
  await mkdir(dirname(storePath), { recursive: true, mode: 0o700 })
  const temporary = storePath + "." + process.pid + "." + randomUUID() + ".tmp"
  const handle = await open(temporary, "w", 0o600)
  try {
    await handle.writeFile(JSON.stringify(store, null, 2) + "\n", "utf8")
    await handle.sync()
  } finally {
    await handle.close()
  }
  await rename(temporary, storePath).catch(async (error) => {
    await unlink(temporary).catch(() => {})
    throw error
  })
}

export async function recordTofuApproval(input: {
  spec: TofuCommandSpec
  approvedBy: string
  reason: string
  storePath?: string
  now?: string
}): Promise<TofuApprovalRecord> {
  const actor = String(input.approvedBy ?? "").trim()
  if (!actor) throw new Error("TOFU approval requires an explicit human approver")
  const reason = String(input.reason ?? "").trim()
  if (!reason) throw new Error("TOFU approval requires a reason")
  const computed = await computeCommandFingerprint(input.spec)
  const key = commandKeyFor(computed)
  const storePath = input.storePath ?? defaultTofuStorePath()
  const now = input.now ?? new Date().toISOString()
  const record: TofuApprovalRecord = {
    approval_id: randomUUID(),
    workspace_root: computed.workspace_root,
    command_key: key,
    fingerprint: computed.fingerprint,
    approved_by: actor,
    approved_at: now,
    reason,
    details: computed,
  }
  await withWorkerRegistryLock(storePath + ".lock", async () => {
    const store = await readTofuStore(storePath)
    const remaining = store.approvals.filter((entry) => entry.command_key !== key)
    remaining.push(record)
    await writeTofuStore({ version: 1, approvals: remaining }, storePath)
  })
  return record
}

export async function revokeTofuApproval(input: {
  workspaceRoot: string
  command: string
  args: string[]
  storePath?: string
}): Promise<boolean> {
  const workspaceReal = await realpath(resolve(input.workspaceRoot))
  const key = commandKeyFor({
    workspace_root: workspaceReal,
    normalized_command: [input.command.trim(), ...input.args.map((arg) => String(arg))],
  })
  const storePath = input.storePath ?? defaultTofuStorePath()
  let removed = false
  await withWorkerRegistryLock(storePath + ".lock", async () => {
    const store = await readTofuStore(storePath)
    const remaining = store.approvals.filter((entry) => entry.command_key !== key)
    removed = remaining.length !== store.approvals.length
    if (removed) await writeTofuStore({ version: 1, approvals: remaining }, storePath)
  })
  return removed
}

export async function verifyTofuApproval(input: {
  spec: TofuCommandSpec
  observedDependencies?: string[]
  storePath?: string
}): Promise<TofuCheckResult> {
  const storePath = input.storePath ?? defaultTofuStorePath()
  let computed: TofuFingerprint
  try {
    computed = await computeCommandFingerprint(input.spec)
  } catch (error: any) {
    return {
      trusted: false,
      reason: "workspace_missing",
      message: error instanceof Error ? error.message : String(error),
    }
  }
  if (input.observedDependencies?.length) {
    const declared = new Set(Object.keys(computed.dependencies))
    const undeclared = input.observedDependencies.filter((dep) => !declared.has(dep))
    if (undeclared.length > 0) {
      return {
        trusted: false,
        reason: "undeclared_dependency",
        message: "undeclared dynamic execution dependencies blocked: " + undeclared.join(", "),
        computed,
      }
    }
  }
  const store = await readTofuStore(storePath)
  const key = commandKeyFor(computed)
  const existing = store.approvals.find((entry) => entry.command_key === key)
  if (!existing) {
    return {
      trusted: false,
      reason: "not_approved",
      message: "project command requires explicit TOFU human approval: " + computed.normalized_command.join(" "),
      computed,
    }
  }
  if (existing.fingerprint !== computed.fingerprint) {
    return {
      trusted: false,
      reason: "fingerprint_changed",
      message: "TOFU approval invalidated because command, executable, environment, or fingerprinted file contents changed",
      computed,
    }
  }
  return { trusted: true, approval: existing, computed }
}
