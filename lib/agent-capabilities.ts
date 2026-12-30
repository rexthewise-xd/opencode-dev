/**
 * Single machine-readable capability catalog for the OpenCode Dev harness.
 *
 * Agent Markdown profiles still enforce tool-level allow/deny rules. This
 * catalog defines the semantic contract used by deterministic plugins.
 * Adding a new writer role should require one entry here, one agent profile,
 * and focused policy tests—not special cases throughout the orchestration.
 */
export type InspectionOperation = "file_info" | "git_status" | "diff_stat"

export type ReadOnlyTool = "glob" | "ast_grep_search" | "lsp"

export interface AgentCapability {
  description: string
  responsibilities: readonly string[]
  inspectionOperations: readonly InspectionOperation[]
  readOnlyTools: readonly ReadOnlyTool[]
  approvedSkills: readonly string[]
  sliceScopes: readonly string[]
  mayDelegate: boolean
  canVerify: boolean
  deniedPathClasses: readonly ("cargo_manifests" | "secrets" | "harness_metadata" | "test_files" | "project_docs")[]
}

/** Composable capability flags independent of OpenCode profile names (Phase 2). */
export type ComposableCapability =
  | "read_workspace"
  | "inspect_file_info"
  | "inspect_repository"
  | "edit_assigned_files"
  | "edit_test_and_scaffolding"
  | "delegate_work_packages"
  | "verify_work_packages"

export interface RoleInstance {
  schema_version: 1
  role_instance_id: string
  assignment_id: string
  profile_name: string
  capabilities: readonly ComposableCapability[]
  read_only_tools: readonly ReadOnlyTool[]
  approved_skills: readonly string[]
  writable_paths: readonly string[]
  lease_epoch: number
}

export interface CompiledPermissionRule {
  action: string
  resource: string
  effect: "allow" | "deny" | "ask"
}

const READ_ONLY_INSPECTION: readonly InspectionOperation[] = ["file_info"]
const REPOSITORY_INSPECTION: readonly InspectionOperation[] = ["file_info", "git_status", "diff_stat"]

