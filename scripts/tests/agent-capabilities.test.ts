import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import {
  AGENT_CAPABILITIES,
  describeAgentCapability,
  getAgentCapability,
  pathDenialForAgent,
  protectedMetadataClass,
  scopedFilesForAgent,
} from "../../lib/agent-capabilities"

const agentsDir = join(import.meta.dir, "../../agents")

test("every declared agent has a profile with deterministic harness utilities", () => {
  for (const agent of Object.keys(AGENT_CAPABILITIES)) {
    const profile = readFileSync(join(agentsDir, agent + ".md"), "utf8")
    const frontmatter = profile.split("---", 3)[1] ?? ""
    expect(frontmatter).toContain('action: "harness_context"')
    expect(frontmatter).toContain('action: "harness_inspect"')
    if (AGENT_CAPABILITIES[agent].mayDelegate) {
      expect(frontmatter).toContain('action: "harness_validate_assignment"')
      expect(frontmatter).toContain('action: "harness_dispatch_assignment"')
      expect(frontmatter).toContain('action: "harness_close_assignment"')
      expect(frontmatter).toContain('action: "harness_transition_slice"')
      expect(frontmatter).toContain('action: "harness_doctor"')
    } else {
      expect(frontmatter).not.toContain('action: "harness_validate_assignment"')
      expect(frontmatter).not.toContain('action: "harness_dispatch_assignment"')
      expect(frontmatter).not.toContain('action: "harness_close_assignment"')
      expect(frontmatter).not.toContain('action: "harness_transition_slice"')
      expect(frontmatter).not.toContain('action: "harness_doctor"')
    }
    if (AGENT_CAPABILITIES[agent].canVerify) {
      expect(frontmatter).toContain('action: "harness_record_verification"')
    } else {
      expect(frontmatter).not.toContain('action: "harness_record_verification"')
    }
    if (agent === "verifier") expect(frontmatter).toContain('action: "harness_verify"')
    else expect(frontmatter).not.toContain('action: "harness_verify"')
  }
})

test("every declared writer has an explicit claim permission and writable resource scope", () => {
  for (const [agent, capability] of Object.entries(AGENT_CAPABILITIES)) {
    const profile = readFileSync(join(agentsDir, agent + ".md"), "utf8")
    const frontmatter = profile.split("---", 3)[1] ?? ""
    if (capability.sliceScopes.length) {
      expect(frontmatter).toContain('action: "harness_claim"')
      expect(frontmatter).toContain('action: "harness_submit_result"')
    } else {
      expect(frontmatter).not.toContain('action: "harness_claim"')
      expect(frontmatter).not.toContain('action: "harness_submit_result"')
    }
  }
})

test("unknown agents remain read-only until explicitly registered", () => {
  expect(getAgentCapability("new-agent")).toBeUndefined()
  expect(describeAgentCapability("new-agent")).toMatchObject({ registered: false, writable: false })
  expect(AGENT_CAPABILITIES.verifier.canVerify).toBe(true)
  expect(AGENT_CAPABILITIES.coder.canVerify).toBe(false)
  expect(scopedFilesForAgent("new-agent", { source_files: ["src/lib.rs"] })).toEqual([])
  expect(pathDenialForAgent("new-agent", "src/lib.rs")).toBe("unregistered_agent")
})

test("new resource categories are consumed declaratively by the relevant capability", () => {
  const filesByScope = {
    assigned_files: ["src/lib.rs"],
    builder_files: ["tests/lib.rs"],
    schema_files: ["schemas/project.schema.json"],
  }
  expect(scopedFilesForAgent("coder", filesByScope)).toEqual(["src/lib.rs"])
  expect(scopedFilesForAgent("builder", filesByScope)).toEqual(["tests/lib.rs"])
  expect(scopedFilesForAgent("root", filesByScope)).toEqual([])
})

test("central path policy preserves the role boundaries and known documentation exception", () => {
  expect(pathDenialForAgent("coder", "Cargo.toml")).toBe("cargo_manifests")
  expect(pathDenialForAgent("coder", "tests/worker_tests.rs")).toBe("test_files")
  expect(pathDenialForAgent("coder", "docs/architecture.md")).toBe("project_docs")
  expect(pathDenialForAgent("builder", "docs/architecture.md")).toBe("project_docs")
  expect(pathDenialForAgent("coder", "docs/STPA-M3-SYSCALLS.md")).toBeNull()
  expect(pathDenialForAgent("coder", "src/lib.rs")).toBeNull()
  expect(pathDenialForAgent("builder", "src/production.rs")).toBeNull()
  expect(pathDenialForAgent("coder", "secrets/.env.production")).toBe("secrets")
  expect(pathDenialForAgent("coder", ".opencode/state/slice-1.md")).toBe("harness_metadata")
  expect(pathDenialForAgent("verifier", "src/lib.rs")).toBeNull()
})

test("protected metadata is hard-denied for every agent, including root", () => {
  const targets = [
    ".git/config",
    "service.json",
    "server.env",
    "provider-keys/gproxy.key",
    ".secrets/token",
    "plugins/rust-gate.ts",
    "local-plugins/opencode-v2-lsp-support/index.js",
    "backups/agent-routing-20261205/coder.md",
  ]
  for (const target of targets) {
    for (const agent of ["root", "orchestrator", "coder", "builder", "verifier"]) {
      expect(pathDenialForAgent(agent, target)).toBe("protected_metadata")
    }
  }
  expect(protectedMetadataClass("src/lib.rs")).toBeNull()
  expect(protectedMetadataClass("docs/orchestration/plan.md")).toBeNull()
})
