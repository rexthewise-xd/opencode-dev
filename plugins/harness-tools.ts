import { Plugin } from "@opencode/plugin"
import { z } from "zod"
import { existsSync } from "node:fs"
import { mkdtemp, readdir, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises"
import { isAbsolute, join, relative, resolve, sep } from "node:path"
import { homedir, tmpdir } from "node:os"
import { AGENT_CAPABILITIES, compileRoleSessionPermissions, createRoleInstance, describeAgentCapability, getAgentCapability } from "../lib/agent-capabilities"
import { parseSliceAuthorization } from "../lib/slice-policy"
import { abandonWorkPackage, assignmentHoldsFiles, beginWorkPackageDispatch, claimWorkerFiles, commitWorkPackageDispatch, coordinatorSessionLineage, dispatchWorkPackage, failWorkPackageDispatch, markWorkPackageDispatchAmbiguous, recordWorkPackageSelfCheck, recordWorkPackageVerification, registerWorkPackage, submitWorkPackageResult, type WorkerSelfCheckRecord } from "../lib/worker-registry-core"
import { parseSliceLifecycle, transitionSliceLifecycle } from "../lib/slice-lifecycle"
import { createHash, randomUUID } from "node:crypto"
import { mkdtemp, readdir, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { readWorkerRegistry, updateWorkerRegistry, withWorkerRegistryLock, writeWorkerRegistry } from "../lib/worker-registry-store"
import { updateScheduler, readScheduler, writeScheduler } from "../lib/scheduler-store"
import { admitAssignment, attachSession, canAdmitRouteCapacity, readyQueue, recordRouteUsage, requestStopAssignment, runningSlots, settleVerification, startAssignment, stopAssignment } from "../lib/scheduler-core"
import { buildModelRegistry, readProvidersRegistry } from "../lib/provider-registry"
import { selectModel, type SelectionResult } from "../lib/model-eligibility"
import { validateWorkPackage } from "../lib/work-package"
import { checkOpenCodeRuntimeContract, createOpenCodeV2Adapter, MINIMUM_OPENCODE_RUNTIME_VERSION, SUPPORTED_OPENCODE_RUNTIME_MAJOR } from "../lib/open-code-runtime"
import { runWorkspaceVerify } from "../scripts/workspace-verify"
import { runIsolated } from "../lib/os-isolation-runner"
import { attachTopLevelWorktreeSession, createAssignmentWorktree, readWorktreeRegistry, safeRemoveWorktree, worktreeStatePath } from "../lib/worktree-manager"

type Loose = Record<string, any>

type HarnessToolDefinition = {
  description: string
  args: Record<string, unknown>
  execute: (args: any, context?: any) => unknown
}

function harnessTool<T extends HarnessToolDefinition>(definition: T): T {
  return definition
}

const HARNESS_TOOL_NAMES = [
  "harness_verify",
  "harness_transition_slice",
  "harness_doctor",
  "harness_context",
  "harness_inspect",
  "harness_validate_assignment",
  "harness_dispatch_assignment",
  "harness_claim",
  "harness_check",
  "harness_submit_result",
  "harness_record_verification",
  "harness_close_assignment",
] as const

interface DeclaredPermissionRule {
  action: string
  resource: string
  effect: "allow" | "deny" | "ask"
}

async function workspaceRoot(context: Loose): Promise<string> {
  const root = typeof context?.worktree === "string" && context.worktree
    ? context.worktree
    : typeof context?.directory === "string" ? context.directory : ""
  if (!root || !isAbsolute(root)) throw new Error("harness tool has no absolute worktree context")
  // Canonicalize the root once so every later realpath comparison is relative
  // to the same identity. A workspace reached through a symlink would otherwise
  // make in-workspace real paths look like escapes.
  return canonicalRoot(resolve(root))
}

async function canonicalRoot(absolute: string): Promise<string> {
  try {
    return await realpath(absolute)
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") throw error
    const parent = resolve(absolute, "..")
    if (parent === absolute) throw new Error("workspace root does not exist: " + absolute)
    return join(await canonicalRoot(parent), relative(parent, absolute))
  }
}

function safeRelativePath(root: string, raw: string): string {
  const requested = String(raw ?? "").trim().replace(/\\/g, "/")
  if (!requested || requested.startsWith("/") || /^[a-zA-Z]:\//.test(requested)
    || requested.includes("*") || requested.includes("?")
    || requested.split("/").some((part) => !part || part === "." || part === "..")) {
    throw new Error("path must be a normalized, exact workspace-relative path")
  }
  const absolute = resolve(root, requested)
  const rel = relative(root, absolute)
  if (!rel || rel === ".." || rel.startsWith(".." + sep) || isAbsolute(rel)) {
    throw new Error("path escapes the workspace")
  }
  return rel.split(sep).join("/")
}

async function activeSlice(root: string) {
  const stateDir = resolve(root, ".opencode", "state")
  const names = await readdir(stateDir)
  const slices = names.filter((name) => /^slice-[A-Za-z0-9_-]+\.md$/.test(name))
  const active = []
  for (const name of slices) {
    const parsed = parseSliceAuthorization(await readFile(resolve(stateDir, name), "utf8"))
    if (parsed) active.push(parsed)
  }
  if (active.length !== 1) {
    throw new Error("expected exactly one valid active slice; found " + active.length)
  }
  return active[0]
}

function boundedOutput(value: unknown, max = 8_000): string {
  const output = typeof value === "string" ? value : JSON.stringify(value, null, 2)
  if (output.length <= max) return output
  return JSON.stringify({
    truncated: true,
    excerpt: output.slice(0, max - 256),
    note: "The result exceeded the output limit. Narrow the requested paths or permission scope and query again.",
  })
}

async function inspectFiles(root: string, paths: string[]) {
  if (!Array.isArray(paths) || paths.length === 0 || paths.length > 40) {
    throw new Error("file_info accepts between 1 and 40 exact workspace-relative paths")
  }
  const results = []
  for (const raw of paths) {
    const relativePath = safeRelativePath(root, raw)
    const absolute = resolve(root, relativePath)
    try {
      const info = await stat(absolute)
      const real = await realpath(absolute)
      const realRelative = relative(root, real)
      if (realRelative === ".." || realRelative.startsWith(".." + sep) || isAbsolute(realRelative)) {
        throw new Error("symlink resolves outside the workspace")
      }
      let lineCount: number | null = null
      if (info.isFile() && info.size <= 5 * 1024 * 1024) {
        const bytes = await readFile(absolute)
        let count = 0
        for (const byte of bytes) if (byte === 10) count++
        lineCount = count
      }
      results.push({
        path: relativePath,
        exists: true,
        kind: info.isDirectory() ? "directory" : info.isFile() ? "file" : "other",
        size_bytes: info.size,
        line_count: lineCount,
        modified_at: info.mtime.toISOString(),
      })
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
        results.push({ path: relativePath, exists: false })
      } else {
        throw new Error("cannot inspect '" + relativePath + "': " + (error instanceof Error ? error.message : String(error)))
      }
    }
  }
  return results
}

async function inspectGit(root: string, operation: "git_status" | "diff_stat"): Promise<string> {
  const args = operation === "git_status" ? ["status", "--short", "--branch"] : ["diff", "--stat"]
  // Git inspection spawns a process, so it runs inside the OS-isolation
  // boundary; the runner fails closed when no boundary is available.
  const result = await runIsolated({
    command: "git",
    args,
    cwd: root,
    timeoutMs: 5_000,
    env: { ...process.env, GIT_OPTIONAL_LOCKS: "0", GIT_PAGER: "cat", PAGER: "cat" },
  })
  if (result.code !== 0) throw new Error("git " + args.join(" ") + " exited " + result.code + ": " + result.stderr)
  return boundedOutput(result.stdout || "(no changes)", 8_000)
}

function unquote(value: string): string {
  return value.trim().replace(/^["']|["']$/g, "")
}

function parseDeclaredPermissions(contents: string): DeclaredPermissionRule[] {
  const frontmatter = contents.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/)?.[1]
  if (!frontmatter) return []
  const rules: DeclaredPermissionRule[] = []
  let current: Partial<DeclaredPermissionRule> | null = null
  for (const line of frontmatter.split(/\r?\n/)) {
    const action = line.match(/^\s+-\s+action:\s*(.*?)\s*$/)
    if (action) {
      if (current?.action && current.resource && current.effect) {
        rules.push(current as DeclaredPermissionRule)
      }
      current = { action: unquote(action[1]) }
      continue
    }
    if (!current) continue
    const resource = line.match(/^\s+resource:\s*(.*?)\s*$/)
    if (resource) {
      current.resource = unquote(resource[1])
      continue
    }
    const effect = line.match(/^\s+effect:\s*(allow|deny|ask)\s*$/)
    if (effect) current.effect = effect[1] as DeclaredPermissionRule["effect"]
  }
  if (current?.action && current.resource && current.effect) {
    rules.push(current as DeclaredPermissionRule)
  }
  return rules
}

function summarizePermissionRules(rules: DeclaredPermissionRule[]) {
  const grouped: Record<string, { allow: string[]; ask: string[]; deny: string[] }> = {}
  for (const rule of rules) {
    const entry = grouped[rule.action] ?? (grouped[rule.action] = { allow: [], ask: [], deny: [] })
    entry[rule.effect].push(rule.resource)
  }
  for (const entry of Object.values(grouped)) {
    entry.allow = [...new Set(entry.allow)]
    entry.ask = [...new Set(entry.ask)]
    entry.deny = [...new Set(entry.deny)]
  }
  return { rule_count: rules.length, actions: grouped }
}

async function inspectDeclaredPermissions(agent: string, configRoot: string) {
  const profilePath = join(configRoot, "agents", agent + ".md")
  let profileRules: DeclaredPermissionRule[]
  try {
    profileRules = parseDeclaredPermissions(await readFile(profilePath, "utf8"))
  } catch (error) {
    return {
      profile: { status: "unavailable", path: profilePath, reason: error instanceof Error ? error.message : String(error) },
      global: { status: "unavailable" },
      note: "Permission declarations could not be read. Do not infer or broaden access; ask Root to inspect the profile.",
    }
  }

  let globalRules: DeclaredPermissionRule[] = []
  let globalStatus = "unavailable"
  try {
    const config = JSON.parse(await readFile(join(configRoot, "opencode.json"), "utf8"))
    globalRules = Array.isArray(config?.permissions)
      ? config.permissions.filter((rule: any) =>
          rule && typeof rule.action === "string" && typeof rule.resource === "string"
          && ["allow", "deny", "ask"].includes(rule.effect),
        )
      : []
    globalStatus = "read"
  } catch {
    globalStatus = "unavailable"
  }

  return {
    profile: {
      status: profileRules.length ? "read" : "no_permission_rules_found",
      path: profilePath,
      ...summarizePermissionRules(profileRules),
    },
    global: {
      status: globalStatus,
      path: join(configRoot, "opencode.json"),
      ...summarizePermissionRules(globalRules),
    },
    note: "These are declared profile and global rule inventories, not a guessed effective permission result. OpenCode runtime decisions are authoritative; report any discrepancy or denied invocation as a blocker.",
  }
}

async function dispatchPermissionSummary(agent: string, configRoot: string) {
  const declared = await inspectDeclaredPermissions(agent, configRoot)
  const select = (source: any, actions: string[], effects: ("allow" | "ask" | "deny")[]) => {
    const selected: Record<string, Record<string, string[]>> = {}
    for (const action of actions) {
      const rules = source?.actions?.[action]
      if (!rules) continue
      selected[action] = {}
      for (const effect of effects) {
        const values = Array.isArray(rules[effect]) ? rules[effect] : []
        if (values.length) selected[action][effect] = values
      }
    }
    return selected
  }
  return {
    profile_status: declared.profile.status,
    profile_path: declared.profile.path,
    profile_rules: select(
      declared.profile,
      ["read", "edit", "write", "delete", "shell", "glob", "grep", "list", "execute", "task", "subagent", "harness_claim", "harness_submit_result"],
      ["allow", "ask", "deny"],
    ),
    global_status: declared.global.status,
    global_attention_rules: select(declared.global, ["read", "edit", "write", "delete", "shell", "external_directory"], ["ask", "deny"]),
    interpretation: "These are literal declared rule patterns for the target profile and restrictive global rules. They are not an inferred effective permission result; the OpenCode runtime decision is authoritative. Pass them to the worker without broadening them.",
  }
}

function assertDispatchableTarget(agent: string, permissions: Awaited<ReturnType<typeof dispatchPermissionSummary>>): void {
  if (permissions.profile_status !== "read" || permissions.global_status !== "read") {
    throw new Error("cannot dispatch '" + agent + "' because its declared profile/global permissions could not be read")
  }
  for (const action of ["harness_claim", "harness_submit_result"]) {
    const allowed = permissions.profile_rules[action]?.allow ?? []
    if (!allowed.includes("*")) {
      throw new Error("target profile '" + agent + "' does not explicitly allow " + action + "; repair its declared tool permissions before dispatch")
    }
  }
}

async function readProfileModelRoute(agent: string, configRoot: string): Promise<{ providerID: string; modelID: string } | null> {
  try {
    const content = await readFile(join(configRoot, "agents", agent + ".md"), "utf8")
    const match = content.match(/^model:\s*([^/\s]+)\/([^\s]+)\s*$/m)
    if (!match) return null
    return { providerID: match[1], modelID: match[2] }
  } catch {
    return null
  }
}

export async function discoverAgentProfiles(configRoot: string): Promise<string[]> {
  const entries = await readdir(join(configRoot, "agents"), { withFileTypes: true })
  return entries
    .filter((entry) => entry.isFile() && /^[A-Za-z0-9_-]+\.md$/.test(entry.name))
    .map((entry) => entry.name.slice(0, -3))
    .sort()
}

/**
 * Fail-closed guard canary (Gate 1 / T-06).
 *
 * The harness must dispatch zero sessions when the required policy plugin,
 * runtime surface or agent permission configuration is missing or malformed.
 * This check runs in plugin setup and derives a stable policy hash from the
 * exact declaration sources so a canary report can prove which policy was live.
 *
 * A missing profile directory is reported as `absent` rather than fatal: a
 * workspace without profile declarations has no dispatchable agents, and the
 * per-dispatch preflight already refuses unknown or unreadable targets. Every
 * other failure is a hard error that prevents tool registration.
 */
export async function runGuardCanary(context: Loose, configRoot: string): Promise<{
  status: "healthy" | "absent"
  runtime_version: string
  policy_hash: string
  profiles: string[]
  reason?: string
}> {
  const contract = checkOpenCodeRuntimeContract(context)
  if (contract.status !== "supported") {
    const reason = contract.missing.length
      ? "missing APIs: " + contract.missing.join(",")
      : "unsupported version; requires " + SUPPORTED_OPENCODE_RUNTIME_MAJOR + ".x >= " + MINIMUM_OPENCODE_RUNTIME_VERSION
    throw new Error("guard canary failed: OpenCode runtime " + contract.version + "; " + reason)
  }

  let profiles: string[]
  try {
    profiles = await discoverAgentProfiles(configRoot)
  } catch (error: any) {
    if (error?.code === "ENOENT") {
      return {
        status: "absent",
        runtime_version: contract.version,
        policy_hash: createHash("sha256").update("no-agent-profiles").digest("hex"),
        profiles: [],
        reason: "agent profile directory is absent; no dispatchable agents exist",
      }
    }
    throw new Error("guard canary failed: cannot read agent profiles: " + (error instanceof Error ? error.message : String(error)))
  }

  const policySources: string[] = []
  // No configured profiles means no dispatchable agents: there is no policy to
  // canary yet, so registration is safe (per-dispatch preflight still refuses
  // unknown targets). Once profiles exist, any unreadable declaration is fatal.
  if (profiles.length === 0) {
    return {
      status: "absent",
      runtime_version: contract.version,
      policy_hash: createHash("sha256").update("no-agent-profiles").digest("hex"),
      profiles: [],
      reason: "agent profile directory has no profiles; no dispatchable agents exist",
    }
  }
  for (const agent of profiles) {
    const declared = await inspectDeclaredPermissions(agent, configRoot)
    if (declared.profile.status !== "read" || declared.global.status !== "read") {
      throw new Error("guard canary failed: agent '" + agent + "' has unreadable declared permissions (profile="
        + declared.profile.status + ", global=" + declared.global.status + ")")
    }
    policySources.push(agent + ":" + JSON.stringify(declared.profile.actions ?? {})
      + ":" + JSON.stringify(declared.global.actions ?? {}))
  }

  return {
    status: "healthy",
    runtime_version: contract.version,
    policy_hash: createHash("sha256").update(policySources.join("\n")).digest("hex"),
    profiles,
  }
}

async function runHarnessDoctor(
  configRoot: string,
  workspace: string,
  runtimeToolNames: string[] | null = null,
  expectedToolNames: string[] = [],
  runtimeToolError: string | null = null,
  credentialPathsOverride?: string[],
) {
  const checks: Array<{ name: string; ok: boolean | null; detail: string }> = []
  const issues: string[] = []
  const pluginFiles = [
    "plugins/harness-tools.ts",
    "plugins/worker-registry.ts",
    "plugins/rust-gate.ts",
    "scripts/workspace-verify.ts",
  ]
  for (const relativePath of pluginFiles) {
    try {
      await stat(join(configRoot, relativePath))
      checks.push({ name: "source:" + relativePath, ok: true, detail: "present" })
    } catch {
      const detail = "missing " + relativePath
      issues.push(detail)
      checks.push({ name: "source:" + relativePath, ok: false, detail })
    }
  }

  const capabilityAgents = Object.keys(AGENT_CAPABILITIES).sort()
  let configuredAgents: string[] = []
  try {
    configuredAgents = await discoverAgentProfiles(configRoot)
    const configuredSet = new Set(configuredAgents)
    const capabilitySet = new Set(capabilityAgents)
    const missingProfiles = capabilityAgents.filter((agent) => !configuredSet.has(agent))
    const unregisteredProfiles = configuredAgents.filter((agent) => !capabilitySet.has(agent))
    const ok = missingProfiles.length === 0 && unregisteredProfiles.length === 0
    const detail = "configured=" + configuredAgents.length
      + "; catalogued=" + (configuredAgents.length - unregisteredProfiles.length)
      + "; missing profiles=" + (missingProfiles.join(", ") || "none")
      + "; missing capability declarations=" + (unregisteredProfiles.join(", ") || "none")
    checks.push({ name: "agent-discovery", ok, detail })
    if (!ok) issues.push("agent profile/catalog mismatch: " + detail)
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    checks.push({ name: "agent-discovery", ok: false, detail })
    issues.push("agent profile discovery failed: " + detail)
  }

  for (const agent of configuredAgents) {
    const capability = getAgentCapability(agent)
    if (!capability) {
      const detail = "configured profile has no central capability declaration; it remains read-only until registered"
      checks.push({ name: "agent:" + agent, ok: false, detail })
      issues.push(agent + ": " + detail)
      continue
    }
    const declared = await inspectDeclaredPermissions(agent, configRoot)
    const required = ["harness_context", "harness_inspect"]
    if (capability.mayDelegate) required.push("harness_validate_assignment", "harness_dispatch_assignment", "harness_close_assignment", "harness_transition_slice", "harness_doctor")
    if (capability.sliceScopes.length) required.push("harness_claim", "harness_check", "harness_submit_result")
    if (capability.canVerify) required.push("harness_record_verification")
    if (agent === "verifier") required.push("harness_verify")
    const missing = required.filter((action) => !(declared.profile.actions?.[action]?.allow ?? []).includes("*"))
    const ok = declared.profile.status === "read" && declared.global.status === "read" && missing.length === 0
    const detail = ok ? "profile/global rules readable; required tools explicitly allowed"
      : "profile=" + declared.profile.status + ", global=" + declared.global.status + ", missing allows=" + missing.join(", ")
    checks.push({ name: "agent:" + agent, ok, detail })
    if (!ok) issues.push(agent + ": " + detail)
  }

  let runtimeToolStatus: "verified" | "missing" | "unavailable" = "unavailable"
  let missingRuntimeTools: string[] = []
  if (runtimeToolNames === null) {
    const detail = runtimeToolError
      ? "runtime tool inventory unavailable: " + runtimeToolError
      : "runtime tool inventory is not exposed by this plugin host"
    checks.push({ name: "runtime-tools", ok: null, detail })
  } else {
    const available = new Set(runtimeToolNames)
    missingRuntimeTools = expectedToolNames.filter((name) => !available.has(name))
    runtimeToolStatus = missingRuntimeTools.length ? "missing" : "verified"
    const detail = "available=" + runtimeToolNames.length
      + "; expected harness tools=" + expectedToolNames.length
      + "; missing=" + (missingRuntimeTools.join(", ") || "none")
    checks.push({ name: "runtime-tools", ok: missingRuntimeTools.length === 0, detail })
    if (missingRuntimeTools.length) issues.push("runtime tool registration missing: " + missingRuntimeTools.join(", "))
  }

  let registryVersion: number | null = null
  let workerCount = 0
  let assignmentCount = 0
  try {
    const registry = await readWorkerRegistry(resolve(workspace, ".opencode", "state", "worker-registry.json"))
    registryVersion = registry.version
    workerCount = registry.workers.length
    assignmentCount = registry.assignments.length
    if (registry.version !== 3) issues.push("worker registry version is not 3")
    if (registry.conflicts.length) issues.push("worker registry has " + registry.conflicts.length + " overlapping worker claims")
    for (const worker of registry.workers.filter((entry) => entry.status === "active" && entry.assignment_id)) {
      const assignment = registry.assignments.find((entry) => entry.assignment_id === worker.assignment_id)
      const isClaimed = assignment?.status === "claimed"
        && assignment.claimed_session_id === worker.session_id
        && assignment.writable_paths.length === worker.owned_files.length
        && assignment.writable_paths.every((file) => worker.owned_files.includes(file))
      const isAwaitingClaim = assignment?.status === "dispatched"
        && assignment.dispatch_session_id === worker.session_id
        && worker.owned_files.length === 0
      if (!isClaimed && !isAwaitingClaim) {
        issues.push("active worker " + worker.session_id + " does not match its dispatched or claimed work package")
      }
    }
    for (const assignment of registry.assignments) {
      if (assignment.status === "dispatched" && !assignment.dispatch_session_id) {
        issues.push("dispatched assignment " + assignment.assignment_id + " has no child session ID")
      }
      if (assignment.status === "ready_for_verification" && !assignment.worker_result) {
        issues.push("assignment " + assignment.assignment_id + " reached verification without a worker result")
      }
    }
    checks.push({
      name: "worker-registry",
      ok: registry.version === 3 && registry.conflicts.length === 0,
      detail: "v" + registry.version + "; workers=" + workerCount + "; assignments=" + assignmentCount + "; conflicts=" + registry.conflicts.length,
    })
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    issues.push("worker registry unreadable: " + detail)
    checks.push({ name: "worker-registry", ok: false, detail })
  }

  let activeSlices: string[] = []
  try {
    const stateDir = resolve(workspace, ".opencode", "state")
    const entries = await readdir(stateDir)
    const sliceFiles = entries.filter((name) => /^slice-[A-Za-z0-9_-]+\.md$/.test(name))
    for (const name of sliceFiles) {
      const parsed = parseSliceLifecycle(await readFile(resolve(stateDir, name), "utf8"))
      if (parsed.active) activeSlices.push(parsed.sliceId)
    }
    const ok = activeSlices.length <= 1
    checks.push({
      name: "slice-lifecycle",
      ok,
      detail: activeSlices.length ? "active=" + activeSlices.join(", ") : "no active slice",
    })
    if (!ok) issues.push("multiple active slices: " + activeSlices.join(", "))
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    issues.push("slice state unreadable: " + detail)
    checks.push({ name: "slice-lifecycle", ok: false, detail })
  }

  // Phase 14: verify credential-file permissions without ever reading or printing contents.
  const credentialCandidates = credentialPathsOverride ?? [
    join(configRoot, "service.json"),
    join(configRoot, "server.env"),
    join(homedir(), ".config", "opencode", "service.json"),
  ]
  for (const credPath of credentialCandidates) {
    try {
      const info = await stat(credPath)
      const mode = info.mode & 0o777
      const safe = (mode & 0o077) === 0
      const octal = "0" + mode.toString(8)
      checks.push({
        name: "credential-mode:" + (credPath.split("/").pop() ?? "file"),
        ok: safe,
        detail: safe ? "user-only (" + octal + ")" : "unsafe mode " + octal + "; expected user-only (0600)",
      })
      if (!safe) {
        issues.push("credential file " + (credPath.split("/").pop() ?? credPath) + " has unsafe permissions (" + octal + "); expected user-only (0600)")
      }
    } catch (error: any) {
      if (error?.code !== "ENOENT") {
        checks.push({
          name: "credential-mode:" + (credPath.split("/").pop() ?? "file"),
          ok: false,
          detail: error instanceof Error ? error.message : String(error),
        })
      }
    }
  }

  return {
    status: issues.length ? "issues_found" : "ready",
    checks,
    issues,
    summary: {
      agents_checked: configuredAgents.length,
      agents_registered: configuredAgents.filter((agent) => Boolean(getAgentCapability(agent))).length,
      unregistered_agents: configuredAgents.filter((agent) => !getAgentCapability(agent)),
      plugins_checked: pluginFiles.length,
      registry_version: registryVersion,
      workers: workerCount,
      assignments: assignmentCount,
      active_slices: activeSlices,
      runtime_tool_inventory: runtimeToolStatus,
      missing_runtime_tools: missingRuntimeTools,
    },
    runtime_activation: runtimeToolStatus === "verified"
      ? "verified: this OpenCode v2 process exposes every harness tool; per-agent effective authorization and end-to-end worker dispatch remain separate checks"
      : runtimeToolStatus === "missing"
        ? "issues_found: one or more harness tools are not present in the runtime tool registry"
        : "not_verified: this plugin host does not expose a runtime tool listing",
  }
}

function ensureWithinWorkspace(root: string, target: string, label: string): void {
  const rel = relative(root, target)
  if (!rel || rel === "." || rel === ".." || rel.startsWith(".." + sep) || isAbsolute(rel)) {
    throw new Error(label + " resolves outside or to the workspace root")
  }
}

async function validateInputPaths(root: string, paths: string[]): Promise<void> {
  for (const relativePath of paths) {
    const absolute = resolve(root, relativePath)
    let real: string
    try {
      real = await realpath(absolute)
    } catch (error) {
      throw new Error("input path '" + relativePath + "' does not exist: " + (error instanceof Error ? error.message : String(error)))
    }
    ensureWithinWorkspace(root, real, "input path '" + relativePath + "'")
    await stat(real)
  }
}

async function validateWritableTargets(root: string, paths: string[]): Promise<void> {
  for (const relativePath of paths) {
    const absolute = resolve(root, relativePath)
    try {
      const real = await realpath(absolute)
      ensureWithinWorkspace(root, real, "writable path '" + relativePath + "'")
      const info = await stat(real)
      if (info.isDirectory()) throw new Error("writable path '" + relativePath + "' resolves to a directory")
      continue
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") throw error
    }

    let ancestor = resolve(absolute, "..")
    while (true) {
      try {
        const realAncestor = await realpath(ancestor)
        const relativeAncestor = relative(root, realAncestor)
        if (relativeAncestor === ".." || relativeAncestor.startsWith(".." + sep) || isAbsolute(relativeAncestor)) {
          throw new Error("writable path '" + relativePath + "' has an ancestor that escapes the workspace")
        }
        break
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") throw error
        const parent = resolve(ancestor, "..")
        if (parent === ancestor) throw new Error("cannot find an existing parent for writable path '" + relativePath + "'")
        ancestor = parent
      }
    }
  }
}

function cleanSelfCheckEnv(targetDir: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env }
  delete env.ARGV0
  delete env.LD_LIBRARY_PATH
  env.CARGO_HOME = env.CARGO_HOME || "/home/rex/.local/share/cargo"
  env.RUSTUP_HOME = env.RUSTUP_HOME || "/home/rex/.local/share/rustup"
  env.CARGO_TARGET_DIR = targetDir
  env.CARGO_TERM_COLOR = "never"
  return env
}

const SELF_CHECK_PACKAGE_RE = /^[A-Za-z0-9][A-Za-z0-9_-]*$/
const SELF_CHECK_TIMEOUT_MS = 120_000
const SELF_CHECK_EXCERPT_CHARS = 2_000

async function listCargoWorkspacePackages(root: string): Promise<Set<string>> {
  const packages = new Set<string>()
  const readTomlPackageName = async (file: string): Promise<string | null> => {
    try {
      const content = await readFile(file, "utf8")
      let inPackage = false
      for (const line of content.split(/\r?\n/)) {
        const trimmed = line.trim()
        if (trimmed.startsWith("[")) {
          inPackage = trimmed === "[package]"
          continue
        }
        if (inPackage) {
          const m = trimmed.match(/^name\s*=\s*"([^"]+)"/)
          if (m?.[1]) return m[1]
        }
      }
    } catch {
      /* ignore missing/unreadable Cargo.toml */
    }
    return null
  }
  const rootManifest = join(root, "Cargo.toml")
  const rootName = await readTomlPackageName(rootManifest)
  if (rootName) packages.add(rootName)
  // Discover workspace member crates from [workspace] members in root Cargo.toml.
  try {
    const content = await readFile(rootManifest, "utf8")
    const membersMatch = content.match(/members\s*=\s*\[([\s\S]*?)\]/)
    if (membersMatch?.[1]) {
      const entries = [...membersMatch[1].matchAll(/"([^"]+)"/g)].map((m) => m[1])
      for (const entry of entries) {
        if (entry.includes("*")) {
          const parent = entry.replace(/\/?\*+.*$/, "")
          const baseDir = resolve(root, parent || ".")
          const relBase = relative(root, baseDir)
          if (relBase.startsWith("..") || isAbsolute(relBase)) continue
          try {
            for (const ent of await readdir(baseDir, { withFileTypes: true })) {
              if (!ent.isDirectory()) continue
              const memberName = await readTomlPackageName(join(baseDir, ent.name, "Cargo.toml"))
              if (memberName) packages.add(memberName)
            }
          } catch {
            /* ignore missing dir */
          }
        } else {
          const memberDir = resolve(root, entry)
          const relMember = relative(root, memberDir)
          if (relMember.startsWith("..") || isAbsolute(relMember)) continue
          const memberName = await readTomlPackageName(join(memberDir, "Cargo.toml"))
          if (memberName) packages.add(memberName)
        }
      }
    }
  } catch {
    /* not a workspace or unreadable */
  }
  return packages
}

