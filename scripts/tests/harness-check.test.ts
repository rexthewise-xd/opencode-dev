import { expect, test } from "bun:test"
import { existsSync } from "node:fs"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createHarnessToolHooks } from "../../plugins/harness-tools"
import { buildIsolationArgv } from "../../lib/os-isolation-runner"
import {
  beginWorkPackageDispatch,
  claimWorkerFiles,
  commitWorkPackageDispatch,
  emptyWorkerRegistry,
  recordWorkPackageSelfCheck,
  registerWorkPackage,
  submitWorkPackageResult,
  type WorkerSelfCheckRecord,
} from "../../lib/worker-registry-core"
import { readWorkerRegistry, writeWorkerRegistry } from "../../lib/worker-registry-store"

async function setupFixture(opts?: { agent?: string; pkgName?: string; workspaceMember?: string }) {
  const agent = opts?.agent ?? "coder"
  const pkgName = opts?.pkgName ?? "demo_core"
  const root = await mkdtemp(join(tmpdir(), "harness-check-"))
  await mkdir(join(root, ".opencode", "state"), { recursive: true })
  await mkdir(join(root, "src"), { recursive: true })
  await mkdir(join(root, "tests"), { recursive: true })
  await writeFile(join(root, "Cargo.toml"), opts?.workspaceMember
    ? `[workspace]\nmembers = ["${opts.workspaceMember}"]\nresolver = "2"\n`
    : `[package]\nname = "${pkgName}"\nversion = "0.1.0"\nedition = "2024"\n`)
  await writeFile(join(root, "src", "lib.rs"), "pub fn ok() -> i32 { 1 }\n")
  await writeFile(join(root, "tests", "lib_tests.rs"), "#[test]\nfn ok() { assert_eq!(1, 1); }\n")
  if (opts?.workspaceMember) {
    await mkdir(join(root, opts.workspaceMember, "src"), { recursive: true })
    await writeFile(join(root, opts.workspaceMember, "Cargo.toml"), `[package]\nname = "${opts.workspaceMember}"\nversion = "0.1.0"\nedition = "2024"\n`)
    await writeFile(join(root, opts.workspaceMember, "src", "lib.rs"), "pub fn m() -> i32 { 2 }\n")
  }
  await writeFile(join(root, ".opencode", "state", "slice-01.md"), [
    "---",
    "active: true",
    "status: active",
    "slice_id: slice-01",
    "assigned_files:",
    "  - src/lib.rs",
    "builder_files:",
    "  - tests/lib_tests.rs",
    "---",
    "# Slice 01",
  ].join("\n"))

  const registryFile = join(root, ".opencode", "state", "worker-registry.json")
  const targetFiles = agent === "builder" ? ["tests/lib_tests.rs"] : ["src/lib.rs"]
  let reg = emptyWorkerRegistry()
  reg = registerWorkPackage(reg, {
    assignment_id: "chk-a1",
    target_agent: agent,
    objective: "Self-check test package",
    slice_id: "slice-01",
    input_paths: [],
    writable_paths: targetFiles,
    expected_outputs: ["updated file"],
    acceptance_criteria: ["compiles"],
    verification_agent: "verifier",
  })
  reg = beginWorkPackageDispatch(reg, { assignmentID: "chk-a1", dispatchNonce: "nonce-0001", dispatchLeaseEpoch: 1 })
  reg = commitWorkPackageDispatch(reg, {
    assignmentID: "chk-a1",
    dispatchNonce: "nonce-0001",
    dispatchLeaseEpoch: 1,
    sessionID: "worker-1",
    agent,
  })
  await writeWorkerRegistry(registryFile, reg)

  const captured: any[] = []
  const hooks = createHarnessToolHooks({ directory: root, worktree: root }, {
    selfCheckRunner: async (req: any) => {
      captured.push(req)
      return { code: 0, stdout: "ok", stderr: "", isolated: true, runner: "bwrap" }
    },
  })
  const ctx = { directory: root, worktree: root, agent, sessionID: "worker-1" }

  const claim = async () => {
    await hooks.tool.harness_claim.execute({ assignment_id: "chk-a1", slice_id: "slice-01", files: targetFiles }, ctx)
  }

  return {
    root,
    registryFile,
    hooks,
    ctx,
    captured,
    claim,
    cleanup: () => rm(root, { recursive: true, force: true }),
  }
}

