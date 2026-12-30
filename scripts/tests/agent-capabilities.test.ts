import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import {
  AGENT_CAPABILITIES,
  capabilitiesForAgent,
  compileRoleSessionPermissions,
  createRoleInstance,
  describeAgentCapability,
  getAgentCapability,
  pathDenialForAgent,
  protectedMetadataClass,
  scopedFilesForAgent,
  selectProfilesForCapabilities,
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

test("two temporary role instances using the same reusable profile stay isolated to their own writable paths", () => {
  const roleA = createRoleInstance({
    role_instance_id: "assign-a:epoch-1",
    assignment_id: "assign-a",
    profile_name: "coder",
    capabilities: ["read_workspace", "edit_assigned_files"],
    writable_paths: ["src/a.rs"],
    lease_epoch: 1,
  })
  const roleB = createRoleInstance({
    role_instance_id: "assign-b:epoch-2",
    assignment_id: "assign-b",
    profile_name: "coder",
    capabilities: ["read_workspace", "edit_assigned_files"],
    writable_paths: ["src/b.rs"],
    lease_epoch: 2,
  })
  const permsA = compileRoleSessionPermissions(roleA)
  const permsB = compileRoleSessionPermissions(roleB)

  expect(permsA[0]).toEqual({ action: "*", resource: "*", effect: "deny" })
  expect(permsA).toContainEqual({ action: "subagent", resource: "*", effect: "deny" })
  expect(permsA).toContainEqual({ action: "execute", resource: "*", effect: "deny" })
  expect(permsA).toContainEqual({ action: "session.move", resource: "*", effect: "deny" })
  expect(permsA).toContainEqual({ action: "edit", resource: "src/a.rs", effect: "allow" })
  expect(permsA).not.toContainEqual({ action: "edit", resource: "src/b.rs", effect: "allow" })
  expect(permsB).toContainEqual({ action: "edit", resource: "src/b.rs", effect: "allow" })
  expect(permsB).not.toContainEqual({ action: "edit", resource: "src/a.rs", effect: "allow" })
})

test("role instances fail closed on incompatible capabilities, unregistered profiles, or denied paths", () => {
  expect(() => createRoleInstance({
    role_instance_id: "bad-1",
    assignment_id: "bad-1",
    profile_name: "explorer",
    capabilities: ["edit_assigned_files"],
    writable_paths: ["src/a.rs"],
    lease_epoch: 1,
  })).toThrow("BLOCKED:")
  expect(() => createRoleInstance({
    role_instance_id: "bad-2",
    assignment_id: "bad-2",
    profile_name: "unknown-agent",
    writable_paths: [],
    lease_epoch: 1,
  })).toThrow("BLOCKED:")
  expect(() => createRoleInstance({
    role_instance_id: "bad-3",
    assignment_id: "bad-3",
    profile_name: "coder",
    writable_paths: ["Cargo.toml"],
    lease_epoch: 1,
  })).toThrow("BLOCKED:")
  expect(capabilitiesForAgent("coder")).toContain("edit_assigned_files")
})

test("selectProfilesForCapabilities returns least-privilege matching profiles", () => {
  expect(selectProfilesForCapabilities(["read_workspace", "edit_assigned_files"])).toEqual(["coder"])
  expect(selectProfilesForCapabilities(["verify_work_packages"])).toEqual(["reviewer", "verifier"])
  expect(selectProfilesForCapabilities(["delegate_work_packages"], { excludeCoordinators: true })).toEqual([])
})

test("dispatched coder receives only approved inspection tools, exact skills, and denies dangerous actions", () => {
  const role = createRoleInstance({
    role_instance_id: "coder-align:1",
    assignment_id: "coder-align",
    profile_name: "coder",
    writable_paths: ["src/lib.rs"],
    lease_epoch: 1,
  })
  const perms = compileRoleSessionPermissions(role)
  expect(perms[0]).toEqual({ action: "*", resource: "*", effect: "deny" })
  for (const denied of ["subagent", "execute", "session.move", "shell", "grep", "ast_grep_replace"]) {
    expect(perms).toContainEqual({ action: denied, resource: "*", effect: "deny" })
  }
  for (const allowed of ["read", "lsp", "ast_grep_search", "harness_context", "harness_inspect", "harness_claim", "harness_check", "harness_submit_result"]) {
    expect(perms).toContainEqual({ action: allowed, resource: "*", effect: "allow" })
  }
  expect(perms).not.toContainEqual({ action: "glob", resource: "*", effect: "allow" })
  expect(perms).not.toContainEqual({ action: "grep", resource: "*", effect: "allow" })
  expect(perms).toContainEqual({ action: "skill", resource: "rust-impl", effect: "allow" })
  expect(perms).toContainEqual({ action: "skill", resource: "cross-target", effect: "allow" })
  expect(perms).not.toContainEqual({ action: "skill", resource: "*", effect: "allow" })
  expect(perms).not.toContainEqual({ action: "skill", resource: "rust-tdd", effect: "allow" })
  expect(perms).toContainEqual({ action: "edit", resource: "src/lib.rs", effect: "allow" })
  expect(perms).toContainEqual({ action: "write", resource: "src/lib.rs", effect: "allow" })
  expect(perms).not.toContainEqual({ action: "edit", resource: "src/other.rs", effect: "allow" })
})

test("dispatched builder receives only approved inspection tools, exact skills, and denies dangerous actions", () => {
  const role = createRoleInstance({
    role_instance_id: "builder-align:1",
    assignment_id: "builder-align",
    profile_name: "builder",
    writable_paths: ["tests/lib_tests.rs"],
    lease_epoch: 1,
  })
  const perms = compileRoleSessionPermissions(role)
  expect(perms[0]).toEqual({ action: "*", resource: "*", effect: "deny" })
  for (const denied of ["subagent", "execute", "session.move", "shell", "grep", "ast_grep_replace"]) {
    expect(perms).toContainEqual({ action: denied, resource: "*", effect: "deny" })
  }
  for (const allowed of ["read", "glob", "lsp", "ast_grep_search", "harness_context", "harness_inspect", "harness_claim", "harness_check", "harness_submit_result"]) {
    expect(perms).toContainEqual({ action: allowed, resource: "*", effect: "allow" })
  }
  for (const skill of ["rust-tdd", "bevy-tdd", "dioxus-tdd"]) {
    expect(perms).toContainEqual({ action: "skill", resource: skill, effect: "allow" })
  }
  expect(perms).not.toContainEqual({ action: "skill", resource: "*", effect: "allow" })
  expect(perms).not.toContainEqual({ action: "skill", resource: "rust-impl", effect: "allow" })
  expect(perms).toContainEqual({ action: "edit", resource: "tests/lib_tests.rs", effect: "allow" })
  expect(perms).not.toContainEqual({ action: "edit", resource: "src/lib.rs", effect: "allow" })
})

test("compileRoleSessionPermissions rejects wildcard skill grants and grants no extras to read-only roles", () => {
  const badRole = {
    schema_version: 1 as const,
    role_instance_id: "bad:1",
    assignment_id: "bad",
    profile_name: "coder",
    capabilities: ["read_workspace" as const],
    read_only_tools: [],
    approved_skills: ["*"],
    writable_paths: [],
    lease_epoch: 1,
  }
  expect(() => compileRoleSessionPermissions(badRole)).toThrow("BLOCKED: wildcard or empty skill grant")

  const reviewer = createRoleInstance({
    role_instance_id: "rev:1",
    assignment_id: "rev",
    profile_name: "reviewer",
    writable_paths: [],
    lease_epoch: 1,
  })
  const revPerms = compileRoleSessionPermissions(reviewer)
  expect(revPerms.some((r) => r.action === "skill" && r.effect === "allow")).toBe(false)
  expect(revPerms.some((r) => r.action === "edit" && r.effect === "allow")).toBe(false)
  expect(revPerms.some((r) => r.action === "shell" && r.effect === "allow")).toBe(false)
  expect(revPerms.some((r) => r.action === "harness_check" && r.effect === "allow")).toBe(false)
  expect(revPerms).toContainEqual({ action: "harness_record_verification", resource: "*", effect: "allow" })
})