export const AGENT_CAPABILITIES: Readonly<Record<string, AgentCapability>> = {
  root: {
    description: "Administrative harness maintainer and escalation authority.",
    responsibilities: [
      "Maintain OpenCode configuration, plugins, skills, and authorized dependency manifests",
      "Resolve escalations and policy changes under human authorization",
      "Delegate feature/slice delivery to Orchestrator instead of acting as an ordinary implementer",
    ],
    inspectionOperations: REPOSITORY_INSPECTION,
    readOnlyTools: ["glob", "ast_grep_search", "lsp"],
    approvedSkills: [],
    sliceScopes: [],
    mayDelegate: true,
    canVerify: false,
    deniedPathClasses: [],
  },
  orchestrator: {
    description: "Workforce coordinator for slice lifecycle, work-package preflight, dispatch, and handoffs; never implements workspace code.",
    responsibilities: [
      "Decompose tasks into bounded work packages with exact writable paths and acceptance criteria",
      "Preflight and dispatch assignments via harness_validate_assignment and harness_dispatch_assignment",
      "Manage slice lifecycle via harness_transition_slice and close unstarted/blocked packages via harness_close_assignment",
      "Capture immutable attempt identity (session_id, lease_epoch) for independent verification and consolidate handoffs",
    ],
    inspectionOperations: READ_ONLY_INSPECTION,
    readOnlyTools: [],
    approvedSkills: [],
    sliceScopes: [],
    mayDelegate: true,
    canVerify: false,
    deniedPathClasses: ["cargo_manifests", "secrets"],
  },
  explorer: {
    description: "Read-only codebase, dependency, and architecture investigation.",
    responsibilities: [
      "Locate exact file:line targets, symbol signatures, and dependency evidence",
      "Report grounded findings, uncertainty, and missing capabilities without editing or running shell commands",
    ],
    inspectionOperations: READ_ONLY_INSPECTION,
    readOnlyTools: ["glob", "ast_grep_search", "lsp"],
    approvedSkills: [],
    sliceScopes: [],
    mayDelegate: false,
    canVerify: false,
    deniedPathClasses: ["cargo_manifests", "secrets"],
  },
  producer: {
    description: "Read-only documentation planning for vertical slices and design plans; no source access or implementation.",
    responsibilities: [
      "Read docs/** and author slice/plan Markdown in docs/slices/ and .opencode/plans/",
      "Distinguish sourced facts, inferences, and open questions without inspecting source files or running builds",
    ],
    inspectionOperations: READ_ONLY_INSPECTION,
    readOnlyTools: [],
    approvedSkills: [],
    sliceScopes: [],
    mayDelegate: false,
    canVerify: false,
    deniedPathClasses: ["cargo_manifests", "secrets"],
  },
  coder: {
    description: "Production code implementer on explicitly assigned source files; never edits tests or manifests.",
    responsibilities: [
      "Claim exact assigned_files via harness_claim before the first mutation",
      "Implement production logic strictly inside claimed paths and submit structured results via harness_submit_result",
      "Report failures, blockers, and out-of-scope edits instead of modifying forbidden files",
    ],
    inspectionOperations: READ_ONLY_INSPECTION,
    readOnlyTools: ["lsp", "ast_grep_search"],
    approvedSkills: ["rust-impl", "cross-target"],
    sliceScopes: ["assigned_files"],
    mayDelegate: false,
    canVerify: false,
    deniedPathClasses: ["cargo_manifests", "secrets", "harness_metadata", "test_files", "project_docs"],
  },
  builder: {
    description: "Test and scaffolding implementer on explicitly assigned test/scaffolding files.",
    responsibilities: [
      "Claim exact builder_files/test_files/scaffolding_files via harness_claim before the first mutation",
      "Author tests and compiling stubs strictly inside claimed paths and submit structured results via harness_submit_result",
      "Escalate production logic changes, manifest edits, and permission denials",
    ],
    inspectionOperations: READ_ONLY_INSPECTION,
    readOnlyTools: ["glob", "lsp", "ast_grep_search"],
    approvedSkills: ["rust-tdd", "bevy-tdd", "dioxus-tdd"],
    sliceScopes: ["builder_files", "test_files", "scaffolding_files"],
    mayDelegate: false,
    canVerify: false,
    deniedPathClasses: ["cargo_manifests", "secrets", "harness_metadata", "project_docs"],
  },
  verifier: {
    description: "Independent read-only verification gate agent executing assigned checks and recording PASS/FAIL evidence.",
    responsibilities: [
      "Run assigned verification gates (preferring harness_verify) without trusting implementer claims",
      "Record PASS/FAIL via harness_record_verification bound to exact expected_worker_session_id and expected_lease_epoch",
      "Never edit workspace files or record PASS when required checks failed or were skipped",
    ],
    inspectionOperations: REPOSITORY_INSPECTION,
    readOnlyTools: ["glob", "ast_grep_search"],
    approvedSkills: [],
    sliceScopes: [],
    mayDelegate: false,
    canVerify: true,
    deniedPathClasses: ["cargo_manifests", "secrets"],
  },
  reviewer: {
    description: "Independent read-only code and design review agent inspecting exact diffs and acceptance risks.",
    responsibilities: [
      "Inspect exact change sets, patches, and architectural/maintainability risks against acceptance criteria",
      "Cite file:line findings without editing files or substituting for build/test verification",
      "Record PASS/FAIL via harness_record_verification only when assigned as verification_agent, bound to exact attempt identity",
    ],
    inspectionOperations: REPOSITORY_INSPECTION,
    readOnlyTools: [],
    approvedSkills: [],
    sliceScopes: [],
    mayDelegate: false,
    canVerify: true,
    deniedPathClasses: ["cargo_manifests", "secrets"],
  },
}

export function getAgentCapability(agent: string): AgentCapability | undefined {
  return AGENT_CAPABILITIES[String(agent ?? "").toLowerCase()]
}

export function scopedFilesForAgent(
  agent: string,
  filesByScope: Record<string, string[]>,
): string[] {
  const capability = getAgentCapability(agent)
  if (!capability?.sliceScopes.length) return []
  return [...new Set(capability.sliceScopes.flatMap((scope) => filesByScope[scope] ?? []))]
}

const WORKER_EDITABLE_DOCS = new Set(["docs/STPA-M3-SYSCALLS.md"])

