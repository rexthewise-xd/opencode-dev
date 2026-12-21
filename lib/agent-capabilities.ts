/**
 * Single machine-readable capability catalog for the OpenCode Dev harness.
 *
 * Agent Markdown profiles still enforce tool-level allow/deny rules. This
 * catalog defines the semantic contract used by deterministic plugins.
 * Adding a new writer role should require one entry here, one agent profile,
 * and focused policy tests—not special cases throughout the orchestration.
 */
export type InspectionOperation = "file_info" | "git_status" | "diff_stat"

export interface AgentCapability {
  description: string
  responsibilities: readonly string[]
  inspectionOperations: readonly InspectionOperation[]
  sliceScopes: readonly string[]
  mayDelegate: boolean
  canVerify: boolean
  deniedPathClasses: readonly ("cargo_manifests" | "secrets" | "harness_metadata" | "test_files" | "project_docs")[]
}

const READ_ONLY_INSPECTION: readonly InspectionOperation[] = ["file_info"]
const REPOSITORY_INSPECTION: readonly InspectionOperation[] = ["file_info", "git_status", "diff_stat"]

export const AGENT_CAPABILITIES: Readonly<Record<string, AgentCapability>> = {
  root: {
    description: "Administrative harness maintainer and escalation authority.",
    responsibilities: ["Maintain harness configuration and plugins", "Resolve authorized policy and dependency changes", "Handle escalations"],
    inspectionOperations: REPOSITORY_INSPECTION,
    sliceScopes: [],
    mayDelegate: true,
    canVerify: false,
    deniedPathClasses: [],
  },
  orchestrator: {
    description: "Coordinate work packages, dependencies and slice lifecycle; do not implement workspace code.",
    responsibilities: ["Interpret the requested outcome", "Plan and dispatch bounded work packages", "Maintain slice state and concise handoffs", "Escalate blockers"],
    inspectionOperations: READ_ONLY_INSPECTION,
    sliceScopes: [],
    mayDelegate: true,
    canVerify: false,
    deniedPathClasses: ["cargo_manifests", "secrets"],
  },
  explorer: {
    description: "Read-only codebase, dependency and architecture investigation.",
    responsibilities: ["Locate exact files and symbols", "Gather focused evidence and line references", "Report uncertainty and blockers"],
    inspectionOperations: READ_ONLY_INSPECTION,
    sliceScopes: [],
    mayDelegate: false,
    canVerify: false,
    deniedPathClasses: ["cargo_manifests", "secrets"],
  },
  producer: {
    description: "Research, product and design planning without workspace implementation.",
    responsibilities: ["Research and synthesize requirements", "Produce decision-ready plans and briefs", "Identify open questions"],
    inspectionOperations: READ_ONLY_INSPECTION,
    sliceScopes: [],
    mayDelegate: false,
    canVerify: false,
    deniedPathClasses: ["cargo_manifests", "secrets"],
  },
  coder: {
    description: "Production implementation on explicitly assigned source files.",
    responsibilities: ["Implement production logic", "Run only permitted package-scoped checks", "Escalate tests, formatting or policy work outside its scope"],
    inspectionOperations: READ_ONLY_INSPECTION,
    sliceScopes: ["assigned_files"],
    mayDelegate: false,
    canVerify: false,
    deniedPathClasses: ["cargo_manifests", "secrets", "harness_metadata", "test_files", "project_docs"],
  },
  builder: {
    description: "Test implementation and explicitly assigned scaffolding.",
    responsibilities: ["Implement assigned tests and scaffolding", "Run permitted compile/format checks", "Escalate production changes and test execution outside its scope"],
    inspectionOperations: READ_ONLY_INSPECTION,
    sliceScopes: ["builder_files", "test_files", "scaffolding_files"],
    mayDelegate: false,
    canVerify: false,
    deniedPathClasses: ["cargo_manifests", "secrets", "harness_metadata", "project_docs"],
  },
  verifier: {
    description: "Read-only verification and evidence collection.",
    responsibilities: ["Run assigned verification gates", "Report exact command outcomes and diagnostics", "Never edit workspace files"],
    inspectionOperations: REPOSITORY_INSPECTION,
    sliceScopes: [],
    mayDelegate: false,
    canVerify: true,
    deniedPathClasses: ["cargo_manifests", "secrets"],
  },
  reviewer: {
    description: "Read-only change review and acceptance assessment.",
    responsibilities: ["Review the exact change set", "Identify correctness and maintainability risks", "Return evidence-backed findings"],
    inspectionOperations: REPOSITORY_INSPECTION,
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
    slice_scopes: capability.sliceScopes,
    may_delegate: capability.mayDelegate,
    can_verify: capability.canVerify,
    writable: capability.sliceScopes.length > 0,
    denied_path_classes: capability.deniedPathClasses,
  }
}