test("harness_check authorizes active claimed coder and builder with exact argv and isolated mounts", async () => {
  for (const agent of ["coder", "builder"] as const) {
    const fx = await setupFixture({ agent, pkgName: "demo_core" })
    try {
      await fx.claim()
      const compileRes = JSON.parse(await fx.hooks.tool.harness_check.execute({
        assignment_id: "chk-a1",
        mode: "compile",
        package_name: "demo_core",
      }, fx.ctx))
      expect(compileRes.kind).toBe("worker_self_check")
      expect(compileRes.authoritative_verification).toBe(false)
      expect(compileRes.outcome).toBe("passed")
      expect(compileRes.command).toBe("cargo check --locked --offline --package demo_core")
      expect(fx.captured[0].command).toBe("cargo")
      expect(fx.captured[0].args).toEqual(["check", "--locked", "--offline", "--package", "demo_core"])
      expect(fx.captured[0].readOnlyWorkspace).toBe(true)
      expect(fx.captured[0].allowNetwork).toBe(false)
      expect(fx.captured[0].writablePaths.length).toBe(1)
      expect(fx.captured[0].writablePaths[0].startsWith(fx.root)).toBe(false)

      const fmtRes = JSON.parse(await fx.hooks.tool.harness_check.execute({
        assignment_id: "chk-a1",
        mode: "fmt",
      }, fx.ctx))
      expect(fmtRes.outcome).toBe("passed")
      expect(fmtRes.command).toBe("cargo fmt --all -- --check")
      expect(fx.captured[1].args).toEqual(["fmt", "--all", "--", "--check"])

      // Persisted separately from verification and never writes last-verify.txt or completes assignment.
      expect(existsSync(join(fx.root, ".opencode", "state", "last-verify.txt"))).toBe(false)
      const reg = await readWorkerRegistry(fx.registryFile)
      const assign = reg.assignments[0]
      expect(assign.status).toBe("claimed")
      expect(assign.verification_outcome ?? null).toBe(null)
      expect(assign.worker_self_checks?.length).toBe(2)
      expect(assign.worker_self_checks?.[0].mode).toBe("compile")
      expect(assign.worker_self_checks?.[1].mode).toBe("fmt")
    } finally {
      await fx.cleanup()
    }
  }
})

test("harness_check rejects unclaimed assignment, wrong session, wrong role, invalid package, and fmt with package_name", async () => {
  const fx = await setupFixture({ agent: "coder", pkgName: "demo_core" })
  try {
    // Unclaimed
    await expect(fx.hooks.tool.harness_check.execute({ assignment_id: "chk-a1", mode: "compile" }, fx.ctx))
      .rejects.toThrow("not active/claimed")
    await fx.claim()

    // Wrong session
    await expect(fx.hooks.tool.harness_check.execute({ assignment_id: "chk-a1", mode: "compile" }, { ...fx.ctx, sessionID: "other-worker" }))
      .rejects.toThrow("STALE_WORKER_ATTEMPT")

    // Disallowed roles
    for (const role of ["root", "orchestrator", "explorer", "producer", "verifier", "reviewer"]) {
      await expect(fx.hooks.tool.harness_check.execute({ assignment_id: "chk-a1", mode: "compile" }, { ...fx.ctx, agent: role }))
        .rejects.toThrow("reserved for active claimed coder and builder")
    }

    // Flag injection / invalid package_name
    await expect(fx.hooks.tool.harness_check.execute({ assignment_id: "chk-a1", mode: "compile", package_name: "--all-features" }, fx.ctx))
      .rejects.toThrow("package_name must contain only")

    // Unknown package
    await expect(fx.hooks.tool.harness_check.execute({ assignment_id: "chk-a1", mode: "compile", package_name: "not_in_ws" }, fx.ctx))
      .rejects.toThrow("unknown or out-of-scope package")

    // fmt rejects package_name
    await expect(fx.hooks.tool.harness_check.execute({ assignment_id: "chk-a1", mode: "fmt", package_name: "demo_core" }, fx.ctx))
      .rejects.toThrow("does not accept package_name")

    // Invalid mode
    await expect(fx.hooks.tool.harness_check.execute({ assignment_id: "chk-a1", mode: "test" as any }, fx.ctx))
      .rejects.toThrow("unsupported self-check mode")

    // No runner calls were made by any rejected request
    expect(fx.captured.length).toBe(0)
  } finally {
    await fx.cleanup()
  }
})