// Unconditional hard-deny classes: no agent may touch these through a normal
// tool path. Root regains administrative scope only through the explicit
// human-controlled escape hatch in rust-gate (OPENCODE_DEV_ADMIN=1).
const PROTECTED_METADATA = [
  (p: string) => p === ".git" || p.startsWith(".git/"),
  (p: string) => p === "service.json" || p.endsWith("/service.json"),
  (p: string) => p === "server.env" || p.endsWith("/server.env"),
  (p: string) => p === "provider-keys" || p.startsWith("provider-keys/"),
  (p: string) => p === ".secrets" || p.startsWith(".secrets/"),
  (p: string) => p.startsWith("plugins/") && !p.startsWith("plugins/indigo-slate/"),
  (p: string) => p.startsWith("local-plugins/"),
  (p: string) => p.startsWith("backups/"),
]

export function protectedMetadataClass(relativePath: string): string | null {
  const normalized = String(relativePath ?? "").replace(/\\/g, "/")
  return PROTECTED_METADATA.some((matches) => matches(normalized)) ? "protected_metadata" : null
}

export function pathDenialForAgent(agent: string, relativePath: string): string | null {
  const capability = getAgentCapability(agent)
  if (!capability) return "unregistered_agent"
  const normalized = String(relativePath ?? "").replace(/\\/g, "/")
  const parts = normalized.split("/")
  const filename = parts.at(-1) ?? ""
  const denied = new Set(capability.deniedPathClasses)

  // Protected metadata applies to every agent, including root: administrative
  // work goes through the explicit human-controlled escape hatch, not a normal
  // tool invocation.
  const protectedMetadata = protectedMetadataClass(normalized)
  if (protectedMetadata) return protectedMetadata
  if (denied.has("cargo_manifests") && (filename === "Cargo.toml" || filename === "Cargo.lock")) return "cargo_manifests"
  if (denied.has("secrets") && (filename === ".env" || filename.startsWith(".env."))
    && ![".env.example", ".env.sample", ".env.template"].includes(filename)) return "secrets"
  if (denied.has("harness_metadata") && (normalized === ".opencode" || normalized.startsWith(".opencode/"))) return "harness_metadata"
  if (denied.has("test_files") && (parts.some((part) => part === "test" || part === "tests") || filename.endsWith("_tests.rs"))) return "test_files"
  if (denied.has("project_docs") && (normalized === "docs" || normalized.startsWith("docs/"))
    && !WORKER_EDITABLE_DOCS.has(normalized)) return "project_docs"
  return null
}

export function describeAgentCapability(agent: string): Record<string, unknown> {
  const name = String(agent ?? "").toLowerCase()
  const capability = getAgentCapability(name)
  if (!capability) {
    return {
      agent: name || "unknown",
      registered: false,
      writable: false,
      note: "No capability declaration exists. Treat this agent as read-only and request Root to register it before assigning mutations.",
    }
  }
  return {
    agent: name,
    registered: true,
    description: capability.description,
    responsibilities: capability.responsibilities,
    inspection_operations: capability.inspectionOperations,
    dispatched_read_only_tools: capability.readOnlyTools,
    dispatched_approved_skills: capability.approvedSkills,
    slice_scopes: capability.sliceScopes,
    may_delegate: capability.mayDelegate,
    can_verify: capability.canVerify,
    writable: capability.sliceScopes.length > 0,
    denied_path_classes: capability.deniedPathClasses,
  }
}

export function capabilitiesForAgent(agent: string): readonly ComposableCapability[] {
  const capability = getAgentCapability(agent)
  if (!capability) return []
  const caps: ComposableCapability[] = ["read_workspace"]
  if (capability.inspectionOperations.includes("file_info")) caps.push("inspect_file_info")
  if (capability.inspectionOperations.includes("git_status")) caps.push("inspect_repository")
  if (capability.sliceScopes.includes("assigned_files")) caps.push("edit_assigned_files")
  if (capability.sliceScopes.some((s) => s === "builder_files" || s === "test_files" || s === "scaffolding_files")) {
    caps.push("edit_test_and_scaffolding")
  }
  if (capability.mayDelegate) caps.push("delegate_work_packages")
  if (capability.canVerify) caps.push("verify_work_packages")
  return caps
}

