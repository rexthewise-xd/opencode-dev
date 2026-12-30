import { expect, test } from "bun:test"
import { copyFile, mkdtemp, mkdir, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { spawnSync } from "node:child_process"
import HarnessTools, { createHarnessToolHooks, createV2SessionAdapter, discoverAgentProfiles, runGuardCanary } from "../../plugins/harness-tools"
import { applyWorkerEvent, emptyWorkerRegistry } from "../../lib/worker-registry-core"
import { writeWorkerRegistry } from "../../lib/worker-registry-store"
import { readWorktreeRegistry } from "../../lib/worktree-manager"
import { executeGuardedControl } from "../../lib/operational-visibility"

const repoRoot = resolve(import.meta.dir, "../..")

async function setupPortableConfigDir(): Promise<string> {
  const cfg = await mkdtemp(join(tmpdir(), "harness-cfg-"))
  await mkdir(join(cfg, "agents"), { recursive: true })
  const agentFiles = await readdir(join(repoRoot, "agents"))
  for (const name of agentFiles) {
    if (name.endsWith(".md") && !name.includes(".bak")) {
      await copyFile(join(repoRoot, "agents", name), join(cfg, "agents", name))
    }
  }
  await writeFile(join(cfg, "opencode.json"), JSON.stringify({ permissions: [] }))
  await symlink(join(repoRoot, "plugins"), join(cfg, "plugins"))
  await symlink(join(repoRoot, "scripts"), join(cfg, "scripts"))
  return cfg
}

async function setupAgent(agent: string) {
  const root = await mkdtemp(join(tmpdir(), "harness-tools-"))
  const configDirectory = await setupPortableConfigDir()
  if (agent === "reviewer" || agent === "verifier") {
    const initialized = spawnSync("git", ["init", "-q"], { cwd: root, encoding: "utf8" })
    if (initialized.status !== 0) throw new Error(initialized.stderr || "git init failed in test fixture")
  }
  await mkdir(join(root, ".opencode", "state"), { recursive: true })
  await mkdir(join(root, "src"), { recursive: true })
  await writeFile(join(root, "src", "one.rs"), "one\ntwo\n")
  await writeFile(join(root, "src", "two.rs"), "three\nfour\n")
  await writeFile(join(root, ".opencode", "state", "slice-01.md"), [
    "---",
    "active: true",
    "status: active",
    "slice_id: slice-01",
    "assigned_files:",
    "  - src/one.rs",
    "  - src/two.rs",
    "builder_files:",
    "  - tests/one.rs",
    "---",
    "# Slice 01",
  ].join("\n"))
  await writeWorkerRegistry(join(root, ".opencode", "state", "worker-registry.json"), emptyWorkerRegistry())
  const hooks: any = await createHarnessToolHooks({ directory: root, worktree: root } as any, { configDirectory })
  const context = { agent, sessionID: agent + "-session", messageID: "message-1", directory: root, worktree: root, abort: new AbortController().signal, metadata() {}, async ask() {} }
  return {
    root,
    configDirectory,
    hooks,
    context,
    cleanup: async () => {
      await rm(root, { recursive: true, force: true })
      await rm(configDirectory, { recursive: true, force: true })
    },
  }
}

async function registerAssignment(env: Awaited<ReturnType<typeof setupAgent>>, assignmentID: string, targetAgent: string, files: string[]) {
  const orchestratorTools: any = await createHarnessToolHooks({ directory: env.root, worktree: env.root } as any, { configDirectory: env.configDirectory })
  const context = { ...env.context, agent: "orchestrator", sessionID: "orchestrator-session" }
  return orchestratorTools.tool.harness_validate_assignment.execute({
    assignment_id: assignmentID,
    target_agent: targetAgent,
    objective: "Exercise exact persisted task authorization.",
    slice_id: "slice-01",
    input_paths: [],
    writable_paths: files,
    expected_outputs: ["Updated assigned files"],
    acceptance_criteria: ["Only the registered paths are modified", "Relevant checks pass"],
    verification_agent: "verifier",
  }, context)
}

test("harness_context returns capabilities without dumping every role-scoped path", async () => {
  const env = await setupAgent("coder")
  try {
    const result = await env.hooks.tool.harness_context.execute({}, env.context)
    expect(result).toContain('"registered": true')
    expect(result).toContain('"slice_scopes": [\n      "assigned_files"')
    expect(result).toContain('"exact_task_paths"')
    expect(result).toContain("resource_counts")
    expect(result).toContain('"declared_permissions"')
    expect(result).toContain('"available_agents"')
    expect(result).not.toContain('"agent_catalog"')
    const context = JSON.parse(result)
    expect(context.declared_permissions.profile.actions.shell.allow).toContain("cargo nextest* --locked*")
    expect(context.declared_permissions.profile.actions.shell.allow).not.toContain("cargo fmt*")
    expect(result).not.toContain("src/one.rs")
    expect(result).not.toContain("src/two.rs")
    expect(result).toContain("harness_claim")
  } finally {
    await env.cleanup()
  }
})

test("the full agent capability catalog is returned only when explicitly requested", async () => {
  const env = await setupAgent("orchestrator")
  try {
    const compact = await env.hooks.tool.harness_context.execute({}, env.context)
    expect(compact).not.toContain('"agent_catalog"')
    const expanded = JSON.parse(await env.hooks.tool.harness_context.execute({ include_catalog: true }, env.context))
    expect(expanded.agent_catalog.coder.slice_scopes).toEqual(["assigned_files"])
    expect(expanded.agent_catalog.builder.slice_scopes).toContain("builder_files")
  } finally {
    await env.cleanup()
  }
})

test("Orchestrator can inspect exact command rules for target agents before dispatch", async () => {
  const env = await setupAgent("orchestrator")
  try {
    const coder = JSON.parse(await env.hooks.tool.harness_context.execute({ target_agent: "coder" }, env.context))
    expect(coder.agent.agent).toBe("coder")
    expect(coder.declared_permissions.profile.actions.shell.allow).toContain("cargo nextest* --locked*")
    expect(coder.declared_permissions.profile.actions.shell.allow).not.toContain("cargo fmt*")

    const builder = JSON.parse(await env.hooks.tool.harness_context.execute({ target_agent: "builder" }, env.context))
    expect(builder.agent.agent).toBe("builder")
    expect(builder.declared_permissions.profile.actions.shell.allow).toContain("cargo fmt*")
    expect(builder.declared_permissions.profile.actions.shell.allow).toContain("cargo nextest* --no-run* --locked*")
  } finally {
    await env.cleanup()
  }
})

test("non-delegating agents cannot inspect another role's permission profile", async () => {
  const env = await setupAgent("explorer")
  try {
    await expect(env.hooks.tool.harness_context.execute({ target_agent: "coder" }, env.context))
      .rejects.toThrow("only Root or Orchestrator")
  } finally {
    await env.cleanup()
  }
})

test("harness_inspect batches file metadata and reports wc-compatible newline counts", async () => {
  const env = await setupAgent("explorer")
  try {
    const result = await env.hooks.tool.harness_inspect.execute({ operation: "file_info", paths: ["src/one.rs", "src/two.rs", "missing.rs"] }, env.context)
    expect(result).toContain('"line_count": 2')
    expect(result).toContain('"exists": false')
    expect(result).toContain('"size_bytes"')
    await expect(env.hooks.tool.harness_inspect.execute({ operation: "git_status" }, env.context))
      .rejects.toThrow("not authorized")
  } finally {
    await env.cleanup()
  }
})

test("harness_inspect only exposes Git operations to declared reviewer/verifier roles", async () => {
  const env = await setupAgent("reviewer")
  try {
    const result = await env.hooks.tool.harness_inspect.execute({ operation: "git_status" }, env.context)
    expect(result).toContain('"operation": "git_status"')
  } finally {
    await env.cleanup()
  }
})

test("harness_claim atomically reserves a worker's exact task subset", async () => {
  const env = await setupAgent("coder")
  try {
    await registerAssignment(env, "task-17", "coder", ["src/one.rs"])
    const result = await env.hooks.tool.harness_claim.execute({
      slice_id: "slice-01",
      files: ["src/one.rs"],
      assignment_id: "task-17",
    }, env.context)
    expect(result).toContain('"status": "claimed"')
    expect(result).toContain('"assignment_id": "task-17"')
    const registry = JSON.parse(await readFile(join(env.root, ".opencode", "state", "worker-registry.json"), "utf8"))
    expect(registry.workers[0].owned_files).toEqual(["src/one.rs"])
    expect(registry.workers[0].owned_files).not.toContain("src/two.rs")
    expect(registry.assignments[0]).toMatchObject({
      assignment_id: "task-17",
      status: "claimed",
      claimed_session_id: env.context.sessionID,
      writable_paths: ["src/one.rs"],
    })
  } finally {
    await env.cleanup()
  }
})

test("harness_claim requires the registered package, exact files, correct slice and unique claiming session", async () => {
  const env = await setupAgent("coder")
  try {
    await expect(registerAssignment(env, "task-out-of-scope", "coder", ["tests/one.rs"]))
      .rejects.toThrow("central path policy")
    await registerAssignment(env, "task-first", "coder", ["src/one.rs"])
    await expect(env.hooks.tool.harness_claim.execute({
      slice_id: "slice-02", files: ["src/one.rs"], assignment_id: "task-first",
    }, env.context)).rejects.toThrow("slice mismatch")

    await expect(env.hooks.tool.harness_claim.execute({
      slice_id: "slice-01", files: ["src/one.rs", "src/two.rs"], assignment_id: "task-first",
    }, env.context)).rejects.toThrow("do not exactly match")

    await env.hooks.tool.harness_claim.execute({
      slice_id: "slice-01", files: ["src/one.rs"], assignment_id: "task-first",
    }, env.context)
    const second = { ...env.context, sessionID: "coder-second" }
    await expect(env.hooks.tool.harness_claim.execute({
      slice_id: "slice-01", files: ["src/one.rs"], assignment_id: "task-first",
    }, second)).rejects.toThrow("already claimed by session")
  } finally {
    await env.cleanup()
  }
})

test("harness_claim does not silently recreate a missing registry", async () => {
  const env = await setupAgent("coder")
  try {
    const path = join(env.root, ".opencode", "state", "worker-registry.json")
    await rm(path, { force: true })
    await expect(env.hooks.tool.harness_claim.execute({ slice_id: "slice-01", files: ["src/one.rs"], assignment_id: "task-missing-registry" }, env.context))
      .rejects.toThrow()
  } finally {
    await env.cleanup()
  }
})
test("harness_validate_assignment preflights exact role scopes, inputs, outputs and verifier", async () => {
  const env = await setupAgent("orchestrator")
  try {
    const result = JSON.parse(await env.hooks.tool.harness_validate_assignment.execute({
      assignment_id: "task-preflight-001",
      target_agent: "coder",
      objective: "Implement the requested adapter behavior.",
      slice_id: "slice-01",
      input_paths: ["src/one.rs"],
      writable_paths: ["src/two.rs"],
      expected_outputs: ["Updated adapter implementation"],
      acceptance_criteria: ["Existing behavior remains compatible", "All declared tests pass"],
      verification_agent: "verifier",
    }, env.context))
    expect(result.status).toBe("ready_for_dispatch")
    expect(result.writable_paths).toEqual(["src/two.rs"])
    expect(result.verification_agent).toBe("verifier")
    expect(result.target_environment.capability.agent).toBe("coder")
    expect(result.target_environment.permissions.profile_rules.shell.allow).toContain("cargo nextest* --locked*")
    expect(result.target_environment.permissions.profile_rules.shell.allow).not.toContain("cargo fmt*")
    expect(result.target_environment.permissions.profile_rules.harness_claim.allow).toContain("*")
    expect(result.target_environment.permissions.profile_rules.harness_submit_result.allow).toContain("*")
    expect(result.registration_status).toBe("ready")
    expect(result.note).toContain("Files are not yet worker-owned")
    const registry = JSON.parse(await readFile(join(env.root, ".opencode", "state", "worker-registry.json"), "utf8"))
    expect(registry.workers).toHaveLength(0)
    expect(registry.assignments).toHaveLength(1)
    expect(registry.assignments[0]).toMatchObject({
      assignment_id: "task-preflight-001",
      status: "ready",
      writable_paths: ["src/two.rs"],
    })
  } finally {
    await env.cleanup()
  }
})

test("harness_validate_assignment rejects bad roles, paths, inputs and missing verification contract", async () => {
  const env = await setupAgent("orchestrator")
  const base = {
    assignment_id: "task-preflight-002",
    target_agent: "coder",
    objective: "Implement a bounded task.",
    slice_id: "slice-01",
    input_paths: ["src/one.rs"],
    writable_paths: ["src/two.rs"],
    expected_outputs: ["Updated file"],
    acceptance_criteria: ["Tests pass"],
    verification_agent: "verifier",
  }
  try {
    await expect(env.hooks.tool.harness_validate_assignment.execute({ ...base, target_agent: "unknown" }, env.context))
      .rejects.toThrow("not registered")
    await expect(env.hooks.tool.harness_validate_assignment.execute({ ...base, writable_paths: ["tests/one.rs"] }, env.context))
      .rejects.toThrow("central path policy")
    await expect(env.hooks.tool.harness_validate_assignment.execute({ ...base, writable_paths: ["Cargo.toml"] }, env.context))
      .rejects.toThrow("central path policy")
    await expect(env.hooks.tool.harness_validate_assignment.execute({ ...base, input_paths: ["missing.rs"] }, env.context))
      .rejects.toThrow("does not exist")
    await expect(env.hooks.tool.harness_validate_assignment.execute({ ...base, verification_agent: "explorer" }, env.context))
      .rejects.toThrow("not declared as a verifier or reviewer")
  } finally {
    await env.cleanup()
  }
})

test("harness_validate_assignment is available only to Root and Orchestrator", async () => {
  const env = await setupAgent("coder")
  try {
    await expect(env.hooks.tool.harness_validate_assignment.execute({
      assignment_id: "task-preflight-003",
      target_agent: "builder",
      objective: "Test tool restriction.",
      slice_id: "slice-01",
      writable_paths: ["tests/one.rs"],
      expected_outputs: ["Test"],
      acceptance_criteria: ["Pass"],
      verification_agent: "verifier",
    }, env.context)).rejects.toThrow("only Root or Orchestrator")
  } finally {
    await env.cleanup()
  }
})
test("successful worker completion requires assigned verifier PASS before releasing paths", async () => {
  const env = await setupAgent("coder")
  try {
    await registerAssignment(env, "task-verify-tool", "coder", ["src/one.rs"])
    await env.hooks.tool.harness_claim.execute({
      slice_id: "slice-01",
      files: ["src/one.rs"],
      assignment_id: "task-verify-tool",
    }, env.context)
    const submitted = JSON.parse(await env.hooks.tool.harness_submit_result.execute({
      assignment_id: "task-verify-tool",
      summary: "Implemented the assigned source change.",
      changed_paths: ["src/one.rs"],
      decisions: ["Preserved the existing interface."],
      blockers: [],
      checks_run: ["cargo nextest: pass"],
    }, env.context))
    expect(submitted.result_persisted).toBe(true)

    const registryFile = join(env.root, ".opencode", "state", "worker-registry.json")
    let registry = JSON.parse(await readFile(registryFile, "utf8"))
    registry = applyWorkerEvent(registry, {
      type: "session.text.ended",
      data: { sessionID: env.context.sessionID, assistantMessageID: "test-final", text: "Completed." },
    }, null)
    registry = applyWorkerEvent(registry, {
      type: "session.step.ended",
      data: { sessionID: env.context.sessionID, assistantMessageID: "test-final", finish: "stop" },
    }, null)
    const completed = applyWorkerEvent(registry, {
      type: "session.execution.succeeded",
      data: { sessionID: env.context.sessionID },
    }, null)
    await writeWorkerRegistry(registryFile, completed)
    expect(completed.assignments[0].status).toBe("ready_for_verification")

    const { addTasks, attachSession, awaitVerification, emptyScheduler, schedule } = await import("../../lib/scheduler-core")
    const { writeScheduler } = await import("../../lib/scheduler-store")
    const sched = addTasks(emptyScheduler(), [{ task_id: "task-verify-tool", depends_on: [], role: "worker", slots: 1, priority: 0 }])
    schedule(sched)
    attachSession(sched, "task-verify-tool", 1, env.context.sessionID)
    awaitVerification(sched, "task-verify-tool", 1)
    await writeScheduler(join(env.root, ".opencode", "state", "scheduler.json"), sched)

    const verifierTools: any = await createHarnessToolHooks({ directory: env.root, worktree: env.root } as any, { configDirectory: env.configDirectory })
    const verifierContext = {
      ...env.context,
      agent: "verifier",
      sessionID: "verifier-session",
    }
    const result = JSON.parse(await verifierTools.tool.harness_record_verification.execute({
      assignment_id: "task-verify-tool",
      expected_worker_session_id: env.context.sessionID,
      expected_lease_epoch: 1,
      outcome: "pass",
      evidence: ["cargo nextest: 120 passed", "cargo clippy: clean"],
    }, verifierContext))
    expect(result.status).toBe("completed")
    expect(result.resources_released).toBe(true)
    const finalRegistry = JSON.parse(await readFile(registryFile, "utf8"))
    expect(finalRegistry.assignments[0].verified_by).toBe("verifier-session")
    expect(finalRegistry.assignments[0].verification_outcome).toBe("pass")
  } finally {
    await env.cleanup()
  }
})

test("verification FAIL remains blocked; Root/Orchestrator must close with an explicit reason", async () => {
  const env = await setupAgent("coder")
  try {
    await registerAssignment(env, "task-verify-fail-tool", "coder", ["src/two.rs"])
    await env.hooks.tool.harness_claim.execute({
      slice_id: "slice-01",
      files: ["src/two.rs"],
      assignment_id: "task-verify-fail-tool",
    }, env.context)
    await env.hooks.tool.harness_submit_result.execute({
      assignment_id: "task-verify-fail-tool",
      summary: "Added the assigned test fixture.",
      changed_paths: ["src/two.rs"],
      decisions: [],
      blockers: [],
      checks_run: ["focused check: pass"],
    }, env.context)

    const registryFile = join(env.root, ".opencode", "state", "worker-registry.json")
    let registry = JSON.parse(await readFile(registryFile, "utf8"))
    registry = applyWorkerEvent(registry, {
      type: "session.text.ended",
      data: { sessionID: env.context.sessionID, assistantMessageID: "test-final", text: "Completed." },
    }, null)
    registry = applyWorkerEvent(registry, {
      type: "session.step.ended",
      data: { sessionID: env.context.sessionID, assistantMessageID: "test-final", finish: "stop" },
    }, null)
    const completed = applyWorkerEvent(registry, {
      type: "session.execution.succeeded",
      data: { sessionID: env.context.sessionID },
    }, null)
    await writeWorkerRegistry(registryFile, completed)

    const { addTasks, attachSession, awaitVerification, emptyScheduler, schedule } = await import("../../lib/scheduler-core")
    const { writeScheduler } = await import("../../lib/scheduler-store")
    const sched = addTasks(emptyScheduler(), [{ task_id: "task-verify-fail-tool", depends_on: [], role: "worker", slots: 1, priority: 0 }])
    schedule(sched)
    attachSession(sched, "task-verify-fail-tool", 1, env.context.sessionID)
    awaitVerification(sched, "task-verify-fail-tool", 1)
    await writeScheduler(join(env.root, ".opencode", "state", "scheduler.json"), sched)

    const verifierTools: any = await createHarnessToolHooks({ directory: env.root, worktree: env.root } as any, { configDirectory: env.configDirectory })
    const verifierContext = { ...env.context, agent: "verifier", sessionID: "verifier-session" }
    const result = JSON.parse(await verifierTools.tool.harness_record_verification.execute({
      assignment_id: "task-verify-fail-tool",
      expected_worker_session_id: env.context.sessionID,
      expected_lease_epoch: 1,
      outcome: "fail",
      evidence: ["cargo nextest: one failing assertion"],
    }, verifierContext))
    expect(result.status).toBe("blocked")
    expect(result.resources_released).toBe(false)

    const orchestratorTools: any = await createHarnessToolHooks({ directory: env.root, worktree: env.root } as any)
    const orchestratorContext = { ...env.context, agent: "orchestrator", sessionID: "orchestrator-session" }
    const closed = JSON.parse(await orchestratorTools.tool.harness_close_assignment.execute({
      assignment_id: "task-verify-fail-tool",
      reason: "Partial implementation was recorded and a new, narrower assignment will be created.",
    }, orchestratorContext))
    expect(closed.status).toBe("abandoned")
    expect(closed.resources_released).toBe(true)
  } finally {
    await env.cleanup()
  }
})

test("unassigned verifier and non-coordinator cannot close work packages", async () => {
  const env = await setupAgent("explorer")
  try {
    await expect(env.hooks.tool.harness_record_verification.execute({
      assignment_id: "missing",
      expected_worker_session_id: "coder-1",
      expected_lease_epoch: 1,
      outcome: "pass",
      evidence: ["not allowed"],
    }, env.context)).rejects.toThrow("only a registered Verifier or Reviewer")

    await expect(env.hooks.tool.harness_close_assignment.execute({
      assignment_id: "missing",
      reason: "not allowed",
    }, env.context)).rejects.toThrow("only Root or Orchestrator")
  } finally {
    await env.cleanup()
  }
})
test("harness_submit_result rejects a different session and paths outside the assignment", async () => {
  const env = await setupAgent("coder")
  try {
    await registerAssignment(env, "task-result-tool", "coder", ["src/one.rs"])
    await env.hooks.tool.harness_claim.execute({
      slice_id: "slice-01",
      files: ["src/one.rs"],
      assignment_id: "task-result-tool",
    }, env.context)
    const otherSession = { ...env.context, sessionID: "coder-other-session" }
    await expect(env.hooks.tool.harness_submit_result.execute({
      assignment_id: "task-result-tool",
      summary: "Attempted forged result.",
      changed_paths: ["src/one.rs"],
    }, otherSession)).rejects.toThrow("identity does not match")
    await expect(env.hooks.tool.harness_submit_result.execute({
      assignment_id: "task-result-tool",
      summary: "Attempted out-of-scope result.",
      changed_paths: ["src/two.rs"],
    }, env.context)).rejects.toThrow("inside the exact registered writable_paths")
  } finally {
    await env.cleanup()
  }
})

test("harness_transition_slice pauses and resumes only through guarded lifecycle updates", async () => {
  const env = await setupAgent("orchestrator")
  try {
    const paused = JSON.parse(await env.hooks.tool.harness_transition_slice.execute({
      slice_id: "slice-01",
      status: "paused",
      reason: "The current workstream is intentionally paused.",
    }, env.context))
    expect(paused.status).toBe("paused")
    let state = await readFile(join(env.root, ".opencode", "state", "slice-01.md"), "utf8")
    expect(state).toContain("active: false")
    expect(state).toContain("status: paused")
    expect(state).toContain("## Lifecycle History")

    const resumed = JSON.parse(await env.hooks.tool.harness_transition_slice.execute({
      slice_id: "slice-01",
      status: "active",
      reason: "The workstream is ready to resume.",
    }, env.context))
    expect(resumed.status).toBe("active")
    state = await readFile(join(env.root, ".opencode", "state", "slice-01.md"), "utf8")
    expect(state).toContain("active: true")
    expect(state).toContain("status: active")
    expect(state.match(/## Lifecycle History/g)).toHaveLength(1)
    expect(state).toContain("paused -> active")
  } finally {
    await env.cleanup()
  }
})

test("harness_transition_slice refuses to deactivate a slice with active workers or reserved assignments", async () => {
  const env = await setupAgent("orchestrator")
  try {
    const registryFile = join(env.root, ".opencode", "state", "worker-registry.json")
    let registry = applyWorkerEvent(JSON.parse(await readFile(registryFile, "utf8")), {
      type: "session.step.started",
      data: { sessionID: "coder-active", agent: "coder" },
    }, {
      sliceId: "slice-01",
      filesByScope: { assigned_files: ["src/one.rs"], builder_files: ["tests/one.rs"] },
    })
    await writeWorkerRegistry(registryFile, registry)
    await expect(env.hooks.tool.harness_transition_slice.execute({
      slice_id: "slice-01",
      status: "paused",
      reason: "Attempted pause while a worker is active.",
    }, env.context)).rejects.toThrow("worker sessions are active")

    registry = emptyWorkerRegistry()
    await writeWorkerRegistry(registryFile, registry)
    await registerAssignment(env, "task-holds-slice", "coder", ["src/one.rs"])
    await expect(env.hooks.tool.harness_transition_slice.execute({
      slice_id: "slice-01",
      status: "paused",
      reason: "Attempted pause while a package reservation exists.",
    }, env.context)).rejects.toThrow("work packages hold file reservations")

    const state = await readFile(join(env.root, ".opencode", "state", "slice-01.md"), "utf8")
    expect(state).toContain("active: true")
    expect(state).toContain("status: active")
  } finally {
    await env.cleanup()
  }
})

test("harness_transition_slice refuses a second active slice and non-coordinator callers", async () => {
  const env = await setupAgent("orchestrator")
  try {
    await env.hooks.tool.harness_transition_slice.execute({
      slice_id: "slice-01",
      status: "paused",
      reason: "Prepare to test single-active-slice enforcement.",
    }, env.context)
    await writeFile(join(env.root, ".opencode", "state", "slice-02.md"), [
      "---", "active: true", "status: active", "slice_id: slice-02",
      "assigned_files:", "  - src/one.rs", "---", "# Slice 02",
    ].join("\n"))
    await expect(env.hooks.tool.harness_transition_slice.execute({
      slice_id: "slice-01",
      status: "active",
      reason: "Attempted overlapping active slices.",
    }, env.context)).rejects.toThrow("slice-02 is already active")

    const coderTools: any = await createHarnessToolHooks({ directory: env.root, worktree: env.root } as any)
    await expect(coderTools.tool.harness_transition_slice.execute({
      slice_id: "slice-01",
      status: "active",
      reason: "Unauthorized attempt.",
    }, { ...env.context, agent: "coder" })).rejects.toThrow("only Root or Orchestrator")
  } finally {
    await env.cleanup()
  }
})

test("harness_verify runs the standard offline package pipeline and persists evidence", async () => {
  const env = await setupAgent("verifier")
  const bin = join(env.root, "bin")
  await mkdir(bin)
  await writeFile(join(env.root, "Cargo.toml"), "[workspace]\nmembers = []\n")
  const log = join(env.root, "verify-commands.log")
  const oldPath = process.env.PATH
  const oldLog = process.env.VERIFY_LOG
  process.env.PATH = bin + ":" + (oldPath ?? "")
  process.env.VERIFY_LOG = log
  await writeFile(join(bin, "cargo"), [
    "#!/bin/sh",
    "printf '%s\\n' \"$*\" >> \"$VERIFY_LOG\"",
    "exit 0",
  ].join("\n"))
  await import("node:fs/promises").then(({ chmod }) => chmod(join(bin, "cargo"), 0o755))
  try {
    const result = JSON.parse(await env.hooks.tool.harness_verify.execute({
      package_name: "core",
    }, env.context))
    expect(result.status).toBe("passed")
    expect(result.package_scope).toBe("core")
    expect(result.offline).toBe(true)
    expect(result.serialized).toBe(true)
    expect(result.report).toContain("Compile/test scope: core")
    const commands = await readFile(log, "utf8")
    expect(commands).toContain("fmt --package core -- --check")
    expect(commands).toContain("clippy --package core --lib --bins --locked --offline -- -D warnings")
    expect(commands).toContain("nextest run --package core --locked --offline")
    const evidence = await readFile(join(env.root, ".opencode", "state", "last-verify.txt"), "utf8")
    expect(evidence).toContain("# Workspace Verification: PASS")
  } finally {
    if (oldPath === undefined) delete process.env.PATH
    else process.env.PATH = oldPath
    if (oldLog === undefined) delete process.env.VERIFY_LOG
    else process.env.VERIFY_LOG = oldLog
    await env.cleanup()
  }
})

test("harness_verify is unavailable to non-Verifier roles", async () => {
  const env = await setupAgent("reviewer")
  try {
    await expect(env.hooks.tool.harness_verify.execute({}, env.context))
      .rejects.toThrow("reserved for the Verifier role")
  } finally {
    await env.cleanup()
  }
})

test("harness_dispatch_assignment creates a child session and uses the configured agent without model overrides", async () => {
  const env = await setupAgent("orchestrator")
  const calls: any[] = []
  try {
    await registerAssignment(env, "task-dispatch-tool", "coder", ["src/one.rs"])
    const client = {
      session: {
        create: async (args: any) => {
          calls.push({ method: "create", args })
          return { data: { id: "child-session-001" } }
        },
        promptAsync: async (args: any) => {
          calls.push({ method: "promptAsync", args })
          return { data: undefined }
        },
      },
    }
    const plugin: any = await createHarnessToolHooks({
      directory: env.root,
      worktree: env.root,
      client,
    } as any, { configDirectory: env.configDirectory })
    const result = JSON.parse(await plugin.tool.harness_dispatch_assignment.execute({
      assignment_id: "task-dispatch-tool",
    }, env.context))
    expect(result.status).toBe("dispatched")
    expect(result.target_agent).toBe("coder")
    expect(result.session_id).toBe("child-session-001")
    expect(result.model_override).toBeNull()
    expect(calls.map((entry) => entry.method)).toEqual(["create", "promptAsync"])
    expect(calls[0].args.body.parentID).toBe(env.context.sessionID)
    expect(calls[0].args.body.agent).toBe("coder")
    expect(calls[0].args.body).not.toHaveProperty("model")
    expect(calls[0].args.body.permissions).toEqual(expect.arrayContaining([
      { action: "*", resource: "*", effect: "deny" },
      { action: "subagent", resource: "*", effect: "deny" },
      { action: "execute", resource: "*", effect: "deny" },
      { action: "session.move", resource: "*", effect: "deny" },
      { action: "edit", resource: "src/one.rs", effect: "allow" },
      { action: "write", resource: "src/one.rs", effect: "allow" },
    ]))
    expect(calls[1].args.body.agent).toBe("coder")
    expect(calls[1].args.body).not.toHaveProperty("model")
    const handoff = calls[1].args.body.parts[0].text
    expect(handoff).toContain("task-dispatch-tool")
    expect(handoff).toContain("src/one.rs")
    expect(handoff).toContain('"assignment_id": "task-dispatch-tool"')
    expect(handoff).toContain('"slice_id": "slice-01"')
    expect(handoff).toContain('"files": [')
    expect(handoff).toContain("harness_submit_result using these argument names: assignment_id, summary, changed_paths, decisions, blockers, checks_run")
    expect(handoff).toContain("A text-only summary is not a substitute for harness_claim or harness_submit_result")
    expect(handoff).not.toContain("DECLARED PERMISSION RULES:")
    expect(handoff.length).toBeLessThan(6_000)
    const registry = JSON.parse(await readFile(join(env.root, ".opencode", "state", "worker-registry.json"), "utf8"))
    expect(registry.assignments[0]).toMatchObject({
      status: "dispatched",
      dispatch_session_id: "child-session-001",
      claimed_session_id: null,
    })
    // The scheduler admitted the task, granted a slot and kept the attempt
    // running for the live child session (the slot is released on terminal state).
    const scheduler = JSON.parse(await readFile(join(env.root, ".opencode", "state", "scheduler.json"), "utf8"))
    const task = scheduler.tasks.find((entry: any) => entry.task_id === "task-dispatch-tool")
    expect(task?.status).toBe("running")
    expect(task?.active_attempt?.session_id).toBe("child-session-001")
    expect(scheduler.decisions.some((decision: any) => decision.kind === "schedule" && decision.task_id === "task-dispatch-tool")).toBe(true)
  } finally {
    await env.cleanup()
  }
})

test("harness_dispatch_assignment blocks and aborts a child when asynchronous prompt submission fails", async () => {
  const env = await setupAgent("orchestrator")
  const calls: string[] = []
  try {
    await registerAssignment(env, "task-dispatch-error", "coder", ["src/one.rs"])
    const client = {
      session: {
        create: async () => ({ data: { id: "child-session-error" } }),
        promptAsync: async () => ({ error: "simulated prompt transport failure" }),
        abort: async () => { calls.push("abort"); return { data: undefined } },
      },
    }
    const plugin: any = await createHarnessToolHooks({ directory: env.root, worktree: env.root, client } as any, { configDirectory: env.configDirectory })
    const result = JSON.parse(await plugin.tool.harness_dispatch_assignment.execute({
      assignment_id: "task-dispatch-error",
    }, env.context))
    expect(result.status).toBe("blocked")
    expect(result.dispatch_error).toContain("simulated prompt transport failure")
    expect(result.abort).toBe("abort requested")
    expect(calls).toEqual(["abort"])
    const registry = JSON.parse(await readFile(join(env.root, ".opencode", "state", "worker-registry.json"), "utf8"))
    expect(registry.assignments[0].status).toBe("blocked")
    // The scheduler stops the attempt when prompt delivery fails.
    const scheduler = JSON.parse(await readFile(join(env.root, ".opencode", "state", "scheduler.json"), "utf8"))
    expect(scheduler.tasks.find((task: any) => task.task_id === "task-dispatch-error")?.status).toBe("running")
    expect(scheduler.tasks.find((task: any) => task.task_id === "task-dispatch-error")?.active_attempt?.stop_requested_at).toBeTruthy()
    expect(scheduler.tasks.find((task: any) => task.task_id === "task-dispatch-error")?.active_attempt?.stop_disposition).toBe("blocked")
    expect(result.pending_stop).toBe(true)
  } finally {
    await env.cleanup()
  }
})

test("delayed or rejected abort retains scheduler slot and blocks replacement task dispatch", async () => {
  const env = await setupAgent("orchestrator")
  const { writeScheduler, readScheduler } = await import("../../lib/scheduler-store")
  const { emptyScheduler, runningSlots } = await import("../../lib/scheduler-core")
  let abortStarted = false
  let releaseAbort!: () => void
  const abortGate = new Promise<void>((resolveGate) => { releaseAbort = resolveGate })
  try {
    await registerAssignment(env, "task-abort-1", "coder", ["src/one.rs"])
    await registerAssignment(env, "task-abort-2", "coder", ["src/two.rs"])
    // 3 slots: 1 verifier, 1 recovery reserved => exactly 1 worker slot.
    await writeScheduler(join(env.root, ".opencode", "state", "scheduler.json"), emptyScheduler({ total_slots: 3, reserved: { coordinator: 0, verifier: 1, recovery: 1 } }))
    const client = {
      session: {
        create: async (args: any) => ({ data: { id: args.body.title.includes("task-abort-1") ? "child-abort-1" : "child-abort-2" } }),
        promptAsync: async (args: any) => args.path.id === "child-abort-1" ? { error: "simulated timeout" } : { data: undefined },
        abort: async () => {
          abortStarted = true
          await abortGate
          throw new Error("abort rejected: no acknowledgement")
        },
        delete: async () => ({ data: undefined }),
      },
    }
    const plugin: any = await createHarnessToolHooks({ directory: env.root, worktree: env.root, client } as any, { configDirectory: env.configDirectory })
    const dispatch1 = plugin.tool.harness_dispatch_assignment.execute({ assignment_id: "task-abort-1" }, env.context)
    while (!abortStarted) await new Promise((r) => setTimeout(r, 5))

    // While abort is pending, slot must remain occupied and task-abort-2 must be refused.
    const during = await readScheduler(join(env.root, ".opencode", "state", "scheduler.json"))
    expect(runningSlots(during).total).toBe(1)
    await expect(plugin.tool.harness_dispatch_assignment.execute({ assignment_id: "task-abort-2" }, env.context)).rejects.toThrow("no execution slot available")

    // After abort rejects, slot MUST still remain occupied.
    releaseAbort()
    const result1 = JSON.parse(await dispatch1)
    expect(result1.pending_stop).toBe(true)
    expect(result1.abort).toContain("abort failed")
    const after = await readScheduler(join(env.root, ".opencode", "state", "scheduler.json"))
    expect(runningSlots(after).total).toBe(1)
    expect(after.tasks.find((t: any) => t.task_id === "task-abort-1")?.active_attempt?.stop_requested_at).toBeTruthy()
  } finally {
    await env.cleanup()
  }
})

test("harness_doctor validates profile tools, plugin sources, registry v3 and slice state", async () => {
  const env = await setupAgent("orchestrator")
  try {
    const result = JSON.parse(await env.hooks.tool.harness_doctor.execute({}, env.context))
    expect(result.status).toBe("ready")
    expect(result.summary.agents_checked).toBe(8)
    expect(result.summary.agents_registered).toBe(8)
    expect(result.summary.unregistered_agents).toEqual([])
    expect(result.checks.find((check: any) => check.name === "agent-discovery")?.ok).toBe(true)
    expect(result.summary.plugins_checked).toBe(4)
    expect(result.summary.registry_version).toBe(3)
    expect(result.summary.active_slices).toEqual(["slice-01"])
    expect(result.issues).toEqual([])
    expect(result.runtime_activation).toContain("not_verified")
  } finally {
    await env.cleanup()
  }
})

test("harness_doctor is restricted to Root and Orchestrator", async () => {
  const env = await setupAgent("coder")
  try {
    await expect(env.hooks.tool.harness_doctor.execute({}, env.context))
      .rejects.toThrow("only Root or Orchestrator")
  } finally {
    await env.cleanup()
  }
})

test("harness_dispatch_assignment refuses a target profile missing required tools before creating a child", async () => {
  const env = await setupAgent("orchestrator")
  const configRoot = await mkdtemp(join(tmpdir(), "dispatch-permissions-"))
  let createCalls = 0
  try {
    await registerAssignment(env, "task-dispatch-denied", "coder", ["src/one.rs"])
    await mkdir(join(configRoot, "agents"), { recursive: true })
    await writeFile(join(configRoot, "opencode.json"), JSON.stringify({ permissions: [] }))
    await writeFile(join(configRoot, "agents", "coder.md"), [
      "---",
      "permission:",
      "  - action: \"harness_claim\"",
      "    resource: \"*\"",
      "    effect: allow",
      "---",
      "# Coder",
    ].join("\n"))
    const client = {
      session: {
        create: async () => { createCalls++; return { data: { id: "must-not-create" } } },
        promptAsync: async () => ({ data: undefined }),
      },
    }
    const plugin: any = await createHarnessToolHooks({
      directory: env.root,
      worktree: env.root,
      client,
    } as any, { configDirectory: configRoot } as any)
    await expect(plugin.tool.harness_dispatch_assignment.execute({
      assignment_id: "task-dispatch-denied",
    }, env.context)).rejects.toThrow("does not explicitly allow harness_submit_result")
    expect(createCalls).toBe(0)
    const registry = JSON.parse(await readFile(join(env.root, ".opencode", "state", "worker-registry.json"), "utf8"))
    expect(registry.assignments[0].status).toBe("ready")
  } finally {
    await env.cleanup()
    await rm(configRoot, { recursive: true, force: true })
  }
})



test("OpenCode v2 setup registers every harness tool and enforces the named permission", async () => {
  const root = await mkdtemp(join(tmpdir(), "harness-v2-adapter-"))
  const configDirectory = await setupPortableConfigDir()
  try {
    await writeFile(join(root, "probe.txt"), "runtime adapter probe\\n")
    await mkdir(join(root, ".opencode", "state"), { recursive: true })
    await writeWorkerRegistry(join(root, ".opencode", "state", "worker-registry.json"), emptyWorkerRegistry())
    const registered: any[] = []
    const permissionCalls: any[] = []
    let omitVerifyFromRuntimeInventory = false
    let disposed = false
    const cleanup = await HarnessTools.setup({
      app: { version: "2.5.1" },
      location: { directory: root },
      options: { configDirectory },
      session: {
        create: async () => ({ id: "unused" }),
        remove: async () => true,
        interrupt: async () => true,
        prompt: async () => ({ data: undefined }),
      },
      permission: {
        assert: async (input: any) => { permissionCalls.push(input) },
      },
      tool: {
        list: async () => registered
          .filter((definition) => !(omitVerifyFromRuntimeInventory && definition.name === "harness_verify"))
          .map((definition) => ({ name: definition.name })),
        transform: async (register: (editor: any) => void) => {
          register({ add: (definition: any) => registered.push(definition) })
          return { dispose: async () => { disposed = true } }
        },
      },
    } as any)

    const names = registered.map((definition) => definition.name).sort()
    expect(names).toEqual([
      "harness_check",
      "harness_claim",
      "harness_close_assignment",
      "harness_context",
      "harness_dispatch_assignment",
      "harness_doctor",
      "harness_inspect",
      "harness_record_verification",
      "harness_submit_result",
      "harness_transition_slice",
      "harness_validate_assignment",
      "harness_verify",
    ])
    for (const definition of registered) {
      expect(definition.input.type).toBe("object")
      expect(definition.options.codemode).toBe(false)
      expect(definition.options.permission).toBe(definition.name)
    }

    const inspect = registered.find((definition) => definition.name === "harness_inspect")
    const result = await inspect.execute(
      { operation: "file_info", paths: ["probe.txt"] },
      { agent: "coder", sessionID: "v2-test-session" },
    )
    expect(result.content).toContain('"path": "probe.txt"')
    expect(result.content).toContain('"exists": true')
    expect(permissionCalls).toEqual([{
      sessionID: "v2-test-session",
      agent: "coder",
      action: "harness_inspect",
      resources: ["*"],
      save: [],
    }])

    const doctor = registered.find((definition) => definition.name === "harness_doctor")
    const doctorResult = await doctor.execute(
      {},
      { agent: "orchestrator", sessionID: "v2-doctor-session" },
    )
    const healthy = JSON.parse(doctorResult.content)
    expect(healthy.summary.runtime_tool_inventory).toBe("verified")
    expect(healthy.summary.missing_runtime_tools).toEqual([])
    expect(healthy.checks.find((check: any) => check.name === "runtime-tools")?.ok).toBe(true)

    omitVerifyFromRuntimeInventory = true
    const missingResult = await doctor.execute(
      {},
      { agent: "orchestrator", sessionID: "v2-doctor-missing-session" },
    )
    const missing = JSON.parse(missingResult.content)
    expect(missing.status).toBe("issues_found")
    expect(missing.summary.runtime_tool_inventory).toBe("missing")
    expect(missing.summary.missing_runtime_tools).toEqual(["harness_verify"])

    await cleanup()
    expect(disposed).toBe(true)
  } finally {
    await rm(root, { recursive: true, force: true })
    await rm(configDirectory, { recursive: true, force: true })
  }
})


test("OpenCode v2 dispatch adapter uses native session lifecycle and inbox prompt APIs", async () => {
  const calls: any[] = []
  const adapter = createV2SessionAdapter({
    session: {
      create: async (input: any) => { calls.push({ method: "create", input }); return { id: "child-v2" } },
      remove: async (input: any) => { calls.push({ method: "remove", input }); return true },
      interrupt: async (input: any) => { calls.push({ method: "interrupt", input }); return true },
      prompt: async (input: any) => { calls.push({ method: "prompt", input }); return { id: "inbox-v2" } },
    },
  })

  const created = await adapter.session.create({
    body: { parentID: "parent-v2", title: "child task", agent: "coder" },
    query: { directory: "/tmp/project" },
  })
  await adapter.session.delete({ path: { id: "child-v2" }, query: { directory: "/tmp/project" } })
  await adapter.session.abort({ path: { id: "child-v2" }, query: { directory: "/tmp/project" } })
  await adapter.session.promptAsync({
    path: { id: "child-v2" },
    query: { directory: "/tmp/project" },
    body: { agent: "coder", parts: [{ type: "text", text: "Run the assigned work." }] },
  })

  expect(created).toEqual({ id: "child-v2" })
  expect(calls).toEqual([
    { method: "create", input: { parentID: "parent-v2", title: "child task", agent: "coder", location: { directory: "/tmp/project" } } },
    { method: "remove", input: { sessionID: "child-v2" } },
    { method: "interrupt", input: { sessionID: "child-v2" } },
    { method: "prompt", input: { sessionID: "child-v2", text: "Run the assigned work.", resume: true } },
  ])
})


test("agent profile discovery dynamically includes only exact top-level markdown profiles", async () => {
  const root = await mkdtemp(join(tmpdir(), "agent-profile-discovery-"))
  try {
    await mkdir(join(root, "agents", "nested.md"), { recursive: true })
    await writeFile(join(root, "agents", "coder.md"), "# Coder")
    await writeFile(join(root, "agents", "future_agent.md"), "# Future")
    await writeFile(join(root, "agents", "coder.md.bak"), "# Backup")
    await writeFile(join(root, "agents", "notes.txt"), "not a profile")
    expect(await discoverAgentProfiles(root)).toEqual(["coder", "future_agent"])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("harness_doctor detects configured profiles without central capability declarations", async () => {
  const env = await setupAgent("orchestrator")
  const configRoot = await mkdtemp(join(tmpdir(), "harness-doctor-unregistered-agent-"))
  try {
    await mkdir(join(configRoot, "agents"), { recursive: true })
    await mkdir(join(configRoot, "plugins"), { recursive: true })
    await mkdir(join(configRoot, "scripts"), { recursive: true })
    await writeFile(join(configRoot, "opencode.json"), JSON.stringify({ permissions: [] }))
    const catalogAgents = ["root", "orchestrator", "explorer", "producer", "coder", "builder", "verifier", "reviewer"]
    for (const agent of catalogAgents) {
      await writeFile(join(configRoot, "agents", agent + ".md"), [
        "---",
        "permissions:",
        "  - action: \"read\"",
        "    resource: \"*\"",
        "    effect: allow",
        "---",
        "# " + agent,
      ].join("\n"))
    }
    await writeFile(join(configRoot, "agents", "future-agent.md"), [
      "---",
      "permissions:",
      "  - action: \"read\"",
      "    resource: \"*\"",
      "    effect: allow",
      "---",
      "# Future agent",
    ].join("\n"))
    for (const file of ["harness-tools.ts", "worker-registry.ts", "rust-gate.ts"]) {
      await writeFile(join(configRoot, "plugins", file), "// fixture")
    }
    await writeFile(join(configRoot, "scripts", "workspace-verify.ts"), "// fixture")

    const plugin: any = createHarnessToolHooks(
      { directory: env.root, worktree: env.root } as any,
      { configDirectory: configRoot } as any,
    )
    const result = JSON.parse(await plugin.tool.harness_doctor.execute({}, env.context))
    expect(result.status).toBe("issues_found")
    expect(result.summary.agents_checked).toBe(9)
    expect(result.summary.agents_registered).toBe(8)
    expect(result.summary.unregistered_agents).toEqual(["future-agent"])
    expect(result.checks.find((check: any) => check.name === "agent:future-agent")?.detail)
      .toContain("no central capability declaration")
    expect(result.issues.some((issue: string) => issue.includes("future-agent"))).toBe(true)
  } finally {
    await env.cleanup()
    await rm(configRoot, { recursive: true, force: true })
  }
})

const runtimeContext = (() => {
  const method = async () => ({})
  return {
    app: { version: "2.5.1" },
    tool: { transform: method },
    permission: { assert: method },
    session: { create: method, prompt: method, remove: method, interrupt: method },
  }
})()

async function writeProfile(configRoot: string, agent: string, body: string) {
  await writeFile(join(configRoot, "agents", agent + ".md"), ["---", body, "---", "# " + agent].join("\n"))
}

test("guard canary is fail-closed and reports an explicit policy hash (T-06)", async () => {
  const configRoot = await mkdtemp(join(tmpdir(), "guard-canary-"))
  try {
    await expect(runGuardCanary({ app: { version: "2.5.0" } }, configRoot)).rejects.toThrow("guard canary failed")

    // Absent profile directory: no dispatchable agents, not a fatal error.
    const absent = await runGuardCanary(runtimeContext, configRoot)
    expect(absent.status).toBe("absent")
    expect(absent.runtime_version).toBe("2.5.1")

    await mkdir(join(configRoot, "agents"), { recursive: true })
    await writeFile(join(configRoot, "opencode.json"), JSON.stringify({ permissions: [] }))
    await writeProfile(configRoot, "coder", [
      "permission:",
      "  - action: \"harness_claim\"",
      "    resource: \"*\"",
      "    effect: allow",
    ].join("\n"))
    const healthy = await runGuardCanary(runtimeContext, configRoot)
    expect(healthy.status).toBe("healthy")
    expect(healthy.profiles).toEqual(["coder"])
    expect(healthy.policy_hash).toMatch(/^[0-9a-f]{64}$/)

    // Changing any declared rule changes the policy hash.
    await writeProfile(configRoot, "coder", [
      "permission:",
      "  - action: \"harness_claim\"",
      "    resource: \"*\"",
      "    effect: deny",
    ].join("\n"))
    const changed = await runGuardCanary(runtimeContext, configRoot)
    expect(changed.policy_hash).not.toBe(healthy.policy_hash)

    // Profile without declared permission rules fails closed.
    await writeProfile(configRoot, "coder", "description: no permission rules")
    await expect(runGuardCanary(runtimeContext, configRoot)).rejects.toThrow("unreadable declared permissions")

    // Malformed global configuration fails closed.
    await writeProfile(configRoot, "coder", [
      "permission:",
      "  - action: \"harness_claim\"",
      "    resource: \"*\"",
      "    effect: allow",
    ].join("\n"))
    await writeFile(join(configRoot, "opencode.json"), "{broken")
    await expect(runGuardCanary(runtimeContext, configRoot)).rejects.toThrow("unreadable declared permissions")
  } finally {
    await rm(configRoot, { recursive: true, force: true })
  }
})

test("setup dispatches zero tools when the guard canary fails (T-06)", async () => {
  const root = await mkdtemp(join(tmpdir(), "guard-canary-setup-"))
  try {
    await mkdir(join(root, ".opencode", "state"), { recursive: true })
    await writeWorkerRegistry(join(root, ".opencode", "state", "worker-registry.json"), emptyWorkerRegistry())
    const registered: any[] = []
    await expect(HarnessTools.setup({
      app: { version: "2.5.0" },
      location: { directory: root },
      options: {},
      session: {
        create: async () => ({ id: "must-not-create" }),
        remove: async () => true,
        interrupt: async () => true,
        prompt: async () => ({ data: undefined }),
      },
      permission: { assert: async () => {} },
      tool: {
        transform: async (register: (editor: any) => void) => {
          register({ add: (definition: any) => registered.push(definition) })
        },
      },
    } as any)).rejects.toThrow("guard canary failed")
    expect(registered).toEqual([])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("harness_dispatch_assignment with isolated_worktree launches top-level session and cleans up on pass", async () => {
  const env = await setupAgent("orchestrator")
  const calls: any[] = []
  try {
    spawnSync("git", ["init", "-q"], { cwd: env.root })
    spawnSync("git", ["config", "user.email", "test@example.com"], { cwd: env.root })
    spawnSync("git", ["config", "user.name", "Test"], { cwd: env.root })
    spawnSync("git", ["add", "src/one.rs"], { cwd: env.root })
    spawnSync("git", ["commit", "-q", "-m", "init"], { cwd: env.root })

    await registerAssignment(env, "task-wt-dispatch", "coder", ["src/one.rs"])
    const client = {
      session: {
        create: async (args: any) => { calls.push({ method: "create", args }); return { data: { id: "wt-top-sess-1" } } },
        promptAsync: async (args: any) => { calls.push({ method: "promptAsync", args }); return { data: undefined } },
      },
    }
    const plugin: any = await createHarnessToolHooks({
      directory: env.root,
      worktree: env.root,
      client,
    } as any, { configDirectory: env.configDirectory })

    const res = JSON.parse(await plugin.tool.harness_dispatch_assignment.execute({
      assignment_id: "task-wt-dispatch",
      isolated_worktree: true,
    }, env.context))
    expect(res.status).toBe("dispatched")
    expect(res.parent_session_id).toBeNull()
    expect(res.logical_parent_session_id).toBe(env.context.sessionID)
    expect(res.worktree_path).toContain("task-wt-dispatch")
    expect(res.cargo_target_dir).toContain("task-wt-dispatch")
    // Top-level OpenCode session at worktree directory: body must NOT carry parentID.
    expect(calls[0].args.body).not.toHaveProperty("parentID")
    expect(calls[0].args.query.directory).toBe(res.worktree_path)

    const wtReg = await readWorktreeRegistry(env.root)
    const entry = wtReg.worktrees.find((w) => w.assignment_id === "task-wt-dispatch")
    expect(entry?.logical_parent_session_id).toBe(env.context.sessionID)
    expect(entry?.top_level_session_id).toBe("wt-top-sess-1")

    // Complete claim/result/verify -> clean worktree is safely removed via native git worktree remove.
    const coderCtx = { ...env.context, agent: "coder", sessionID: "wt-top-sess-1" }
    await env.hooks.tool.harness_claim.execute({ slice_id: "slice-01", files: ["src/one.rs"], assignment_id: "task-wt-dispatch" }, coderCtx)
    await env.hooks.tool.harness_submit_result.execute({
      assignment_id: "task-wt-dispatch",
      summary: "done",
      changed_paths: ["src/one.rs"],
      decisions: [],
      blockers: [],
      checks_run: ["cargo check"],
    }, coderCtx)
    const regFile = join(env.root, ".opencode", "state", "worker-registry.json")
    let reg = JSON.parse(await readFile(regFile, "utf8"))
    reg = applyWorkerEvent(reg, { type: "session.text.ended", data: { sessionID: "wt-top-sess-1", assistantMessageID: "m1", text: "ok" } }, null)
    reg = applyWorkerEvent(reg, { type: "session.step.ended", data: { sessionID: "wt-top-sess-1", assistantMessageID: "m1", finish: "stop" } }, null)
    reg = applyWorkerEvent(reg, { type: "session.execution.succeeded", data: { sessionID: "wt-top-sess-1" } }, null)
    await writeWorkerRegistry(regFile, reg)

    const verifyRes = JSON.parse(await plugin.tool.harness_record_verification.execute({
      assignment_id: "task-wt-dispatch",
      expected_worker_session_id: "wt-top-sess-1",
      expected_lease_epoch: 1,
      outcome: "pass",
      evidence: ["cargo check: pass"],
    }, { ...env.context, agent: "verifier", sessionID: "verifier-wt" }))
    expect(verifyRes.worktree_cleanup).toEqual({ removed: true, phase: "removed", preserved_dirty: false })
  } finally {
    await env.cleanup()
  }
}, 30_000)

test("harness_dispatch_assignment refuses new admissions when pause_admission is active", async () => {
  const env = await setupAgent("orchestrator")
  try {
    await registerAssignment(env, "task-paused-1", "coder", ["src/one.rs"])
    await executeGuardedControl({
      workspaceRoot: env.root,
      action: "pause_admission",
      assignmentId: "",
      actor: "orchestrator",
      reason: "pause test",
    })
    const client = { session: { create: async () => ({ data: { id: "never" } }), promptAsync: async () => ({ data: undefined }) } }
    const plugin: any = await createHarnessToolHooks({ directory: env.root, worktree: env.root, client } as any, { configDirectory: env.configDirectory })
    await expect(plugin.tool.harness_dispatch_assignment.execute({ assignment_id: "task-paused-1" }, env.context))
      .rejects.toThrow("admission is paused")
  } finally {
    await env.cleanup()
  }
})

test("harness_validate_assignment and dispatch enforce depends_on DAG and unlock after verifier PASS", async () => {
  const env = await setupAgent("orchestrator")
  try {
    await env.hooks.tool.harness_validate_assignment.execute({
      assignment_id: "task-dep-a",
      target_agent: "coder",
      objective: "Upstream task A",
      slice_id: "slice-01",
      input_paths: [],
      writable_paths: ["src/one.rs"],
      expected_outputs: ["src/one.rs updated"],
      acceptance_criteria: ["Check A passes"],
      verification_agent: "verifier",
    }, env.context)
    await expect(env.hooks.tool.harness_validate_assignment.execute({
      assignment_id: "task-dep-bad",
      target_agent: "coder",
      objective: "Unknown dep",
      slice_id: "slice-01",
      input_paths: [],
      writable_paths: ["src/two.rs"],
      expected_outputs: ["src/two.rs updated"],
      acceptance_criteria: ["Check B passes"],
      verification_agent: "verifier",
      depends_on: ["missing-upstream"],
    }, env.context)).rejects.toThrow("unknown assignment")

    await env.hooks.tool.harness_validate_assignment.execute({
      assignment_id: "task-dep-b",
      target_agent: "coder",
      objective: "Downstream task B",
      slice_id: "slice-01",
      input_paths: [],
      writable_paths: ["src/two.rs"],
      expected_outputs: ["src/two.rs updated"],
      acceptance_criteria: ["Check B passes"],
      verification_agent: "verifier",
      depends_on: ["task-dep-a"],
    }, env.context)

    let seq = 0
    const client = {
      session: {
        create: async () => ({ data: { id: "sess-dep-" + (++seq) } }),
        promptAsync: async () => ({ data: undefined }),
      },
    }
    const plugin: any = await createHarnessToolHooks({ directory: env.root, worktree: env.root, client } as any, { configDirectory: env.configDirectory })
    await expect(plugin.tool.harness_dispatch_assignment.execute({ assignment_id: "task-dep-b" }, env.context))
      .rejects.toThrow("incomplete dependencies")

    const dispA = JSON.parse(await plugin.tool.harness_dispatch_assignment.execute({ assignment_id: "task-dep-a" }, env.context))
    const coderCtx = { ...env.context, agent: "coder", sessionID: dispA.session_id }
    await env.hooks.tool.harness_claim.execute({ slice_id: "slice-01", files: ["src/one.rs"], assignment_id: "task-dep-a" }, coderCtx)
    await env.hooks.tool.harness_submit_result.execute({
      assignment_id: "task-dep-a",
      summary: "Done A",
      changed_paths: ["src/one.rs"],
      decisions: [],
      blockers: [],
      checks_run: ["cargo check"],
    }, coderCtx)
    const regFile = join(env.root, ".opencode", "state", "worker-registry.json")
    let reg = JSON.parse(await readFile(regFile, "utf8"))
    reg = applyWorkerEvent(reg, { type: "session.text.ended", data: { sessionID: dispA.session_id, assistantMessageID: "m-a", text: "ok" } }, null)
    reg = applyWorkerEvent(reg, { type: "session.step.ended", data: { sessionID: dispA.session_id, assistantMessageID: "m-a", finish: "stop" } }, null)
    reg = applyWorkerEvent(reg, { type: "session.execution.succeeded", data: { sessionID: dispA.session_id } }, null)
    await writeWorkerRegistry(regFile, reg)

    await plugin.tool.harness_record_verification.execute({
      assignment_id: "task-dep-a",
      expected_worker_session_id: dispA.session_id,
      expected_lease_epoch: dispA.lease_epoch,
      outcome: "pass",
      evidence: ["cargo check: pass"],
    }, { ...env.context, agent: "verifier", sessionID: "verifier-dep" })

    const dispB = JSON.parse(await plugin.tool.harness_dispatch_assignment.execute({ assignment_id: "task-dep-b" }, env.context))
    expect(dispB.status).toBe("dispatched")
  } finally {
    await env.cleanup()
  }
})

test("harness_dispatch_assignment enforces providers.json route eligibility and scheduler RPM/TPM capacity", async () => {
  const env = await setupAgent("orchestrator")
  try {
    await registerAssignment(env, "task-route-ok", "coder", ["src/one.rs"])
    await writeFile(join(env.root, "providers.json"), JSON.stringify({
      version: 1,
      providers: [{
        provider_id: "gproxy",
        models: [{
          model_id: "coder",
          variant: "coding",
          capabilities: { tool_call: true },
          provenance: "uncatalogued_fallback",
          verified_at: null,
        }],
      }],
    }))
    const client = { session: { create: async () => ({ data: { id: "child-route-1" } }), promptAsync: async () => ({ data: undefined }), abort: async () => ({}), delete: async () => ({}) } }
    const plugin: any = await createHarnessToolHooks({ directory: env.root, worktree: env.root, client } as any, { configDirectory: env.configDirectory })
    await expect(plugin.tool.harness_dispatch_assignment.execute({ assignment_id: "task-route-ok" }, env.context))
      .rejects.toThrow("is ineligible")

    await writeFile(join(env.root, "providers.json"), JSON.stringify({
      version: 1,
      providers: [{
        provider_id: "gproxy",
        models: [{
          model_id: "coder",
          variant: "coding",
          capabilities: { tool_call: true },
          provenance: "verified_catalog",
          verified_at: new Date().toISOString(),
        }],
      }],
    }))
    const schedFile = join(env.root, ".opencode", "state", "scheduler.json")
    const { emptyScheduler, recordRouteUsage } = await import("../../lib/scheduler-core")
    const { writeScheduler } = await import("../../lib/scheduler-store")
    const sched = emptyScheduler({ total_slots: 4, reserved: { coordinator: 0, verifier: 1, recovery: 1 }, route_limits: { "gproxy:coder": { rpm: 1 } } })
    recordRouteUsage(sched, "gproxy:coder", 100)
    await writeScheduler(schedFile, sched)

    await expect(plugin.tool.harness_dispatch_assignment.execute({ assignment_id: "task-route-ok" }, env.context))
      .rejects.toThrow("ROUTE_CAPACITY_EXCEEDED")
  } finally {
    await env.cleanup()
  }
})

test("delayed verifier cannot settle attempt 2 with stale attempt 1 PASS or FAIL identity", async () => {
  const { addTasks, attachSession, awaitVerification, emptyScheduler, requeueBlockedTask, schedule } = await import("../../lib/scheduler-core")
  const { readScheduler, writeScheduler } = await import("../../lib/scheduler-store")
  const { claimWorkerFiles, dispatchWorkPackage, retryWorkPackage, submitWorkPackageResult } = await import("../../lib/worker-registry-core")
  const { readWorkerRegistry } = await import("../../lib/worker-registry-store")

  for (const outcome of ["pass", "fail"] as const) {
    const env = await setupAgent("orchestrator")
    try {
      const now = "2026-12-29T00:00:00.000Z"
      const slice = { sliceId: "slice-01", filesByScope: { assigned_files: ["src/one.rs"] } }
      const regFile = join(env.root, ".opencode", "state", "worker-registry.json")
      const schedFile = join(env.root, ".opencode", "state", "scheduler.json")
      await registerAssignment(env, "task-stale-v", "coder", ["src/one.rs"])

      // Attempt 1 completes and reaches ready_for_verification.
      let reg = await readWorkerRegistry(regFile)
      reg = dispatchWorkPackage(reg, { assignmentID: "task-stale-v", agent: "coder", sessionID: "worker-1" }, now)
      reg = applyWorkerEvent(reg, { type: "session.step.started", data: { sessionID: "worker-1", agent: "coder" } }, slice, now)
      reg = claimWorkerFiles(reg, { sessionID: "worker-1", agent: "coder", slice, files: ["src/one.rs"], assignmentID: "task-stale-v" }, now)
      reg = submitWorkPackageResult(reg, { assignmentID: "task-stale-v", agent: "coder", sessionID: "worker-1", summary: "a1", changedPaths: ["src/one.rs"], decisions: [], blockers: [], checksRun: [] }, now)
      reg = applyWorkerEvent(reg, { type: "session.text.ended", data: { sessionID: "worker-1", assistantMessageID: "a1", text: "done" } }, null, now)
      reg = applyWorkerEvent(reg, { type: "session.step.ended", data: { sessionID: "worker-1", assistantMessageID: "a1", finish: "stop" } }, null, now)
      reg = applyWorkerEvent(reg, { type: "session.execution.succeeded", data: { sessionID: "worker-1" } }, null, now)

      let sched = emptyScheduler({ total_slots: 4, reserved: { coordinator: 0, verifier: 1, recovery: 1 } }, now)
      sched = addTasks(sched, [{ task_id: "task-stale-v", depends_on: [], role: "worker", slots: 1, priority: 0 }], now)
      schedule(sched, now)
      const epoch1 = sched.tasks[0].active_attempt!.lease_epoch
      attachSession(sched, "task-stale-v", epoch1, "worker-1", now)
      awaitVerification(sched, "task-stale-v", epoch1, now)

      // Attempt 1 fails and is retried; attempt 2 reaches ready_for_verification.
      reg = { ...reg, assignments: reg.assignments.map((a) => a.assignment_id === "task-stale-v" ? { ...a, status: "blocked" as const } : a) }
      sched.tasks[0].status = "blocked"
      reg = retryWorkPackage(reg, { assignmentID: "task-stale-v", actor: "orchestrator", reason: "retry" }, now)
      requeueBlockedTask(sched, "task-stale-v", "retry", now)

      reg = dispatchWorkPackage(reg, { assignmentID: "task-stale-v", agent: "coder", sessionID: "worker-2" }, now)
      reg = applyWorkerEvent(reg, { type: "session.step.started", data: { sessionID: "worker-2", agent: "coder" } }, slice, now)
      reg = claimWorkerFiles(reg, { sessionID: "worker-2", agent: "coder", slice, files: ["src/one.rs"], assignmentID: "task-stale-v" }, now)
      reg = submitWorkPackageResult(reg, { assignmentID: "task-stale-v", agent: "coder", sessionID: "worker-2", summary: "a2", changedPaths: ["src/one.rs"], decisions: [], blockers: [], checksRun: [] }, now)
      reg = applyWorkerEvent(reg, { type: "session.text.ended", data: { sessionID: "worker-2", assistantMessageID: "a2", text: "done 2" } }, null, now)
      reg = applyWorkerEvent(reg, { type: "session.step.ended", data: { sessionID: "worker-2", assistantMessageID: "a2", finish: "stop" } }, null, now)
      reg = applyWorkerEvent(reg, { type: "session.execution.succeeded", data: { sessionID: "worker-2" } }, null, now)

      schedule(sched, now)
      const epoch2 = sched.tasks[0].active_attempt!.lease_epoch
      attachSession(sched, "task-stale-v", epoch2, "worker-2", now)
      awaitVerification(sched, "task-stale-v", epoch2, now)
      await writeWorkerRegistry(regFile, reg)
      await writeScheduler(schedFile, sched)

      const verifierCtx = { ...env.context, agent: "verifier", sessionID: "verifier-A" }
      // 1) Stale worker session ID (even with current epoch) rejected.
      await expect(env.hooks.tool.harness_record_verification.execute({
        assignment_id: "task-stale-v",
        expected_worker_session_id: "worker-1",
        expected_lease_epoch: epoch1,
        outcome,
        evidence: ["stale attempt 1 evidence"],
      }, verifierCtx)).rejects.toThrow("STALE_LEASE_EPOCH")

      // 2) Matching worker session ID with stale lease epoch rejected BEFORE registry mutation.
      await expect(env.hooks.tool.harness_record_verification.execute({
        assignment_id: "task-stale-v",
        expected_worker_session_id: "worker-2",
        expected_lease_epoch: epoch1,
        outcome,
        evidence: ["wrong epoch"],
      }, verifierCtx)).rejects.toThrow("STALE_LEASE_EPOCH")

      // 3) Stale worker session ID with current lease epoch rejected.
      await expect(env.hooks.tool.harness_record_verification.execute({
        assignment_id: "task-stale-v",
        expected_worker_session_id: "worker-1",
        expected_lease_epoch: epoch2,
        outcome,
        evidence: ["wrong worker"],
      }, verifierCtx)).rejects.toThrow("STALE_WORKER_ATTEMPT")

      // Both stores must remain completely unchanged.
      const afterReg = await readWorkerRegistry(regFile)
      const afterSched = await readScheduler(schedFile)
      expect(afterReg.assignments[0].status).toBe("ready_for_verification")
      expect(afterReg.assignments[0].claimed_session_id).toBe("worker-2")
      expect(afterReg.assignments[0].worker_result?.submitted_by).toBe("worker-2")
      expect(afterReg.assignments[0].verification_outcome ?? null).toBeNull()
      expect(afterSched.tasks[0].status).toBe("awaiting_verification")
      expect(afterSched.tasks[0].lease_epoch).toBe(epoch2)
    } finally {
      await env.cleanup()
    }
  }
})

test("harness_record_verification fails closed when scheduler task is missing without mutating either store", async () => {
  const { existsSync } = await import("node:fs")
  const { claimWorkerFiles, dispatchWorkPackage, submitWorkPackageResult } = await import("../../lib/worker-registry-core")
  const { readWorkerRegistry } = await import("../../lib/worker-registry-store")

  const env = await setupAgent("orchestrator")
  try {
    const now = "2026-12-29T00:00:00.000Z"
    const slice = { sliceId: "slice-01", filesByScope: { assigned_files: ["src/one.rs"] } }
    const regFile = join(env.root, ".opencode", "state", "worker-registry.json")
    const schedFile = join(env.root, ".opencode", "state", "scheduler.json")
    await registerAssignment(env, "task-missing-sched", "coder", ["src/one.rs"])

    let reg = await readWorkerRegistry(regFile)
    reg = dispatchWorkPackage(reg, { assignmentID: "task-missing-sched", agent: "coder", sessionID: "w-miss" }, now)
    reg = applyWorkerEvent(reg, { type: "session.step.started", data: { sessionID: "w-miss", agent: "coder" } }, slice, now)
    reg = claimWorkerFiles(reg, { sessionID: "w-miss", agent: "coder", slice, files: ["src/one.rs"], assignmentID: "task-missing-sched" }, now)
    reg = submitWorkPackageResult(reg, { assignmentID: "task-missing-sched", agent: "coder", sessionID: "w-miss", summary: "ok", changedPaths: ["src/one.rs"], decisions: [], blockers: [], checksRun: [] }, now)
    reg = applyWorkerEvent(reg, { type: "session.text.ended", data: { sessionID: "w-miss", assistantMessageID: "m1", text: "done" } }, null, now)
    reg = applyWorkerEvent(reg, { type: "session.step.ended", data: { sessionID: "w-miss", assistantMessageID: "m1", finish: "stop" } }, null, now)
    reg = applyWorkerEvent(reg, { type: "session.execution.succeeded", data: { sessionID: "w-miss" } }, null, now)
    await writeWorkerRegistry(regFile, reg)
    const beforeBytes = await readFile(regFile, "utf8")
    expect(existsSync(schedFile)).toBe(false)

    await expect(env.hooks.tool.harness_record_verification.execute({
      assignment_id: "task-missing-sched",
      expected_worker_session_id: "w-miss",
      expected_lease_epoch: 1,
      outcome: "pass",
      evidence: ["attempting verify without scheduler task"],
    }, { ...env.context, agent: "verifier", sessionID: "verifier-miss" })).rejects.toThrow("MISSING_SCHEDULER_TASK")

    expect(await readFile(regFile, "utf8")).toBe(beforeBytes)
    expect(existsSync(schedFile)).toBe(false)
  } finally {
    await env.cleanup()
  }
})

test("verification holds both registry and scheduler locks so concurrent retry cannot interleave", async () => {
  const { dlopen, FFIType } = await import("bun:ffi")
  const { open } = await import("node:fs/promises")
  const libc = dlopen("libc.so.6", {
    flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 },
  })
  const isKernelLocked = async (lockPath: string): Promise<boolean> => {
    try {
      const h = await open(lockPath, "a+", 0o600)
      try {
        const res = libc.symbols.flock(h.fd, 2 | 4) // LOCK_EX | LOCK_NB
        if (res === 0) {
          libc.symbols.flock(h.fd, 8) // LOCK_UN
          return false
        }
        return true
      } finally {
        await h.close().catch(() => {})
      }
    } catch {
      return false
    }
  }
  const { addTasks, attachSession, awaitVerification, emptyScheduler, schedule } = await import("../../lib/scheduler-core")
  const { readScheduler, writeScheduler } = await import("../../lib/scheduler-store")
  const { claimWorkerFiles, dispatchWorkPackage, submitWorkPackageResult } = await import("../../lib/worker-registry-core")
  const { readWorkerRegistry, withWorkerRegistryLock } = await import("../../lib/worker-registry-store")

  for (const outcome of ["pass", "fail"] as const) {
    const env = await setupAgent("orchestrator")
    try {
      const now = "2026-12-29T00:00:00.000Z"
      const slice = { sliceId: "slice-01", filesByScope: { assigned_files: ["src/one.rs"] } }
      const regFile = join(env.root, ".opencode", "state", "worker-registry.json")
      const schedFile = join(env.root, ".opencode", "state", "scheduler.json")
      await registerAssignment(env, "task-lock-order", "coder", ["src/one.rs"])

      let reg = await readWorkerRegistry(regFile)
      reg = dispatchWorkPackage(reg, { assignmentID: "task-lock-order", agent: "coder", sessionID: "w-1" }, now)
      reg = applyWorkerEvent(reg, { type: "session.step.started", data: { sessionID: "w-1", agent: "coder" } }, slice, now)
      reg = claimWorkerFiles(reg, { sessionID: "w-1", agent: "coder", slice, files: ["src/one.rs"], assignmentID: "task-lock-order" }, now)
      reg = submitWorkPackageResult(reg, { assignmentID: "task-lock-order", agent: "coder", sessionID: "w-1", summary: "ok", changedPaths: ["src/one.rs"], decisions: [], blockers: [], checksRun: [] }, now)
      reg = applyWorkerEvent(reg, { type: "session.text.ended", data: { sessionID: "w-1", assistantMessageID: "m1", text: "done" } }, null, now)
      reg = applyWorkerEvent(reg, { type: "session.step.ended", data: { sessionID: "w-1", assistantMessageID: "m1", finish: "stop" } }, null, now)
      reg = applyWorkerEvent(reg, { type: "session.execution.succeeded", data: { sessionID: "w-1" } }, null, now)
      await writeWorkerRegistry(regFile, reg)

      let sched = emptyScheduler({ total_slots: 4, reserved: { coordinator: 0, verifier: 1, recovery: 1 } }, now)
      sched = addTasks(sched, [{ task_id: "task-lock-order", depends_on: [], role: "worker", slots: 1, priority: 0 }], now)
      schedule(sched, now)
      attachSession(sched, "task-lock-order", 1, "w-1", now)
      awaitVerification(sched, "task-lock-order", 1, now)
      await writeScheduler(schedFile, sched)

      let releaseSchedLock!: () => void
      const schedLockGate = new Promise<void>((r) => { releaseSchedLock = r })
      let schedLockHeld!: () => void
      const schedLockReady = new Promise<void>((r) => { schedLockHeld = r })

      const holder = withWorkerRegistryLock(schedFile + ".lock", async () => {
        schedLockHeld()
        await schedLockGate
      })
      await schedLockReady

      const verifierCtx = { ...env.context, agent: "verifier", sessionID: "verifier-lock" }
      const verifyPromise = env.hooks.tool.harness_record_verification.execute({
        assignment_id: "task-lock-order",
        expected_worker_session_id: "w-1",
        expected_lease_epoch: 1,
        outcome,
        evidence: ["locked verification " + outcome],
      }, verifierCtx)

      // Wait until verification actually holds the kernel flock on worker-registry.json.lock
      // (file existence alone does not indicate ownership for stable-inode flock files).
      while (!(await isKernelLocked(regFile + ".lock"))) await new Promise((r) => setTimeout(r, 5))

      // Start a real competing retry operation while verification owns worker-registry.json.lock.
      let retrySettled = false
      const retryPromise = executeGuardedControl({
        workspaceRoot: env.root,
        action: "retry_assignment",
        assignmentId: "task-lock-order",
        actor: "orchestrator",
        reason: "competing retry during verification",
      }).then(
        (value) => { retrySettled = true; return { ok: true as const, value } },
        (error) => { retrySettled = true; return { ok: false as const, error: error instanceof Error ? error.message : String(error) } },
      )

      // Intermediate state: competing retry MUST still be blocked and neither store mutated.
      await new Promise((r) => setTimeout(r, 40))
      expect(retrySettled).toBe(false)
      expect((await readWorkerRegistry(regFile)).assignments[0].status).toBe("ready_for_verification")
      expect((await readScheduler(schedFile)).tasks[0].status).toBe("awaiting_verification")

      // Release scheduler lock so verification completes first, then retry proceeds against settled state.
      releaseSchedLock()
      await holder
      const res = JSON.parse(await verifyPromise)
      const retryRes = await retryPromise

      expect(res.status).toBe(outcome === "pass" ? "completed" : "blocked")
      expect(res.expected_worker_session_id).toBe("w-1")
      expect(res.expected_lease_epoch).toBe(1)

      const finalReg = await readWorkerRegistry(regFile)
      const finalSched = await readScheduler(schedFile)
      if (outcome === "pass") {
        expect(retryRes.ok).toBe(false)
        expect(retryRes.error).toContain("only blocked assignments may be retried")
        expect(finalReg.assignments[0].status).toBe("completed")
        expect(finalSched.tasks[0].status).toBe("completed")
      } else {
        expect(retryRes.ok).toBe(true)
        expect(finalReg.assignments[0].status).toBe("ready")
        expect(finalReg.assignments[0].worker_result).toBeNull()
        expect(finalSched.tasks[0].status).toBe("ready")
        expect(finalSched.tasks[0].lease_epoch).toBe(1)
      }
    } finally {
      await env.cleanup()
    }
  }
})

test("verifier, reviewer, and orchestrator instructions require immutable attempt identity", async () => {
  for (const [file, required] of [
    ["agents/verifier.md", ["expected_worker_session_id", "expected_lease_epoch"]],
    ["agents/reviewer.md", ["expected_worker_session_id", "expected_lease_epoch"]],
    ["agents/orchestrator.md", ["expected_worker_session_id", "expected_lease_epoch"]],
  ] as const) {
    const content = await readFile(join(repoRoot, file), "utf8")
    for (const token of required) expect(content).toContain(token)
  }
})

test("harness_close_assignment reports pending_stop=true and resources_released=false when scheduler task is still running", async () => {
  const { addTasks, attachSession, emptyScheduler, schedule } = await import("../../lib/scheduler-core")
  const { readScheduler, writeScheduler } = await import("../../lib/scheduler-store")
  const env = await setupAgent("orchestrator")
  try {
    const schedFile = join(env.root, ".opencode", "state", "scheduler.json")
    await registerAssignment(env, "task-close-pending", "coder", ["src/one.rs"])
    const sched = addTasks(emptyScheduler(), [{ task_id: "task-close-pending", depends_on: [], role: "worker", slots: 1, priority: 0 }])
    schedule(sched)
    attachSession(sched, "task-close-pending", 1, "w-still-running")
    await writeScheduler(schedFile, sched)

    const res = JSON.parse(await env.hooks.tool.harness_close_assignment.execute({
      assignment_id: "task-close-pending",
      reason: "close while scheduler task still running",
    }, env.context))
    expect(res.status).toBe("abandoned")
    expect(res.pending_stop).toBe(true)
    expect(res.resources_released).toBe(false)
    const afterSched = await readScheduler(schedFile)
    expect(afterSched.tasks[0].status).toBe("running")
    expect(afterSched.tasks[0].active_attempt?.stop_requested_at).toBeTruthy()
    expect(afterSched.tasks[0].active_attempt?.stop_disposition).toBe("abandoned")
  } finally {
    await env.cleanup()
  }
})

test("Instruction 028: duplicate dispatch rejected before admission, concurrent dispatch reserves once, and session.create receives metadata", async () => {
  const { readScheduler } = await import("../../lib/scheduler-store")
  const { readWorkerRegistry } = await import("../../lib/worker-registry-store")
  const env = await setupAgent("orchestrator")
  const createdBodies: any[] = []
  let createCalls = 0
  try {
    await registerAssignment(env, "task-dup-028", "coder", ["src/one.rs"])
    const client = {
      session: {
        create: async (args: any) => {
          createCalls += 1
          createdBodies.push(args.body)
          return { data: { id: "sess-028-" + createCalls } }
        },
        promptAsync: async () => ({ data: undefined }),
        abort: async () => ({ data: undefined }),
        delete: async () => ({ data: undefined }),
      },
    }
    const plugin: any = await createHarnessToolHooks({ directory: env.root, worktree: env.root, client } as any, { configDirectory: env.configDirectory })

    // Two concurrent dispatch requests: exactly one may reserve and create a session.
    const results = await Promise.allSettled([
      plugin.tool.harness_dispatch_assignment.execute({ assignment_id: "task-dup-028" }, env.context),
      plugin.tool.harness_dispatch_assignment.execute({ assignment_id: "task-dup-028" }, env.context),
    ])
    const fulfilled = results.filter((r) => r.status === "fulfilled")
    const rejected = results.filter((r) => r.status === "rejected") as PromiseRejectedResult[]
    expect(fulfilled.length).toBe(1)
    expect(rejected.length).toBe(1)
    expect(String(rejected[0].reason)).toContain("not ready for dispatch")
    expect(createCalls).toBe(1)

    // Verify immutable identity metadata forwarded to session.create().
    const reg = await readWorkerRegistry(join(env.root, ".opencode", "state", "worker-registry.json"))
    const sched = await readScheduler(join(env.root, ".opencode", "state", "scheduler.json"))
    expect(createdBodies[0].metadata).toEqual({
      assignment_id: "task-dup-028",
      dispatch_nonce: reg.assignments[0].dispatch_nonce,
      lease_epoch: 1,
    })
    expect(reg.assignments[0].dispatch_lease_epoch).toBe(1)
    expect(sched.tasks[0].lease_epoch).toBe(1)
    expect(sched.tasks[0].active_attempt?.session_id).toBe("sess-028-1")
  } finally {
    await env.cleanup()
  }
})

test("Instruction 028: existing dispatching assignment cannot allocate a scheduler slot on duplicate dispatch", async () => {
  const { readScheduler } = await import("../../lib/scheduler-store")
  const { beginWorkPackageDispatch } = await import("../../lib/worker-registry-core")
  const { readWorkerRegistry } = await import("../../lib/worker-registry-store")
  const { existsSync } = await import("node:fs")
  const env = await setupAgent("orchestrator")
  try {
    await registerAssignment(env, "task-pre-dispatching", "coder", ["src/one.rs"])
    const regFile = join(env.root, ".opencode", "state", "worker-registry.json")
    const schedFile = join(env.root, ".opencode", "state", "scheduler.json")
    const reg = await readWorkerRegistry(regFile)
    await writeWorkerRegistry(regFile, beginWorkPackageDispatch(reg, { assignmentID: "task-pre-dispatching", dispatchNonce: "nonce-pre-1234", dispatchLeaseEpoch: 1 }))

    let createCalls = 0
    const client = {
      session: {
        create: async () => { createCalls += 1; return { data: { id: "should-not-exist" } } },
        promptAsync: async () => ({ data: undefined }),
      },
    }
    const plugin: any = await createHarnessToolHooks({ directory: env.root, worktree: env.root, client } as any, { configDirectory: env.configDirectory })
    await expect(plugin.tool.harness_dispatch_assignment.execute({ assignment_id: "task-pre-dispatching" }, env.context))
      .rejects.toThrow("not ready for dispatch")
    expect(createCalls).toBe(0)
    expect(existsSync(schedFile)).toBe(false)
  } finally {
    await env.cleanup()
  }
})