test("harness_check rejects stale lease epoch and mismatched worktree", async () => {
  const fx = await setupFixture({ agent: "coder", pkgName: "demo_core" })
  try {
    await fx.claim()
    // Mark worker stale
    const reg = await readWorkerRegistry(fx.registryFile)
    const staleReg = {
      ...reg,
      workers: [{
        session_id: "worker-1",
        agent: "coder",
        status: "stale" as const,
        slice_id: "slice-01",
        assignment_id: "chk-a1",
        owned_files: ["src/lib.rs"],
        parent_id: null,
        started_at: new Date().toISOString(),
        last_seen_at: new Date().toISOString(),
        last_event: "stale",
      }],
    }
    await writeWorkerRegistry(fx.registryFile, staleReg)
    await expect(fx.hooks.tool.harness_check.execute({ assignment_id: "chk-a1", mode: "compile" }, fx.ctx))
      .rejects.toThrow("STALE_WORKER_ATTEMPT")

    // Restore active worker, bind assignment to a different worktree path
    await writeWorkerRegistry(fx.registryFile, { ...reg, workers: [] })
    await writeFile(join(fx.root, ".opencode", "state", "worktrees.json"), JSON.stringify({
      version: 1,
      repo_root: fx.root,
      worktrees: [{
        assignment_id: "chk-a1",
        logical_parent_session_id: "orch-1",
        top_level_session_id: "worker-1",
        branch: "wt-1",
        worktree_path: join(fx.root, "other-wt"),
        cargo_target_dir: join(fx.root, "target-1"),
        phase: "active",
        terminal_session: false,
        integration_completed: false,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
        last_error: null,
      }],
    }))
    await expect(fx.hooks.tool.harness_check.execute({ assignment_id: "chk-a1", mode: "compile" }, fx.ctx))
      .rejects.toThrow("WORKTREE_MISMATCH")
  } finally {
    await fx.cleanup()
  }
})

test("buildIsolationArgv supports read-only workspace with external writable target dir", async () => {
  const targetDir = await mkdtemp(join(tmpdir(), "ro-target-"))
  try {
    const argv = buildIsolationArgv({
      command: "cargo",
      args: ["check", "--locked", "--offline"],
      cwd: "/tmp/ws",
      readOnlyWorkspace: true,
      writablePaths: [targetDir],
      allowNetwork: false,
    }, "/usr/bin/bwrap", "/tmp/empty-mask")
    const wsIdx = argv.indexOf("/tmp/ws")
    expect(argv[wsIdx - 1]).toBe("--ro-bind")
    const tIdx = argv.indexOf(targetDir)
    expect(argv[tIdx - 1]).toBe("--bind")
    expect(argv).toContain("--unshare-net")
  } finally {
    await rm(targetDir, { recursive: true, force: true })
  }
})

test("recordWorkPackageSelfCheck bounds storage, rejects stale lease, and stays separate from verification", () => {
  let reg = emptyWorkerRegistry()
  reg = registerWorkPackage(reg, {
    assignment_id: "a1",
    target_agent: "coder",
    objective: "obj",
    slice_id: "slice-01",
    input_paths: [],
    writable_paths: ["src/lib.rs"],
    expected_outputs: ["ok"],
    acceptance_criteria: ["ok"],
    verification_agent: "verifier",
  })
  reg = beginWorkPackageDispatch(reg, { assignmentID: "a1", dispatchNonce: "nonce-0002", dispatchLeaseEpoch: 2 })
  reg = commitWorkPackageDispatch(reg, { assignmentID: "a1", dispatchNonce: "nonce-0002", dispatchLeaseEpoch: 2, sessionID: "s1", agent: "coder" })
  reg = claimWorkerFiles(reg, {
    assignmentID: "a1",
    agent: "coder",
    sessionID: "s1",
    slice: { sliceId: "slice-01", filesByScope: { assigned_files: ["src/lib.rs"] } },
    files: ["src/lib.rs"],
  })

  const makeCheck = (i: number, epoch = 2): WorkerSelfCheckRecord => ({
    check_id: `chk-${i}`,
    assignment_id: "a1",
    session_id: "s1",
    agent: "coder",
    lease_epoch: epoch,
    mode: "compile",
    package_scope: "workspace",
    command: "cargo check --locked --offline",
    started_at: new Date().toISOString(),
    completed_at: new Date().toISOString(),
    duration_ms: 10,
    exit_code: 1,
    outcome: "failed",
    diagnostic_excerpt: "x".repeat(3_000),
  })

  expect(() => recordWorkPackageSelfCheck(reg, makeCheck(0, 1))).toThrow("STALE_LEASE_EPOCH")
  for (let i = 1; i <= 12; i++) {
    reg = recordWorkPackageSelfCheck(reg, makeCheck(i, 2))
  }
  const a = reg.assignments[0]
  expect(a.worker_self_checks?.length).toBe(10)
  expect(a.worker_self_checks?.[0].check_id).toBe("chk-3")
  expect(a.worker_self_checks?.[9].diagnostic_excerpt.length).toBe(2_000)
  expect(a.status).toBe("claimed")
  expect(a.verification_outcome ?? null).toBe(null)
  // submitWorkPackageResult remains unaffected
  reg = submitWorkPackageResult(reg, {
    assignmentID: "a1",
    agent: "coder",
    sessionID: "s1",
    summary: "done",
    changedPaths: ["src/lib.rs"],
    decisions: [],
    blockers: [],
    checksRun: ["harness_check compile failed"],
  })
  expect(reg.assignments[0].worker_result?.submitted_by).toBe("s1")
  expect(reg.assignments[0].worker_self_checks?.length).toBe(10)
})