export function createRoleInstance(input: {
  role_instance_id: string
  assignment_id: string
  profile_name: string
  capabilities?: readonly ComposableCapability[]
  writable_paths: readonly string[]
  lease_epoch: number
}): RoleInstance {
  const profile = String(input.profile_name ?? "").trim().toLowerCase()
  const registered = getAgentCapability(profile)
  if (!registered) {
    throw new Error("BLOCKED: profile '" + profile + "' is not registered in AGENT_CAPABILITIES")
  }
  if (!Number.isInteger(input.lease_epoch) || input.lease_epoch < 1) {
    throw new Error("BLOCKED: role instance requires a positive integer lease_epoch")
  }
  const profileCaps = new Set(capabilitiesForAgent(profile))
  const requested = input.capabilities ?? [...profileCaps]
  for (const cap of requested) {
    if (!profileCaps.has(cap)) {
      throw new Error("BLOCKED: capability '" + cap + "' is incompatible with profile '" + profile + "'")
    }
  }
  const mayWrite = requested.includes("edit_assigned_files") || requested.includes("edit_test_and_scaffolding")
  if (!mayWrite && input.writable_paths.length > 0) {
    throw new Error("BLOCKED: read-only role instance cannot receive writable_paths")
  }
  for (const p of input.writable_paths) {
    const denial = pathDenialForAgent(profile, p)
    if (denial) throw new Error("BLOCKED: path '" + p + "' denied for profile '" + profile + "': " + denial)
  }
  return {
    schema_version: 1,
    role_instance_id: input.role_instance_id,
    assignment_id: input.assignment_id,
    profile_name: profile,
    capabilities: [...new Set(requested)],
    read_only_tools: [...registered.readOnlyTools],
    approved_skills: [...registered.approvedSkills],
    writable_paths: [...input.writable_paths],
    lease_epoch: input.lease_epoch,
  }
}

/**
 * Compile narrow defense-in-depth OpenCode session permissions (last-match wins
 * per Gate 0 T-03). Starts with catch-all deny, denies subagent/execute/
 * session.move/shell/ast_grep_replace, allows read, approved read-only
 * inspection tools, exact approved skills, harness tools, and exact assigned
 * writable_paths for writers.
 */
export function compileRoleSessionPermissions(role: RoleInstance): CompiledPermissionRule[] {
  const rules: CompiledPermissionRule[] = [
    { action: "*", resource: "*", effect: "deny" },
    { action: "subagent", resource: "*", effect: "deny" },
    { action: "execute", resource: "*", effect: "deny" },
    { action: "session.move", resource: "*", effect: "deny" },
    { action: "shell", resource: "*", effect: "deny" },
    { action: "grep", resource: "*", effect: "deny" },
    { action: "ast_grep_replace", resource: "*", effect: "deny" },
    { action: "read", resource: "*", effect: "allow" },
    { action: "harness_context", resource: "*", effect: "allow" },
    { action: "harness_inspect", resource: "*", effect: "allow" },
  ]
  for (const tool of role.read_only_tools) {
    rules.push({ action: tool, resource: "*", effect: "allow" })
  }
  for (const skill of role.approved_skills) {
    if (!skill || skill === "*" || skill.includes("*")) {
      throw new Error("BLOCKED: wildcard or empty skill grant is forbidden: '" + skill + "'")
    }
    rules.push({ action: "skill", resource: skill, effect: "allow" })
  }
  const mayWrite = role.capabilities.includes("edit_assigned_files") || role.capabilities.includes("edit_test_and_scaffolding")
  if (mayWrite) {
    rules.push({ action: "harness_claim", resource: "*", effect: "allow" })
    rules.push({ action: "harness_check", resource: "*", effect: "allow" })
    rules.push({ action: "harness_submit_result", resource: "*", effect: "allow" })
    for (const p of role.writable_paths) {
      rules.push({ action: "edit", resource: p, effect: "allow" })
      rules.push({ action: "write", resource: p, effect: "allow" })
    }
  }
  if (role.capabilities.includes("verify_work_packages")) {
    rules.push({ action: "harness_record_verification", resource: "*", effect: "allow" })
  }
  return rules
}

/**
 * Derive eligible registered profiles that satisfy all required composable
 * capabilities, ordered by least privilege (fewest extra capabilities first).
 */
export function selectProfilesForCapabilities(
  required: readonly ComposableCapability[],
  options: { excludeCoordinators?: boolean } = {},
): string[] {
  const needed = [...new Set(required)]
  return Object.entries(AGENT_CAPABILITIES)
    .filter(([, cap]) => !(options.excludeCoordinators && cap.mayDelegate))
    .map(([name]) => ({ name, caps: capabilitiesForAgent(name) }))
    .filter(({ caps }) => needed.every((req) => caps.includes(req)))
    .sort((a, b) => a.caps.length - b.caps.length || a.name.localeCompare(b.name))
    .map(({ name }) => name)
}
