/**
 * Configurable, language-neutral project verification policy (Phase 11 & Phase 13).
 *
 * Replaces fixed language/directory assumptions with explicit project
 * configuration:
 * - Validation requirements per task category.
 * - Named build/test/format/static-analysis commands.
 * - Trust-gated execution via TOFU (`lib/tofu-trust.ts`), never a generic
 *   arbitrary-command passthrough.
 * - Serialized execution of conflicting project commands via a workspace lock.
 */
import { readFile, stat } from "node:fs/promises"
import { join, resolve } from "node:path"
import { verifyTofuApproval, type TofuCheckResult } from "./tofu-trust"
import { withWorkerRegistryLock } from "./worker-registry-store"
import { runIsolated, type IsolationResult } from "./os-isolation-runner"

export type TaskCategory = "coding" | "debugging" | "research" | "review" | "testing" | "documentation" | "planning"

export interface ConfiguredCommand {
  id: string
  command: string
  args: string[]
  env?: Record<string, string>
  /** Workspace-relative files fingerprinted for TOFU approval (configs, lockfiles, build scripts). */
  dependencies: string[]
  timeout_ms?: number
  /** Resource group used to serialize conflicting commands (e.g. "cargo-target", "npm-install"). */
  mutex_group?: string
}

export interface CategoryValidationPolicy {
  required_commands: string[]
  require_independent_verifier: boolean
  max_remediation_cycles: number
}

export interface ProjectVerificationConfig {
  version: 1
  language: string
  commands: Record<string, ConfiguredCommand>
  categories: Partial<Record<TaskCategory, CategoryValidationPolicy>>
}

const VALID_CATEGORIES = new Set<TaskCategory>([
  "coding", "debugging", "research", "review", "testing", "documentation", "planning",
])

export function validateProjectVerificationConfig(value: unknown): ProjectVerificationConfig {
  const input = value && typeof value === "object" ? (value as any) : null
  if (!input || input.version !== 1) throw new Error("verification policy version must be 1")
  if (typeof input.language !== "string" || !input.language.trim()) throw new Error("verification policy requires a non-empty language")
  if (!input.commands || typeof input.commands !== "object" || Array.isArray(input.commands)) {
    throw new Error("verification policy requires a commands map")
  }
  const commands: Record<string, ConfiguredCommand> = {}
  for (const [id, raw] of Object.entries<any>(input.commands)) {
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(id)) throw new Error("invalid verification command id '" + id + "'")
    if (!raw || typeof raw.command !== "string" || !raw.command.trim()) throw new Error("command '" + id + "' needs an executable")
    if (!Array.isArray(raw.args)) throw new Error("command '" + id + "' args must be an array")
    if (!Array.isArray(raw.dependencies)) throw new Error("command '" + id + "' dependencies must be an array")
    commands[id] = {
      id,
      command: raw.command.trim(),
      args: raw.args.map(String),
      env: raw.env && typeof raw.env === "object" ? { ...raw.env } : undefined,
      dependencies: raw.dependencies.map(String),
      timeout_ms: typeof raw.timeout_ms === "number" && raw.timeout_ms > 0 ? raw.timeout_ms : undefined,
      mutex_group: typeof raw.mutex_group === "string" && raw.mutex_group.trim() ? raw.mutex_group.trim() : "default",
    }
  }
  const categories: Partial<Record<TaskCategory, CategoryValidationPolicy>> = {}
  if (input.categories && typeof input.categories === "object") {
    for (const [cat, raw] of Object.entries<any>(input.categories)) {
      if (!VALID_CATEGORIES.has(cat as TaskCategory)) throw new Error("unknown task category '" + cat + "'")
      if (!Array.isArray(raw?.required_commands)) throw new Error("category '" + cat + "' needs required_commands")
      for (const cmdId of raw.required_commands) {
        if (!commands[cmdId]) throw new Error("category '" + cat + "' references unknown command '" + cmdId + "'")
      }
      const maxRem = Number(raw.max_remediation_cycles ?? 2)
      if (!Number.isInteger(maxRem) || maxRem < 0 || maxRem > 10) throw new Error("category '" + cat + "' max_remediation_cycles must be 0..10")
      categories[cat as TaskCategory] = {
        required_commands: [...raw.required_commands],
        require_independent_verifier: Boolean(raw.require_independent_verifier ?? true),
        max_remediation_cycles: maxRem,
      }
    }
  }
  return { version: 1, language: input.language.trim(), commands, categories }
}

export async function readProjectVerificationConfig(workspaceRoot: string): Promise<ProjectVerificationConfig | null> {
  const file = join(resolve(workspaceRoot), ".opencode", "verification.json")
  try {
    const info = await stat(file)
    if (info.size > 512 * 1024) throw new Error("verification policy exceeds 512 KiB")
    return validateProjectVerificationConfig(JSON.parse(await readFile(file, "utf8")))
  } catch (error: any) {
    if (error?.code === "ENOENT") return null
    if (error instanceof SyntaxError) throw new Error("verification policy is malformed JSON")
    throw error
  }
}

export interface ExecutedConfiguredCommand {
  command_id: string
  status: "passed" | "failed" | "blocked_untrusted"
  trust: TofuCheckResult
  result: IsolationResult | null
}

/**
 * Runs a configured project verification command only after TOFU approval
 * succeeds, inside the OS-isolation runner, and serialized on its mutex group.
 * Unsupported or unapproved commands are never passed through: they return
 * `blocked_untrusted`.
 */
export async function runConfiguredVerificationCommand(input: {
  workspaceRoot: string
  config: ProjectVerificationConfig
  commandId: string
  observedDependencies?: string[]
  tofuStorePath?: string
}): Promise<ExecutedConfiguredCommand> {
  const cmd = input.config.commands[input.commandId]
  if (!cmd) {
    throw new Error("unknown configured verification command '" + input.commandId + "'; generic command passthrough is forbidden")
  }
  const trust = await verifyTofuApproval({
    spec: {
      workspaceRoot: input.workspaceRoot,
      command: cmd.command,
      args: cmd.args,
      env: cmd.env,
      declaredDependencies: cmd.dependencies,
    },
    observedDependencies: input.observedDependencies,
    storePath: input.tofuStorePath,
  })
  if (!trust.trusted) {
    return { command_id: cmd.id, status: "blocked_untrusted", trust, result: null }
  }
  const lockFile = join(resolve(input.workspaceRoot), ".opencode", "state", "verify-" + (cmd.mutex_group ?? "default") + ".lock")
  const result = await withWorkerRegistryLock(lockFile, () =>
    runIsolated({
      command: cmd.command,
      args: cmd.args,
      cwd: resolve(input.workspaceRoot),
      env: cmd.env ? { ...process.env, ...cmd.env } : undefined,
      timeoutMs: cmd.timeout_ms ?? 120_000,
    }),
  )
  return {
    command_id: cmd.id,
    status: result.isolated && result.code === 0 ? "passed" : "failed",
    trust,
    result,
  }
}