function buildSelfCheckCommand(mode: "compile" | "fmt", packageName?: string): { command: string; args: string[]; label: string } {
  if (mode === "fmt") {
    return { command: "cargo", args: ["fmt", "--all", "--", "--check"], label: "cargo fmt --all -- --check" }
  }
  const args = ["check", "--locked", "--offline"]
  if (packageName) args.push("--package", packageName)
  return { command: "cargo", args, label: ["cargo", ...args].join(" ") }
}

function formatSelfCheckExcerpt(stdout: string, stderr: string): string {
  const combined = [stderr.trim(), stdout.trim()].filter(Boolean).join("\n")
  if (!combined) return ""
  return combined.length <= SELF_CHECK_EXCERPT_CHARS
    ? combined
    : combined.slice(0, SELF_CHECK_EXCERPT_CHARS - 20) + "\n… (truncated)"
}

export function createHarnessToolHooks(input: any, optionsOverride: any = {}) {
  const options = { ...(input?.options ?? {}), ...(optionsOverride ?? {}) }
  const client = input?.client
  const configRoot = typeof options.configDirectory === "string" && options.configDirectory
    ? options.configDirectory
    : process.env.OPENCODE_CONFIG_DIR || join(homedir(), ".config", "opencode-dev")

  return {
    tool: {
      harness_verify: harnessTool({
        description: "Run the standard offline workspace verification pipeline sequentially, with a worktree-wide lock. Verifier only. Optionally scope Cargo gates to one package. Writes the authoritative .opencode/state/last-verify.txt report.",
        args: {
          package_name: z.string().optional(),
        },
        async execute(args, context) {
          const agent = String(context.agent ?? "unknown").toLowerCase()
          if (agent !== "verifier") throw new Error("harness_verify is reserved for the Verifier role")
          const packageName = String(args.package_name ?? "").trim()
          if (packageName && !/^[A-Za-z0-9_-]+$/.test(packageName)) {
            throw new Error("package_name must contain only letters, digits, underscores or hyphens")
          }
          const verifyArgs = ["--offline", "--fail-fast", ...(packageName ? ["--package", packageName] : [])].join(" ")
          const result = await runWorkspaceVerify(await workspaceRoot(context), verifyArgs)
          return boundedOutput({
            status: result.passed ? "passed" : "failed",
            package_scope: packageName || "workspace",
            offline: true,
            serialized: true,
            report: result.report,
            evidence_file: resolve(await workspaceRoot(context), ".opencode", "state", "last-verify.txt"),
          }, 14_000)
        },
      }),

      harness_transition_slice: harnessTool({
        description: "Perform a guarded slice lifecycle transition. Root/Orchestrator only. Deactivation is refused while the slice has active workers or outstanding work-package reservations; activation is refused if another slice is active or any assignment still holds files.",
        args: {
          slice_id: z.string().regex(/^slice-[A-Za-z0-9_-]+$/),
          status: z.enum(["active", "paused", "blocked", "completed", "abandoned"]),
          reason: z.string().min(1).max(1_000),
        },
        async execute(args, context) {
          const actor = String(context.agent ?? "unknown").toLowerCase()
          if (!getAgentCapability(actor)?.mayDelegate) {
            throw new Error("only Root or Orchestrator may transition slice lifecycle")
          }
          const root = await workspaceRoot(context)
          const stateDir = resolve(root, ".opencode", "state")
          const sliceFile = resolve(stateDir, args.slice_id + ".md")
          const registryFile = resolve(stateDir, "worker-registry.json")

          return withWorkerRegistryLock(registryFile + ".lock", async () => {
            const registry = await readWorkerRegistry(registryFile)
            const content = await readFile(sliceFile, "utf8")
            const current = parseSliceLifecycle(content)
            if (current.sliceId !== args.slice_id) {
              throw new Error("slice file identity mismatch: expected " + args.slice_id + ", found " + current.sliceId)
            }

            if (args.status === "active") {
              const entries = await readdir(stateDir)
              for (const entry of entries.filter((name) => /^slice-[A-Za-z0-9_-]+\.md$/.test(name) && name !== args.slice_id + ".md")) {
                const other = parseSliceLifecycle(await readFile(resolve(stateDir, entry), "utf8"))
                if (other.active) throw new Error("cannot activate " + args.slice_id + "; " + other.sliceId + " is already active")
              }
              const activeWorkers = registry.workers.filter((worker) => worker.status === "active")
              if (activeWorkers.length) {
                throw new Error("cannot activate a slice while worker sessions may still be running: " + activeWorkers.map((worker) => worker.agent + ":" + worker.session_id).join(", "))
              }
              const reserved = registry.assignments.filter(assignmentHoldsFiles)
              if (reserved.length) {
                throw new Error("cannot activate a slice while work-package reservations remain: " + reserved.map((assignment) => assignment.assignment_id + ":" + assignment.status).join(", "))
              }
            } else {
              const activeWorkers = registry.workers.filter((worker) => worker.status === "active" && worker.slice_id === args.slice_id)
              if (activeWorkers.length) {
                throw new Error("cannot deactivate " + args.slice_id + " while worker sessions are active: " + activeWorkers.map((worker) => worker.agent + ":" + worker.session_id).join(", "))
              }
              const reserved = registry.assignments.filter((assignment) => assignment.slice_id === args.slice_id && assignmentHoldsFiles(assignment))
              if (reserved.length) {
                throw new Error("cannot deactivate " + args.slice_id + " while work packages hold file reservations: " + reserved.map((assignment) => assignment.assignment_id + ":" + assignment.status).join(", ") + ". Verify or explicitly abandon them first.")
              }
            }

            const updated = transitionSliceLifecycle(content, args.status, args.reason)
            const info = await stat(sliceFile)
            const temporary = sliceFile + ".tmp-" + process.pid + "-" + randomUUID()
            await writeFile(temporary, updated, { encoding: "utf8", mode: info.mode & 0o777 })
            await rename(temporary, sliceFile)
            return boundedOutput({
              slice_id: args.slice_id,
              previous_status: current.status,
              status: args.status,
              active: args.status === "active",
              reason: args.reason,
              updated_file: sliceFile,
              note: "Slice lifecycle updated atomically. Worker authorization now follows the active/status frontmatter; no worker or assignment was started.",
            })
          })
        },
      }),

      harness_doctor: harnessTool({
        description: "Run read-only orchestration health checks: discovered agent profile/capability consistency, declared profile/global tool permissions, runtime harness-tool registration when the host exposes it, registry v3 integrity and slice lifecycle consistency. Root/Orchestrator only. Runtime registration is not an effective permission decision.",
        args: {},
        async execute(_args, context) {
          const actor = String(context.agent ?? "unknown").toLowerCase()
          if (!getAgentCapability(actor)?.mayDelegate) {
            throw new Error("only Root or Orchestrator may run the orchestration doctor")
          }
          let runtimeToolNames: string[] | null = null
          let runtimeToolError: string | null = null
          if (typeof options.runtimeToolList === "function") {
            try {
              const names = await options.runtimeToolList()
              runtimeToolNames = Array.isArray(names)
                ? names.filter((name: unknown): name is string => typeof name === "string")
                : []
            } catch (error) {
              runtimeToolError = error instanceof Error ? error.message : String(error)
            }
          }
          return boundedOutput(await runHarnessDoctor(
            configRoot,
            await workspaceRoot(context),
            runtimeToolNames,
            [...HARNESS_TOOL_NAMES],
            runtimeToolError,
          ), 14_000)
        },
      }),

      harness_context: harnessTool({
        description: "Return the deterministic capability catalog and declared profile/global permissions for yourself or, when called by Root/Orchestrator, a target agent. Use this instead of guessing tools, commands or responsibilities.",
        args: {
          target_agent: z.string().optional(),
          include_catalog: z.boolean().optional(),
        },
        async execute(args, context) {
          const root = await workspaceRoot(context)
          const callerAgent = String(context.agent ?? "unknown").toLowerCase()
          const agent = String(args.target_agent ?? callerAgent).toLowerCase()
          if (agent !== callerAgent && !getAgentCapability(callerAgent)?.mayDelegate) {
            throw new Error("only Root or Orchestrator may inspect another agent profile")
          }
          let sliceSummary: Record<string, unknown> | null = null
          try {
            const slice = await activeSlice(root)
            sliceSummary = {
              id: slice.sliceId,
              resource_scopes: getAgentCapability(agent)?.sliceScopes ?? [],
              resource_counts: Object.fromEntries(
                Object.entries(slice.filesByScope).map(([scope, files]) => [scope, files.length]),
              ),
              exact_task_paths: "Must be supplied by Orchestrator in the work-package instructions; do not claim every path in a role scope.",
            }
          } catch (error) {
            sliceSummary = { authorization: "unavailable", reason: error instanceof Error ? error.message : String(error) }
          }
          let scheduleSummary: Record<string, unknown> | null = null
          try {
            const schedulerState = await readScheduler(resolve(root, ".opencode", "state", "scheduler.json"), true)
            const running = runningSlots(schedulerState)
            scheduleSummary = {
              capacity: schedulerState.capacity,
              running_slots: running.total,
              running_by_role: running.byRole,
              ready: readyQueue(schedulerState).map((task) => task.task_id),
              blocked: schedulerState.tasks.filter((task) => task.status === "blocked").map((task) => task.task_id),
              recent_decisions: schedulerState.decisions.slice(-5),
            }
          } catch (error) {
            scheduleSummary = { authorization: "unavailable", reason: error instanceof Error ? error.message : String(error) }
          }
          return boundedOutput({
            agent: describeAgentCapability(agent),
            available_agents: Object.keys(AGENT_CAPABILITIES),
            agent_catalog: args.include_catalog
              ? Object.fromEntries(
                  Object.keys(AGENT_CAPABILITIES).map((name) => [name, describeAgentCapability(name)]),
                )
              : undefined,
            declared_permissions: await inspectDeclaredPermissions(agent, configRoot),
            active_slice: sliceSummary,
            schedule: scheduleSummary,
            rules: [
              "Do not infer permissions from another agent's profile.",
              "Use harness_inspect for supported metadata/repository inspections instead of shell workarounds.",
              "A writer must call harness_claim for its exact assigned files before its first mutation.",
              "Before ending successfully, a writer must persist a structured result with harness_submit_result; verification is not released until the assigned Verifier/Reviewer records PASS.",
              "A denial or missing capability is a blocker; report it instead of bypassing the policy.",
            ],
          }, 16_000)
        },
      }),

      harness_inspect: harnessTool({
        description: "Perform bounded deterministic inspection without shell: exact file metadata/line counts, Git status, or diff stat. Operations are restricted by the current agent capability contract.",
        args: {
          operation: z.enum(["file_info", "git_status", "diff_stat"]),
          paths: z.array(z.string()).max(40).optional(),
        },
        async execute(args, context) {
          const root = await workspaceRoot(context)
          const agent = String(context.agent ?? "unknown").toLowerCase()
          const capability = getAgentCapability(agent)
          if (!capability?.inspectionOperations.includes(args.operation)) {
            throw new Error("agent '" + agent + "' is not authorized for inspection operation '" + args.operation + "'")
          }
          if (args.operation === "file_info") {
            return boundedOutput({ operation: args.operation, results: await inspectFiles(root, args.paths ?? []) })
          }
          return boundedOutput({ operation: args.operation, result: await inspectGit(root, args.operation) })
        },
      }),

      harness_validate_assignment: harnessTool({
        description: "Preflight a proposed worker work package before dispatch. Validates the target agent, exact active-slice writable scope, central path policy, input existence, active reservations, deliverables and a separate verifier. Root/Orchestrator only; atomically registers the exact package and reserves its paths against competing assignments, but does not assign worker ownership or spawn a worker.",
        args: {
          assignment_id: z.string().min(1).max(120),
          target_agent: z.string().min(1).max(80),
          objective: z.string().min(1).max(2_000),
          slice_id: z.string().min(1).max(120),
          input_paths: z.array(z.string()).max(40).optional(),
          writable_paths: z.array(z.string()).max(50).optional(),
          expected_outputs: z.array(z.string()).min(1).max(12),
          acceptance_criteria: z.array(z.string()).min(1).max(16),
          verification_agent: z.string().min(1).max(80),
          depends_on: z.array(z.string().min(1).max(120)).max(32).optional(),
          max_attempts: z.number().int().min(1).max(10).optional(),
        },
        async execute(args, context) {
          const callerAgent = String(context.agent ?? "unknown").toLowerCase()
          if (!getAgentCapability(callerAgent)?.mayDelegate) {
            throw new Error("only Root or Orchestrator may preflight worker assignments")
          }
          const root = await workspaceRoot(context)
          const registryFile = resolve(root, ".opencode", "state", "worker-registry.json")
          const { workPackage, registered, targetEnvironment } = await withWorkerRegistryLock(registryFile + ".lock", async () => {
            const slice = await activeSlice(root)
            const registry = await readWorkerRegistry(registryFile)
            const candidate = validateWorkPackage({
              assignment_id: args.assignment_id,
              target_agent: args.target_agent,
              objective: args.objective,
              slice_id: args.slice_id,
              input_paths: args.input_paths ?? [],
              writable_paths: args.writable_paths ?? [],
              expected_outputs: args.expected_outputs,
              acceptance_criteria: args.acceptance_criteria,
              verification_agent: args.verification_agent,
              depends_on: args.depends_on ?? [],
              max_attempts: args.max_attempts,
            }, {
              activeSliceId: slice.sliceId,
              filesByScope: slice.filesByScope,
              registry,
            })
            await validateInputPaths(root, candidate.input_paths)
            await validateWritableTargets(root, candidate.writable_paths)
            const targetCapability = describeAgentCapability(candidate.target_agent)
            const targetPermissions = await dispatchPermissionSummary(candidate.target_agent, configRoot)
            assertDispatchableTarget(candidate.target_agent, targetPermissions)
            const updated = registerWorkPackage(registry, {
              assignment_id: candidate.assignment_id,
              target_agent: candidate.target_agent,
              objective: candidate.objective,
              slice_id: candidate.slice_id,
              input_paths: candidate.input_paths,
              writable_paths: candidate.writable_paths,
              expected_outputs: candidate.expected_outputs,
              acceptance_criteria: candidate.acceptance_criteria,
              verification_agent: candidate.verification_agent,
              depends_on: candidate.depends_on,
              max_attempts: candidate.max_attempts,
            })
            await writeWorkerRegistry(registryFile, updated)
            return {
              workPackage: candidate,
              registered: updated,
              targetEnvironment: { capability: targetCapability, permissions: targetPermissions },
            }
          })
          return boundedOutput({
            ...workPackage,
            registration_status: registered.assignments.find((entry) => entry.assignment_id === workPackage.assignment_id)?.status ?? "unknown",
            caller_agent: callerAgent,
            target_environment: targetEnvironment,
            note: "Preflight passed and the exact package was registered atomically. Files are not yet worker-owned; the target worker must call harness_claim with this assignment ID and the exact complete writable_paths before its first mutation.",
          }, 12_000)
        },
      }),

      harness_check: harnessTool({
        description: "Run an isolated, deterministic worker self-check ('compile' or 'fmt') on the active claimed assignment's worktree. Coder/Builder only. Source is mounted read-only with a disposable CARGO_TARGET_DIR; network and host credentials are denied. Results are persisted separately in worker_self_checks and NEVER constitute acceptance verification or write last-verify.txt.",
        args: {
          assignment_id: z.string().min(1).max(120),
          mode: z.enum(["compile", "fmt"]),
          package_name: z.string().optional(),
        },
        async execute(args, context) {
          const agent = String(context.agent ?? "unknown").toLowerCase()
          const capability = getAgentCapability(agent)
          if (!capability?.sliceScopes.length) {
            throw new Error("harness_check is reserved for active claimed coder and builder workers")
          }
          const sessionID = String(context.sessionID ?? "").trim()
          if (!sessionID) throw new Error("harness_check requires an authenticated worker session ID")
          const mode = args.mode as "compile" | "fmt"
          if (mode !== "compile" && mode !== "fmt") {
            throw new Error("unsupported self-check mode: " + String(args.mode))
          }
          const rawPkg = args.package_name === undefined ? "" : String(args.package_name).trim()
          if (rawPkg && !SELF_CHECK_PACKAGE_RE.test(rawPkg)) {
            throw new Error("package_name must contain only letters, digits, underscores or hyphens")
          }
          if (mode === "fmt" && rawPkg) {
            throw new Error("fmt mode checks the whole workspace (--all) and does not accept package_name")
          }

          const root = await workspaceRoot(context)
          const registryFile = resolve(root, ".opencode", "state", "worker-registry.json")

          // Verify authorization, active claimed state, role, session, lease epoch, and worktree binding.
          const currentRegistry = await readWorkerRegistry(registryFile)
          const assignment = currentRegistry.assignments.find((entry) => entry.assignment_id === args.assignment_id)
          if (!assignment) throw new Error("self-check references unknown assignment '" + args.assignment_id + "'")
          if (assignment.status !== "claimed") {
            throw new Error("assignment '" + args.assignment_id + "' is not active/claimed for self-check (status=" + assignment.status + ")")
          }
          if (assignment.target_agent !== agent || assignment.claimed_session_id !== sessionID) {
            throw new Error("STALE_WORKER_ATTEMPT: caller session '" + sessionID + "' (" + agent + ") does not match claimed assignment '" + args.assignment_id + "'")
          }
          const leaseEpoch = assignment.dispatch_lease_epoch
          if (!Number.isInteger(leaseEpoch) || (leaseEpoch ?? 0) < 1) {
            throw new Error("STALE_LEASE_EPOCH: assignment '" + args.assignment_id + "' has no valid active lease epoch")
          }
          const worker = currentRegistry.workers.find((entry) => entry.session_id === sessionID)
          if (worker && ["stale", "failed", "interrupted", "deleted"].includes(worker.status)) {
            throw new Error("STALE_WORKER_ATTEMPT: worker session '" + sessionID + "' is " + worker.status)
          }

          // When the assignment owns a dedicated worktree, caller context must match that exact worktree.
          if (existsSync(worktreeStatePath(root))) {
            try {
              const wtRegistry = await readWorktreeRegistry(root)
              const wtRecord = wtRegistry.worktrees.find((w) => w.assignment_id === args.assignment_id)
              if (wtRecord) {
                const expectedWt = await canonicalRoot(resolve(wtRecord.worktree_path))
                if (expectedWt !== root) {
                  throw new Error("WORKTREE_MISMATCH: assignment '" + args.assignment_id + "' is bound to worktree '" + expectedWt + "', not '" + root + "'")
                }
              }
            } catch (error) {
              if (error instanceof Error && error.message.startsWith("WORKTREE_MISMATCH:")) throw error
            }
          }

          // Validate requested package against the actual Cargo workspace before spawning.
          if (mode === "compile" && rawPkg) {
            const knownPackages = await listCargoWorkspacePackages(root)
            if (!knownPackages.has(rawPkg)) {
              throw new Error("unknown or out-of-scope package '" + rawPkg + "' for assignment workspace")
            }
          }

          const spec = buildSelfCheckCommand(mode, rawPkg || undefined)
          const checkID = "chk-" + randomUUID().slice(0, 12)
          const startedAt = new Date().toISOString()
          const startedMs = Date.now()
          const selfCheckRunner = typeof options.selfCheckRunner === "function" ? options.selfCheckRunner : runIsolated

          // Serialize concurrent self-checks per worktree and run with source tree mounted READ-ONLY
          // and a disposable CARGO_TARGET_DIR outside the workspace so authoritative source stays untouched.
          const lockFile = resolve(root, ".opencode", "state", "harness-check.lock")
          const execResult = await withWorkerRegistryLock(lockFile, async () => {
            const targetDir = await mkdtemp(join(tmpdir(), "oc-selfcheck-target-"))
            try {
              return await selfCheckRunner({
                command: spec.command,
                args: spec.args,
                cwd: root,
                readOnlyWorkspace: true,
                writablePaths: [targetDir],
                allowNetwork: false,
                timeoutMs: SELF_CHECK_TIMEOUT_MS,
                env: cleanSelfCheckEnv(targetDir),
                signal: context?.signal,
              })
            } finally {
              await rm(targetDir, { recursive: true, force: true })
            }
          })

          const completedAt = new Date().toISOString()
          const durationMs = Date.now() - startedMs
          const stderr = String(execResult?.stderr ?? "")
          const stdout = String(execResult?.stdout ?? "")
          const exitCode = Number.isInteger(execResult?.code) ? execResult.code : -1
          const timedOut = stderr.includes("[timed out after")
          const sandboxError = stderr.includes("os-isolation-runner:")
          const outcome: WorkerSelfCheckRecord["outcome"] = exitCode === 0
            ? "passed"
            : timedOut
              ? "timeout"
              : sandboxError
                ? "error"
                : "failed"

          const record: WorkerSelfCheckRecord = {
            check_id: checkID,
            assignment_id: args.assignment_id,
            session_id: sessionID,
            agent,
            lease_epoch: leaseEpoch as number,
            mode,
            package_scope: mode === "fmt" ? "workspace" : (rawPkg || "workspace"),
            command: spec.label,
            started_at: startedAt,
            completed_at: completedAt,
            duration_ms: durationMs,
            exit_code: exitCode,
            outcome,
            diagnostic_excerpt: formatSelfCheckExcerpt(stdout, stderr),
          }

          await updateWorkerRegistry(registryFile, (current) => recordWorkPackageSelfCheck(current, record, completedAt))

          return boundedOutput({
            kind: "worker_self_check",
            authoritative_verification: false,
            check_id: record.check_id,
            assignment_id: record.assignment_id,
            session_id: record.session_id,
            lease_epoch: record.lease_epoch,
            mode: record.mode,
            package_scope: record.package_scope,
            command: record.command,
            outcome: record.outcome,
            exit_code: record.exit_code,
            duration_ms: record.duration_ms,
            isolated: Boolean(execResult?.isolated),
            diagnostic_excerpt: record.diagnostic_excerpt,
            note: "Worker self-check only. Does NOT mark the assignment completed, does NOT write last-verify.txt, and does NOT substitute for independent verification by the assigned verifier/reviewer.",
          }, 8_000)
        },
      }),

      harness_submit_result: harnessTool({
        description: "Persist a bounded structured result for the currently claimed work package. The worker must submit this before ending successfully; changed paths must be inside its exact registered writable file set.",
        args: {
          assignment_id: z.string().min(1).max(120),
          summary: z.string().min(1).max(2_000),
          changed_paths: z.array(z.string()).max(50),
          decisions: z.array(z.string()).max(10).optional(),
          blockers: z.array(z.string()).max(10).optional(),
          checks_run: z.array(z.string()).max(10).optional(),
        },
        async execute(args, context) {
          const agent = String(context.agent ?? "unknown").toLowerCase()
          if (!getAgentCapability(agent)?.sliceScopes.length) {
            throw new Error("only a registered slice writer may submit a worker result")
          }
          const root = await workspaceRoot(context)
          const registryFile = resolve(root, ".opencode", "state", "worker-registry.json")
          const registry = await updateWorkerRegistry(registryFile, (current) => submitWorkPackageResult(current, {
            assignmentID: args.assignment_id,
            agent,
            sessionID: context.sessionID,
            summary: args.summary,
            changedPaths: args.changed_paths ?? [],
            decisions: args.decisions ?? [],
            blockers: args.blockers ?? [],
            checksRun: args.checks_run ?? [],
          }))
          const assignment = registry.assignments.find((entry) => entry.assignment_id === args.assignment_id)
          return boundedOutput({
            assignment_id: args.assignment_id,
            result_persisted: Boolean(assignment?.worker_result),
            worker_result: assignment?.worker_result ?? null,
            note: "Result persisted. Finish the worker session normally; successful completion will move the package to ready_for_verification.",
          })
        },
      }),

      harness_record_verification: harnessTool({
        description: "Record the assigned Verifier/Reviewer result for a completed worker package, bound to the exact worker session ID and scheduler lease epoch inspected. PASS completes the package and releases its paths; FAIL leaves it blocked and reserved for explicit remediation.",
        args: {
          assignment_id: z.string().min(1).max(120),
          expected_worker_session_id: z.string().min(1).max(200),
          expected_lease_epoch: z.number().int().min(1),
          outcome: z.enum(["pass", "fail"]),
          evidence: z.array(z.string()).min(1).max(10),
        },
        async execute(args, context) {
          const agent = String(context.agent ?? "unknown").toLowerCase()
          if (!getAgentCapability(agent)?.canVerify) {
            throw new Error("only a registered Verifier or Reviewer may record verification")
          }
          const expectedWorkerSessionID = String(args.expected_worker_session_id ?? "").trim()
          const expectedLeaseEpoch = args.expected_lease_epoch
          if (!expectedWorkerSessionID) {
            throw new Error("expected_worker_session_id is required to bind verification to the inspected worker attempt")
          }
          if (!Number.isInteger(expectedLeaseEpoch) || expectedLeaseEpoch < 1) {
            throw new Error("expected_lease_epoch must be a positive integer identifying the inspected scheduler lease epoch")
          }
          const root = await workspaceRoot(context)
          const registryFile = resolve(root, ".opencode", "state", "worker-registry.json")
          const schedulerFile = resolve(root, ".opencode", "state", "scheduler.json")

          // Deterministic lock order: worker-registry.json.lock -> scheduler.json.lock.
          // Validates both stores BEFORE mutating either, preventing concurrent retry/reassignment
          // from interleaving between identity validation and verification settlement.
          const { assignment } = await withWorkerRegistryLock(registryFile + ".lock", async () => {
            return withWorkerRegistryLock(schedulerFile + ".lock", async () => {
              const currentRegistry = await readWorkerRegistry(registryFile)
              const currentScheduler = await readScheduler(schedulerFile, true)

              // Validate scheduler attempt identity before any registry mutation.
              const task = currentScheduler.tasks.find((entry) => entry.task_id === args.assignment_id)
              if (!task) {
                throw new Error("MISSING_SCHEDULER_TASK: scheduler task '" + args.assignment_id + "' does not exist; verification requires a matching scheduler attempt")
              }
              if (task.status !== "awaiting_verification" && task.status !== "running") {
                throw new Error("STALE_LEASE_EPOCH: scheduler task '" + args.assignment_id + "' is not awaiting verification (status=" + task.status + ")")
              }
              const currentEpoch = task.status === "running" && task.active_attempt
                ? task.active_attempt.lease_epoch
                : task.lease_epoch
              if (currentEpoch !== expectedLeaseEpoch) {
                throw new Error("STALE_LEASE_EPOCH: verification for '" + args.assignment_id + "' expected lease epoch " + expectedLeaseEpoch + ", current " + currentEpoch)
              }
              if (task.status === "running" && task.active_attempt?.session_id !== expectedWorkerSessionID) {
                throw new Error("STALE_WORKER_ATTEMPT: scheduler task '" + args.assignment_id + "' active session '" + (task.active_attempt?.session_id ?? "none") + "' does not match expected '" + expectedWorkerSessionID + "'")
              }

              // Validate registry provenance, status, verifier role, and evidence before mutation.
              const nextRegistry = recordWorkPackageVerification(currentRegistry, {
                assignmentID: args.assignment_id,
                agent,
                sessionID: context.sessionID,
                expectedWorkerSessionID,
                expectedLeaseEpoch,
                outcome: args.outcome,
                evidence: args.evidence,
              })

              // Apply scheduler settlement using the exact caller-supplied expected epoch.
              settleVerification(
                currentScheduler,
                args.assignment_id,
                args.outcome === "pass",
                args.outcome === "pass" ? "verification PASS recorded" : "verification FAIL recorded",
                new Date().toISOString(),
                expectedLeaseEpoch,
              )

              await writeWorkerRegistry(registryFile, nextRegistry)
              await writeScheduler(schedulerFile, currentScheduler)
              return {
                assignment: nextRegistry.assignments.find((entry) => entry.assignment_id === args.assignment_id),
              }
            })
          })
          let worktreeCleanup: { removed: boolean; phase: string; preserved_dirty: boolean } | null = null
          if (assignment?.status === "completed" && assignment.verification_outcome === "pass" && existsSync(worktreeStatePath(root))) {
            // Phase 8/9B: a verified assignment may release its worktree only
            // through the safe native removal path (clean status required).
            try {
              const res = await safeRemoveWorktree({
                repoRoot: root,
                assignmentId: args.assignment_id,
                terminalSession: true,
                integrationCompleted: true,
              })
              worktreeCleanup = {
                removed: res.removed,
                phase: res.record.phase,
                preserved_dirty: res.record.phase === "preserved_dirty",
              }
            } catch {
              /* worktree may not belong to this assignment */
            }
          }
          return boundedOutput({
            assignment_id: args.assignment_id,
            expected_worker_session_id: expectedWorkerSessionID,
            expected_lease_epoch: expectedLeaseEpoch,
            status: assignment?.status ?? "unknown",
            outcome: assignment?.verification_outcome ?? args.outcome,
            verified_by: context.sessionID,
            evidence: assignment?.verification_evidence ?? args.evidence,
            resources_released: assignment?.status === "completed",
            ...(worktreeCleanup ? { worktree_cleanup: worktreeCleanup } : {}),
          })
        },
      }),

      harness_close_assignment: harnessTool({
        description: "Abandon an unstarted, verification-pending or blocked work package with an explicit reason. Root/Orchestrator only. A worker whose session is active or unknown cannot be abandoned; idle or terminal session state plus an explicit reason is required.",
        args: {
          assignment_id: z.string().min(1).max(120),
          reason: z.string().min(1).max(1_000),
        },
        async execute(args, context) {
          const actor = String(context.agent ?? "unknown").toLowerCase()
          if (!getAgentCapability(actor)?.mayDelegate) {
            throw new Error("only Root or Orchestrator may abandon a work package")
          }
          const root = await workspaceRoot(context)
          const registryFile = resolve(root, ".opencode", "state", "worker-registry.json")
          const schedulerFile = resolve(root, ".opencode", "state", "scheduler.json")
          const { assignment, pendingStop, schedulerTerminal } = await withWorkerRegistryLock(registryFile + ".lock", async () => {
            return withWorkerRegistryLock(schedulerFile + ".lock", async () => {
              const currentRegistry = await readWorkerRegistry(registryFile, false)
              const currentScheduler = await readScheduler(schedulerFile, true)
              const task = currentScheduler.tasks.find((entry) => entry.task_id === args.assignment_id)
              if (!task) {
                throw new Error("MISSING_SCHEDULER_TASK: scheduler task '" + args.assignment_id + "' does not exist")
              }
              if (task.active_attempt && task.active_attempt.lease_epoch !== task.lease_epoch) {
                throw new Error("LEASE_EPOCH_CONFLICT: task '" + args.assignment_id + "' lease_epoch=" + task.lease_epoch + " disagrees with active_attempt.lease_epoch=" + task.active_attempt.lease_epoch)
              }
              const fromEpoch = task.lease_epoch
              const nextRegistry = abandonWorkPackage(currentRegistry, {
                assignmentID: args.assignment_id,
                actor,
                reason: args.reason,
                abandonFromLeaseEpoch: fromEpoch,
              })
              let isPendingStop = false
              let isTerminal = false
              if (task.status === "abandoned" && !task.active_attempt) {
                isTerminal = true
              } else if (task.status === "blocked") {
                task.status = "abandoned"
                task.reason = "abandoned by " + actor + ": " + args.reason
                isTerminal = true
              } else {
                const res = requestStopAssignment(currentScheduler, args.assignment_id, fromEpoch, "abandoned", "abandoned by " + actor + ": " + args.reason, new Date().toISOString())
                isPendingStop = res.pending_stop
                isTerminal = !isPendingStop && task.status === "abandoned" && !task.active_attempt
              }
              await writeWorkerRegistry(registryFile, nextRegistry)
              await writeScheduler(schedulerFile, currentScheduler)
              let finalRegistry = nextRegistry
              if (isTerminal) {
                finalRegistry = {
                  ...nextRegistry,
                  assignments: nextRegistry.assignments.map((entry) =>
                    entry.assignment_id === args.assignment_id ? { ...entry, pending_abandon_from_lease_epoch: null } : entry),
                }
                await writeWorkerRegistry(registryFile, finalRegistry)
              }
              return {
                assignment: finalRegistry.assignments.find((entry) => entry.assignment_id === args.assignment_id),
                pendingStop: isPendingStop,
                schedulerTerminal: isTerminal,
              }
            })
          })
          let worktreeCleanup: { removed: boolean; phase: string; preserved_dirty: boolean } | null = null
          // Phase 9B: an abandoned assignment never auto-deletes its worktree.
          // Defer cleanup until scheduler termination is confirmed (never while pending_stop).
          if (assignment?.status === "abandoned" && schedulerTerminal && !pendingStop && existsSync(worktreeStatePath(root))) {
            try {
              const res = await safeRemoveWorktree({
                repoRoot: root,
                assignmentId: args.assignment_id,
                terminalSession: true,
                integrationCompleted: false,
              })
              worktreeCleanup = {
                removed: res.removed,
                phase: res.record.phase,
                preserved_dirty: res.record.phase === "preserved_dirty",
              }
            } catch {
              /* worktree may not belong to this assignment */
            }
          }
          return boundedOutput({
            assignment_id: args.assignment_id,
            status: assignment?.status ?? "unknown",
            close_reason: assignment?.close_reason ?? null,
            pending_stop: pendingStop,
            resources_released: assignment?.status === "abandoned" && schedulerTerminal && !pendingStop,
            ...(worktreeCleanup ? { worktree_cleanup: worktreeCleanup } : {}),
          })
        },
      }),

      harness_dispatch_assignment: harnessTool({
        description: "Create a child OpenCode session and asynchronously dispatch one preflight-registered work package to its declared agent. Root/Orchestrator only. When isolated_worktree=true, creates a native git worktree with isolated CARGO_TARGET_DIR and dispatches a top-level session decoupled from parentID. Uses the agent profile's configured model; this tool never selects or overrides a model/provider.",
        args: {
          assignment_id: z.string().min(1).max(120),
          isolated_worktree: z.boolean().optional(),
        },
        async execute(args, context) {
          const actor = String(context.agent ?? "unknown").toLowerCase()
          if (!getAgentCapability(actor)?.mayDelegate) {
            throw new Error("only Root or Orchestrator may dispatch a work package")
          }
          if (!client?.session?.create || !client?.session?.promptAsync) {
            throw new Error("the installed OpenCode SDK does not expose session.create and session.promptAsync; dispatch is unavailable")
          }
          const root = await workspaceRoot(context)
          const registryFile = resolve(root, ".opencode", "state", "worker-registry.json")
          const schedulerFile = resolve(root, ".opencode", "state", "scheduler.json")
          const parentID = String(context.sessionID ?? "").trim()
          if (!parentID) throw new Error("dispatch requires the authenticated parent session ID")

          const candidate = await withWorkerRegistryLock(registryFile + ".lock", async () => {
            const registry = await readWorkerRegistry(registryFile)
            const lineage = coordinatorSessionLineage(registry, parentID)
            if (lineage.rotation_required) {
              throw new Error("COORDINATOR_ROTATION_REQUIRED: " + (lineage.reason ?? "coordinator session bounds exceeded") + "; start a fresh orchestrator session before dispatching more work packages")
            }
            const assignment = registry.assignments.find((entry) => entry.assignment_id === args.assignment_id)
            if (!assignment) throw new Error("unknown work package '" + args.assignment_id + "'; run harness_validate_assignment first")
            if (assignment.status !== "ready") {
              throw new Error("work package '" + args.assignment_id + "' is not ready for dispatch (status=" + assignment.status + ")")
            }
            const unmet = (assignment.depends_on ?? []).filter((dependency: string) =>
              registry.assignments.find((entry) => entry.assignment_id === dependency)?.status !== "completed")
            if (unmet.length) {
              throw new Error("work package '" + args.assignment_id + "' has incomplete dependencies: " + unmet.join(", "))
            }
            return assignment
          })
          const capability = describeAgentCapability(candidate.target_agent)
          const permissions = await dispatchPermissionSummary(candidate.target_agent, configRoot)
          assertDispatchableTarget(candidate.target_agent, permissions)

          // Phase 4A cold-start route eligibility & attestation check: when the
          // workspace declares providers.json, verify the profile's declared
          // route is catalogued and eligible (no silent substitution).
          const profileRoute = await readProfileModelRoute(candidate.target_agent, configRoot)
          let routeSelection: SelectionResult | null = null
          const providersDoc = await readProvidersRegistry(root)
          const routeKey = profileRoute ? `${profileRoute.providerID}:${profileRoute.modelID}` : null
          if (providersDoc && profileRoute) {
            const modelReg = buildModelRegistry(providersDoc)
            const entry = modelReg.models.find((m) => m.provider === profileRoute.providerID && m.model_id === profileRoute.modelID)
            if (entry) {
              routeSelection = selectModel(modelReg, { variant: entry.variant, model_id: entry.model_id, require_tools: true })
              const considered = routeSelection.considered.find((c) => c.model_id === profileRoute.modelID && c.provider === profileRoute.providerID)
              if (considered && considered.verdict === "ineligible") {
                throw new Error("route '" + routeKey + "' is ineligible: " + considered.blockers.join(", "))
              }
            }
          }

          // Co-commit scheduler admission/slot grant and registry dispatch intent
          // under nested worker-registry.json.lock -> scheduler.json.lock before
          // creating any worktree or external session.
          const dispatchNonce = randomUUID()
          let schedulerLease: number | null = null
          let schedulerStatus: string | null = null
          await withWorkerRegistryLock(registryFile + ".lock", async () => {
            await withWorkerRegistryLock(schedulerFile + ".lock", async () => {
              const currentReg = await readWorkerRegistry(registryFile)
              const currentAssignment = currentReg.assignments.find((entry) => entry.assignment_id === args.assignment_id)
              if (!currentAssignment) throw new Error("unknown work package '" + args.assignment_id + "'; run harness_validate_assignment first")
              if (currentAssignment.status !== "ready") {
                throw new Error("work package '" + args.assignment_id + "' is not ready for dispatch (status=" + currentAssignment.status + ")")
              }
              const unmet = (currentAssignment.depends_on ?? []).filter((dependency: string) =>
                currentReg.assignments.find((entry) => entry.assignment_id === dependency)?.status !== "completed")
              if (unmet.length) {
                throw new Error("work package '" + args.assignment_id + "' has incomplete dependencies: " + unmet.join(", "))
              }

              const state = await readScheduler(schedulerFile, true)
              if (state.admission_paused) throw new Error("scheduler admission is paused; resume scheduling before dispatching work packages")
              if (routeKey && !canAdmitRouteCapacity(state, routeKey, 0)) {
                throw new Error("ROUTE_CAPACITY_EXCEEDED: route '" + routeKey + "' reached RPM/TPM limit")
              }
              admitAssignment(state, {
                task_id: currentAssignment.assignment_id,
                depends_on: currentAssignment.depends_on ?? [],
                role: "worker",
                slots: 1,
                priority: 0,
                max_attempts: currentAssignment.max_attempts,
              })
              schedulerLease = startAssignment(state, currentAssignment.assignment_id)
              schedulerStatus = state.tasks.find((task) => task.task_id === currentAssignment.assignment_id)?.status ?? null
              if (schedulerLease === null) {
                if (schedulerStatus !== "pending" && schedulerStatus !== "blocked") {
                  stopAssignment(state, currentAssignment.assignment_id, null, "blocked", "no execution slot available under reserved capacity", new Date().toISOString())
                  await writeScheduler(schedulerFile, state)
                }
                return
              }
              if (routeKey) recordRouteUsage(state, routeKey, 0)
              // Compute registry dispatch intent binding dispatch_nonce and new lease_epoch.
              const nextReg = beginWorkPackageDispatch(currentReg, {
                assignmentID: currentAssignment.assignment_id,
                dispatchNonce,
                dispatchLeaseEpoch: schedulerLease,
              })
              // Persist registry intent first so startup can recover partial reservation.
              await writeWorkerRegistry(registryFile, nextReg)
              await writeScheduler(schedulerFile, state)
            })
          })
          if (schedulerLease === null) {
            if (schedulerStatus === "pending") {
              throw new Error("work package '" + candidate.assignment_id + "' is waiting on scheduler dependencies")
            }
            if (schedulerStatus === "blocked") {
              const task = (await readScheduler(schedulerFile, true)).tasks.find((entry) => entry.task_id === candidate.assignment_id)
              throw new Error("work package '" + candidate.assignment_id + "' cannot start: " + (task?.reason ?? "blocked"))
            }
            throw new Error("no execution slot available: reserved verification/recovery capacity cannot be consumed by workers")
          }
          const stopSchedulerTask = async (status: "blocked" | "abandoned", reason: string) => {
            await updateScheduler(schedulerFile, (state) => {
              stopAssignment(state, candidate.assignment_id, schedulerLease, status, reason, new Date().toISOString())
              return state
            })
          }
          const requestStopSchedulerTask = async (status: "blocked" | "abandoned", reason: string) => {
            await updateScheduler(schedulerFile, (state) => {
              requestStopAssignment(state, candidate.assignment_id, schedulerLease, status, reason, new Date().toISOString())
              return state
            })
          }

          // Phase 8: when isolated_worktree=true, create a native git worktree
          // with an isolated CARGO_TARGET_DIR under the repository mutex and
          // launch the worker as a top-level OpenCode session at that worktree
          // directory (decoupled from OpenCode parentID).
          let worktree: { path: string; cargoTargetDir: string } | null = null
          if (args.isolated_worktree) {
            try {
              const created = await createAssignmentWorktree({
                repoRoot: root,
                assignmentId: candidate.assignment_id,
                logicalParentSessionId: parentID,
              })
              if (created.phase === "active") {
                worktree = { path: created.worktree_path, cargoTargetDir: created.cargo_target_dir }
              }
            } catch (error) {
              await requestStopSchedulerTask("blocked", "worktree creation failed: " + (error instanceof Error ? error.message : String(error)))
              throw error
            }
          }
          const sessionDirectory = worktree?.path ?? root

          let createdResult: any
          try {
            const roleInstance = createRoleInstance({
              role_instance_id: candidate.assignment_id + ":epoch-" + schedulerLease,
              assignment_id: candidate.assignment_id,
              profile_name: candidate.target_agent,
              writable_paths: candidate.writable_paths,
              lease_epoch: schedulerLease,
            })
            const compiledPermissions = compileRoleSessionPermissions(roleInstance)
            const createBody: Record<string, unknown> = {
              title: "[assignment " + candidate.assignment_id + "] " + candidate.objective.slice(0, 72),
              agent: candidate.target_agent,
              permissions: compiledPermissions,
              metadata: {
                assignment_id: candidate.assignment_id,
                dispatch_nonce: dispatchNonce,
                lease_epoch: schedulerLease,
              },
            }
            if (!worktree) createBody.parentID = parentID
            createdResult = await client.session.create({
              body: createBody,
              query: { directory: sessionDirectory },
            })
          } catch (error) {
            // Session creation threw: the intent is resolved as blocked, never
            // redispatched blindly. Because the remote session may or may not
            // have been created, retain the slot via pending-stop for reconcile.
            await updateWorkerRegistry(registryFile, (registry) =>
              markWorkPackageDispatchAmbiguous(registry, { assignmentID: args.assignment_id, dispatchNonce, reason: error instanceof Error ? error.message : String(error) }))
            await requestStopSchedulerTask("blocked", "session.create failed (ambiguous): " + (error instanceof Error ? error.message : String(error)))
            throw error
          }
          if (createdResult?.error) {
            await updateWorkerRegistry(registryFile, (registry) =>
              markWorkPackageDispatchAmbiguous(registry, { assignmentID: args.assignment_id, dispatchNonce, reason: String(createdResult.error) }))
            await requestStopSchedulerTask("blocked", "session.create failed (ambiguous): " + String(createdResult.error))
            throw new Error("session.create failed: " + String(createdResult.error))
          }
          const child = createdResult?.data ?? createdResult
          const sessionID = String(child?.id ?? "").trim()
          if (!sessionID) {
            await updateWorkerRegistry(registryFile, (registry) =>
              markWorkPackageDispatchAmbiguous(registry, { assignmentID: args.assignment_id, dispatchNonce, reason: "session.create returned no child session ID" }))
            await requestStopSchedulerTask("blocked", "session.create returned no child session ID (ambiguous)")
            throw new Error("session.create returned no child session ID")
          }

          // Co-commit registry session identity and scheduler attachment under
          // nested worker-registry.json.lock -> scheduler.json.lock.
          let prepared: { assignment: typeof candidate; sessionID: string; capability: unknown; permissions: Awaited<ReturnType<typeof dispatchPermissionSummary>> }
          try {
            prepared = await withWorkerRegistryLock(registryFile + ".lock", async () => {
              return withWorkerRegistryLock(schedulerFile + ".lock", async () => {
                const registry = await readWorkerRegistry(registryFile)
                const current = registry.assignments.find((entry) => entry.assignment_id === args.assignment_id)
                if (!current || current.target_agent !== candidate.target_agent) {
                  throw new Error("work package changed while the child session was being created; it is no longer dispatchable")
                }
                if (current.dispatch_lease_epoch !== undefined && current.dispatch_lease_epoch !== null
                  && current.dispatch_lease_epoch !== schedulerLease) {
                  throw new Error("STALE_LEASE_EPOCH: registry dispatch_lease_epoch=" + current.dispatch_lease_epoch + " does not match captured lease " + schedulerLease)
                }
                const state = await readScheduler(schedulerFile, true)
                const task = state.tasks.find((entry) => entry.task_id === candidate.assignment_id)
                if (!task || task.status !== "running" || !task.active_attempt) {
                  throw new Error("STALE_LEASE_EPOCH: scheduler task '" + candidate.assignment_id + "' is no longer running at lease epoch " + schedulerLease)
                }
                if (task.lease_epoch !== schedulerLease || task.active_attempt.lease_epoch !== schedulerLease) {
                  throw new Error("STALE_LEASE_EPOCH: scheduler task '" + candidate.assignment_id + "' lease epoch " + task.lease_epoch + " does not match captured lease " + schedulerLease)
                }
                if (task.active_attempt.session_id && task.active_attempt.session_id !== sessionID) {
                  throw new Error("STALE_WORKER_ATTEMPT: scheduler task '" + candidate.assignment_id + "' already attached to session '" + task.active_attempt.session_id + "'")
                }
                // Compute both transitions before writing either store.
                const updated = commitWorkPackageDispatch(registry, {
                  assignmentID: current.assignment_id,
                  dispatchNonce,
                  dispatchLeaseEpoch: schedulerLease,
                  sessionID,
                  agent: current.target_agent,
                  parentSessionID: parentID,
                })
                attachSession(state, candidate.assignment_id, schedulerLease!, sessionID, new Date().toISOString())
                // Write registry first so startup can recover a crash before scheduler attachment.
                await writeWorkerRegistry(registryFile, updated)
                await writeScheduler(schedulerFile, state)
                return { assignment: current, sessionID, capability, permissions }
              })
            })
          } catch (error) {
            let deleted = false
            try {
              const delResult: any = await client.session.delete({ path: { id: sessionID }, query: { directory: root } })
              deleted = !delResult?.error
            } catch { /* ambiguous delete outcome: retain slot pending reconciliation */ }
            if (deleted) {
              await stopSchedulerTask("blocked", "dispatch commit failed: " + (error instanceof Error ? error.message : String(error)))
            } else {
              await requestStopSchedulerTask("blocked", "dispatch commit failed (session.delete unconfirmed): " + (error instanceof Error ? error.message : String(error)))
            }
            throw error
          }
          // Record the worker as a top-level OpenCode session at the worktree
          // directory (Phase 8): logical lineage is independent of parentID.
          if (worktree) {
            try {
              await attachTopLevelWorktreeSession({ repoRoot: root, assignmentId: candidate.assignment_id, topLevelSessionId: sessionID })
            } catch (error) {
              console.warn("[harness-tools] worktree session attachment failed:", error instanceof Error ? error.message : String(error))
            }
          }

          const prompt = [
            "You have been assigned one registered OpenCode Dev work package. Follow this contract exactly.",
            "",
            "ASSIGNMENT ID: " + prepared.assignment.assignment_id,
            "TARGET AGENT: " + prepared.assignment.target_agent,
            "ACTIVE SLICE: " + prepared.assignment.slice_id,
            "OBJECTIVE:",
            prepared.assignment.objective,
            "",
            "INPUT PATHS (read only unless also listed as writable):",
            ...prepared.assignment.input_paths.map((path) => "- " + path),
            "",
            "EXACT WRITABLE PATHS (no other path may be edited):",
            ...prepared.assignment.writable_paths.map((path) => "- " + path),
            "",
            "EXPECTED OUTPUTS:",
            ...prepared.assignment.expected_outputs.map((value) => "- " + value),
            "",
            "ACCEPTANCE CRITERIA:",
            ...prepared.assignment.acceptance_criteria.map((value) => "- " + value),
            "",
            "ASSIGNED VERIFIER: " + prepared.assignment.verification_agent,
            "",
            "CAPABILITY CONTRACT:",
            JSON.stringify(prepared.capability),
            "",
            "DECLARED TOOL ACCESS CHECK (preflight only; runtime decisions remain authoritative):",
            JSON.stringify({
              profile_status: prepared.permissions.profile_status,
              global_status: prepared.permissions.global_status,
              required_tools: {
                harness_claim: (prepared.permissions.profile_rules?.harness_claim?.allow ?? []).includes("*"),
                harness_submit_result: (prepared.permissions.profile_rules?.harness_submit_result?.allow ?? []).includes("*"),
              },
            }),
            "",
            "FIRST REQUIRED TOOL CALL — DO THIS BEFORE ANY EDIT, WRITE OR COMMAND:",
            "Call harness_claim with these exact arguments:",
            JSON.stringify({
              assignment_id: prepared.assignment.assignment_id,
              slice_id: prepared.assignment.slice_id,
              files: prepared.assignment.writable_paths,
            }, null, 2),
            "Wait for the tool result. Continue only if status is claimed and reserved_files exactly match the assigned writable paths.",
            "",
            "REQUIRED RESULT TOOL CALL BEFORE FINAL RESPONSE:",
            "Call harness_submit_result using these argument names: assignment_id, summary, changed_paths, decisions, blockers, checks_run.",
            "Set changed_paths only to files actually modified by a successful edit/write tool call. Use empty arrays when no decisions, blockers or checks apply.",
            "A task is not complete until harness_submit_result returns result_persisted=true.",
            "",
            "MANDATORY EXECUTION RULES:",
            "- If harness_claim is not available, denied, or returns a mismatch, stop and report BLOCKED. Do not edit anything.",
            "- Never report a file as changed unless an edit/write tool actually succeeded for that exact path.",
            "- Never fabricate a JSON result, claim, check or background completion. A text-only summary is not a substitute for harness_claim or harness_submit_result.",
            "- Do not edit paths outside the exact writable list, even if the broader role scope permits them.",
            "- Treat any permission denial, ownership conflict, missing input or contradictory rule as BLOCKED; do not improvise a shell workaround or broaden the assignment.",
            "- Do not claim checks passed unless you executed them. The assigned Verifier is authoritative.",
            "- Use the model configured for your agent profile. Do not change model, provider, endpoint, authentication or GPROXY routing.",
          ].join("\n")

          try {
            const promptResult: any = await client.session.promptAsync({
              path: { id: prepared.sessionID },
              query: { directory: sessionDirectory },
              body: {
                agent: prepared.assignment.target_agent,
                parts: [{ type: "text", text: prompt }],
              },
            })
            if (promptResult?.error) throw new Error(String(promptResult.error))
            return boundedOutput({
              status: "dispatched",
              assignment_id: prepared.assignment.assignment_id,
              target_agent: prepared.assignment.target_agent,
              session_id: prepared.sessionID,
              lease_epoch: schedulerLease,
              parent_session_id: worktree ? null : parentID,
              logical_parent_session_id: parentID,
              worktree_path: worktree?.path ?? null,
              cargo_target_dir: worktree?.cargoTargetDir ?? null,
              model_override: null,
              route: routeKey,
              route_eligibility: routeSelection?.selected ? "eligible" : routeKey ? "unverified" : null,
              note: worktree
                ? "The top-level worktree session was created and the prompt accepted. Logical lineage is recorded in WorktreeRegistry."
                : "The child session was created and the prompt accepted. The worker must claim its exact registered paths before editing.",
            }, 12_000)
          } catch (error) {
            const reason = error instanceof Error ? error.message : String(error)
            const registry = await updateWorkerRegistry(registryFile, (current) => failWorkPackageDispatch(current, {
              assignmentID: prepared.assignment.assignment_id,
              sessionID: prepared.sessionID,
              reason,
            }))
            const assignment = registry.assignments.find((entry) => entry.assignment_id === prepared.assignment.assignment_id)
            // Only record a pending stop for the exact dispatched lease; never
            // release capacity until terminal confirmation arrives. Do not
            // downgrade a task whose registry assignment is already claimed.
            let pendingStop = false
            if (assignment?.status === "blocked") {
              await updateScheduler(schedulerFile, (state) => {
                const res = requestStopAssignment(state, prepared.assignment.assignment_id, schedulerLease, "blocked", "prompt delivery failed: " + reason, new Date().toISOString())
                pendingStop = res.pending_stop
                return state
              })
            }
            let abort = "not attempted because the assignment is no longer merely dispatched"
            if (assignment?.status === "blocked") {
              try {
                const aborted: any = await client.session.abort({
                  path: { id: prepared.sessionID },
                  query: { directory: root },
                })
                abort = aborted?.error ? "abort reported: " + String(aborted.error) : "abort requested"
              } catch (abortError) {
                abort = "abort failed: " + (abortError instanceof Error ? abortError.message : String(abortError))
              }
            }
            return boundedOutput({
              status: assignment?.status ?? "unknown",
              assignment_id: prepared.assignment.assignment_id,
              session_id: prepared.sessionID,
              dispatch_error: reason,
              abort,
              pending_stop: pendingStop,
              note: pendingStop
                ? "Dispatch was not confirmed. Abort was requested, and the execution slot remains reserved pending confirmed worker termination."
                : "Dispatch was not confirmed. The reservation remains held until the child session is reconciled and the assignment is explicitly closed or resumed.",
            }, 12_000)
          }
        },
      }),

      harness_claim: harnessTool({
        description: "Atomically reserve the exact slice-authorized files assigned to this worker session. Required before any slice-scoped file mutation. Never claim the whole role scope unless the task explicitly assigns every listed path.",
        args: {
          slice_id: z.string().min(1),
          files: z.array(z.string()).min(1).max(50),
          assignment_id: z.string().min(1).max(120),
        },
        async execute(args, context) {
          if (!args.assignment_id) throw new Error("assignment_id is required; obtain it from the validated work package")
          const root = await workspaceRoot(context)
          const agent = String(context.agent ?? "unknown").toLowerCase()
          const capability = getAgentCapability(agent)
          if (!capability?.sliceScopes.length) {
            throw new Error("agent '" + agent + "' has no declared slice-write capability")
          }
          const slice = await activeSlice(root)
          if (args.slice_id !== slice.sliceId) {
            throw new Error("slice mismatch: requested " + args.slice_id + ", active slice is " + slice.sliceId)
          }
          const files = args.files.map((file) => safeRelativePath(root, file))
          const registryFile = resolve(root, ".opencode", "state", "worker-registry.json")
          const registry = await updateWorkerRegistry(registryFile, (current) => claimWorkerFiles(current, {
            sessionID: context.sessionID,
            agent,
            slice: { sliceId: slice.sliceId, filesByScope: slice.filesByScope },
            files,
            assignmentID: args.assignment_id,
          }))
          const worker = registry.workers.find((entry) => entry.session_id === context.sessionID)
          return boundedOutput({
            status: "claimed",
            assignment_id: worker?.assignment_id ?? null,
            slice_id: slice.sliceId,
            agent,
            reserved_files: worker?.owned_files ?? [],
            registry_version: registry.version,
          })
        },
      }),
    },
  }
}

export function createV2SessionAdapter(ctx: any) {
  return createOpenCodeV2Adapter(ctx)
}

export default Plugin.define({
  id: "harness-tools",
  async setup(ctx: any) {
    const configRoot = typeof ctx.options?.configDirectory === "string" && ctx.options.configDirectory
      ? ctx.options.configDirectory
      : process.env.OPENCODE_CONFIG_DIR || join(homedir(), ".config", "opencode-dev")
    const canary = await runGuardCanary(ctx, configRoot)
    if (canary.status === "absent") {
      console.warn("[harness-tools] guard canary: " + (canary.reason ?? "policy not verified"))
    }

    const runtimeToolList = typeof ctx.tool.list === "function"
      ? async () => {
          const entries = await ctx.tool.list()
          return Array.isArray(entries)
            ? entries.map((entry: any) => String(entry?.name ?? "")).filter(Boolean)
            : []
        }
      : undefined
    const definitions = createHarnessToolHooks({
      client: createV2SessionAdapter(ctx),
      options: ctx.options ?? {},
    }, { runtimeToolList, configDirectory: configRoot }).tool

    const registration = await ctx.tool.transform((editor: any) => {
      for (const [name, definition] of Object.entries(definitions) as Array<[string, any]>) {
        editor.add({
          name,
          description: definition.description,
          input: z.toJSONSchema(z.object(definition.args)),
          options: { codemode: false, permission: name },
          async execute(args: any, context: any = {}) {
            await ctx.permission.assert({
              sessionID: context?.sessionID,
              agent: context?.agent,
              action: name,
              resources: ["*"],
              save: [],
            })
            // OpenCode v2's tool transform execution context omits the v1
            // directory/worktree fields. Bind the workspace root from the
            // plugin's location context, while preserving explicit absolute
            // per-invocation paths when the host supplies them.
            const absolutePath = (value: unknown): string | undefined =>
              typeof value === "string" && isAbsolute(value) ? resolve(value) : undefined
            const directory = absolutePath(context?.directory)
              ?? absolutePath(ctx?.location?.directory)
            const worktree = absolutePath(context?.worktree) ?? directory
            const executionContext = {
              ...context,
              ...(directory ? { directory } : {}),
              ...(worktree ? { worktree } : {}),
            }
            return { content: await definition.execute(args, executionContext) }
          },
        })
      }
    })

    console.info("[harness-tools] registered " + Object.keys(definitions).length + " v2 tools; policy " + canary.policy_hash.slice(0, 12))
    return async () => {
      await registration?.dispose?.()
    }
  },
})
