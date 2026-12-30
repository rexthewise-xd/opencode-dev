import { expect, test } from "bun:test"
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, symlinkSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import rustGate from "../../plugins/rust-gate"
import { emptyWorkerRegistry, type WorkerRecord, type WorkerRegistry } from "../../lib/worker-registry-core"

const activeState = `---
active: true
status: active
slice_id: slice-01
assigned_files:
  - src/lib.rs
  - src/other.rs
builder_files:
  - tests/lib_tests.rs
scaffolding_files:
  - src/new_module.rs
---
# Slice 01
`

function worker(sessionID: string, agent: string, files: string[]): WorkerRecord {
  const now = "2026-12-15T00:00:00.000Z"
  return {
    session_id: sessionID,
    agent,
    status: "active",
    slice_id: "slice-01",
    assignment_id: "task-" + sessionID,
    owned_files: files,
    parent_id: null,
    started_at: now,
    last_seen_at: now,
    last_event: "worker.files.claimed",
  }
}

function writeRegistry(root: string, workers: WorkerRecord[]) {
  const registry: WorkerRegistry = {
    ...emptyWorkerRegistry(),
    workers,
    assignments: workers.map((entry) => ({
      assignment_id: entry.assignment_id!,
      target_agent: entry.agent,
      objective: "Test fixture assignment",
      slice_id: entry.slice_id!,
      input_paths: [],
      writable_paths: [...entry.owned_files],
      expected_outputs: ["Updated test fixture"],
      acceptance_criteria: ["Focused Rust Gate assertion passes"],
      verification_agent: "verifier",
      status: "claimed" as const,
      claimed_session_id: entry.session_id,
      created_at: entry.started_at,
      updated_at: entry.last_seen_at,
    })),
  }
  writeFileSync(join(root, ".opencode", "state", "worker-registry.json"), JSON.stringify(registry))
}

function writeSchedulerState(root: string, taskId: string, sessionId: string, leaseEpoch: number, activeLeaseEpoch = leaseEpoch, status = "running") {
  writeFileSync(join(root, ".opencode", "state", "scheduler.json"), JSON.stringify({
    version: 1,
    admission_paused: false,
    capacity: { total_slots: 4, reserved: { coordinator: 0, verifier: 1, recovery: 1 } },
    tasks: [{
      task_id: taskId,
      depends_on: [],
      role: "worker",
      slots: 1,
      priority: 0,
      status,
      sequence: 1,
      lease_epoch: leaseEpoch,
      active_attempt: { attempt: activeLeaseEpoch, lease_epoch: activeLeaseEpoch, session_id: sessionId },
      reason: null,
    }],
    decisions: [],
  }))
}

async function withGate(run: (before: (event: any) => Promise<void>, root: string) => Promise<void>) {
  const root = mkdtempSync(join(tmpdir(), "rust-gate-policy-"))
  mkdirSync(join(root, "src"), { recursive: true })
  mkdirSync(join(root, "tests"), { recursive: true })
  mkdirSync(join(root, ".opencode", "state"), { recursive: true })
  for (const file of ["src/lib.rs", "src/other.rs", "src/new_module.rs", "other/lib.rs", "tests/lib_tests.rs"]) {
    const target = join(root, file)
    mkdirSync(join(target, ".."), { recursive: true })
    writeFileSync(target, "// fixture\n")
  }
  const hooks: Record<string, (event: any) => Promise<void>> = {}
  const ctx = {
    location: { directory: root },
    tool: { hook: async (name: string, callback: (event: any) => Promise<void>) => { hooks[name] = callback; return { dispose() {} } } },
    event: { subscribe: async function* () {} },
  }
  try {
    await rustGate.setup(ctx as any)
    await run(hooks["execute.before"], root)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

const coderEvent = (path: string, sessionID = "coder-1", tool = "edit") => ({
  sessionID, agent: "coder", tool, input: { filePath: path },
})
const builderEvent = (path: string, sessionID = "builder-1") => ({
  sessionID, agent: "builder", tool: "edit", input: { filePath: path },
})

test("Coder requires one active slice and an exact current-session reservation", async () => {
  await withGate(async (before, root) => {
    await expect(before(coderEvent("src/lib.rs"))).rejects.toThrow("exactly one active")
    writeFileSync(join(root, ".opencode", "state", "slice-01.md"), activeState)
    await expect(before(coderEvent("src/lib.rs"))).rejects.toThrow("missing or unreadable")
    writeRegistry(root, [worker("coder-1", "coder", ["src/lib.rs"])])
    await expect(before(coderEvent("src/lib.rs"))).resolves.toBeUndefined()
    await expect(before(coderEvent("src/other.rs"))).rejects.toThrow("No active reservation")
    await expect(before(coderEvent("src/lib.rs", "other-session"))).rejects.toThrow("No active reservation")
  })
})

test("Builder may modify only its declared scopes and exact reserved task files", async () => {
  await withGate(async (before, root) => {
    writeFileSync(join(root, ".opencode", "state", "slice-01.md"), activeState)
    writeRegistry(root, [worker("builder-1", "builder", ["tests/lib_tests.rs", "src/new_module.rs"])])
    await expect(before(builderEvent("src/lib.rs"))).rejects.toThrow("not in its declared active-slice resource scopes")
    await expect(before(builderEvent("tests/lib_tests.rs"))).resolves.toBeUndefined()
    await expect(before(builderEvent("src/new_module.rs"))).resolves.toBeUndefined()
  })
})

test("AST replacement requires explicit file paths and is checked like a write", async () => {
  await withGate(async (before, root) => {
    writeFileSync(join(root, ".opencode", "state", "slice-01.md"), activeState)
    writeRegistry(root, [worker("coder-1", "coder", ["src/lib.rs"])])
    await expect(before({ ...coderEvent("src/lib.rs"), tool: "ast_grep_replace", input: { apply: true, pattern: "x", rewrite: "y" } }))
      .rejects.toThrow("explicit non-empty paths")
    await expect(before({ ...coderEvent("other/lib.rs"), tool: "ast_grep_replace", input: { apply: true, paths: ["other/lib.rs"], pattern: "x", rewrite: "y" } }))
      .rejects.toThrow("not in its declared active-slice resource scopes")
    await expect(before({ ...coderEvent("src/lib.rs"), tool: "ast_grep_replace", input: { apply: true, paths: ["src/lib.rs"], pattern: "x", rewrite: "y" } }))
      .resolves.toBeUndefined()
  })
})

test("multiple active slices fail closed", async () => {
  await withGate(async (before, root) => {
    writeFileSync(join(root, ".opencode", "state", "slice-01.md"), activeState)
    writeFileSync(join(root, ".opencode", "state", "slice-02.md"), activeState.replaceAll("slice-01", "slice-02"))
    await expect(before(coderEvent("src/lib.rs"))).rejects.toThrow("exactly one active")
  })
})

test("symlink targets outside the workspace are denied before ownership checks", async () => {
  await withGate(async (before, root) => {
    const outside = join(tmpdir(), "rust-gate-outside-" + Date.now() + ".rs")
    try {
      writeFileSync(outside, "// outside\n")
      symlinkSync(outside, join(root, "src", "escape.rs"))
      const state = activeState.replace("src/lib.rs", "src/escape.rs")
      writeFileSync(join(root, ".opencode", "state", "slice-01.md"), state)
      await expect(before(coderEvent("src/escape.rs"))).rejects.toThrow("Symlink target escapes workspace")
    } finally {
      rmSync(outside, { force: true })
    }
  })
})

test("unknown write-like tools inherit exact slice ownership and target requirements", async () => {
  await withGate(async (before, root) => {
    writeFileSync(join(root, ".opencode", "state", "slice-01.md"), activeState)
    writeRegistry(root, [worker("coder-1", "coder", ["src/lib.rs"])])
    await expect(before({
      sessionID: "coder-1",
      agent: "coder",
      tool: "mcp__editor__bulk_replace",
      input: { path: "other/lib.rs", replacement: "changed" },
    })).rejects.toThrow("not in its declared active-slice resource scopes")
    await expect(before({
      sessionID: "coder-1",
      agent: "coder",
      tool: "mcp__editor__bulk_replace",
      input: { path: "src/lib.rs", replacement: "changed" },
    })).resolves.toBeUndefined()
    await expect(before({
      sessionID: "coder-1",
      agent: "coder",
      tool: "mcp__editor__bulk_replace",
      input: { replacement: "changed" },
    })).rejects.toThrow("no explicit file target")
  })
})

test("nested multi-file mutation tools are checked for every target", async () => {
  await withGate(async (before, root) => {
    writeFileSync(join(root, ".opencode", "state", "slice-01.md"), activeState)
    writeRegistry(root, [worker("coder-1", "coder", ["src/lib.rs", "src/other.rs"])])
    await expect(before({
      sessionID: "coder-1",
      agent: "coder",
      tool: "multi_edit",
      input: { edits: [{ filePath: "src/lib.rs", newText: "a" }, { filePath: "other/lib.rs", newText: "b" }] },
    })).rejects.toThrow("not in its declared active-slice resource scopes")
  })
})

test("unknown path-bearing tools are treated as mutations and require reservations", async () => {
  await withGate(async (before, root) => {
    writeFileSync(join(root, ".opencode", "state", "slice-01.md"), activeState)
    writeRegistry(root, [worker("coder-1", "coder", ["src/lib.rs"])])
    await expect(before({
      sessionID: "coder-1",
      agent: "coder",
      tool: "mcp__custom__file_operator",
      input: { path: "src/lib.rs", replacement: "changed" },
    })).resolves.toBeUndefined()
  })
})

test("concurrent active worker ownership blocks overlapping writes", async () => {
  await withGate(async (before, root) => {
    writeFileSync(join(root, ".opencode", "state", "slice-01.md"), activeState)
    writeRegistry(root, [
      worker("other-session", "coder", ["src/lib.rs"]),
      worker("coder-1", "coder", ["src/lib.rs"]),
    ])
    await expect(before(coderEvent("src/lib.rs"))).rejects.toThrow("Concurrent worker conflict")
  })
})

test("corrupt worker registry fails closed for Builder and Coder writes", async () => {
  await withGate(async (before, root) => {
    writeFileSync(join(root, ".opencode", "state", "slice-01.md"), activeState)
    writeFileSync(join(root, ".opencode", "state", "worker-registry.json"), "{broken")
    await expect(before(coderEvent("src/lib.rs"))).rejects.toThrow("missing or unreadable")
    await expect(before(builderEvent("tests/lib_tests.rs"))).rejects.toThrow("missing or unreadable")
  })
})

test("missing session identity fails closed", async () => {
  await withGate(async (before, root) => {
    writeFileSync(join(root, ".opencode", "state", "slice-01.md"), activeState)
    writeRegistry(root, [worker("coder-1", "coder", ["src/lib.rs"])])
    await expect(before({ agent: "coder", tool: "edit", input: { filePath: "src/lib.rs" } }))
      .rejects.toThrow("Missing session identity")
  })
})
test("read-only and unregistered agents cannot mutate workspace files", async () => {
  await withGate(async (before) => {
    await expect(before({ sessionID: "explorer-1", agent: "explorer", tool: "edit", input: { filePath: "src/lib.rs" } }))
      .rejects.toThrow("read-only agent 'explorer'")
    await expect(before({ sessionID: "future-agent-1", agent: "future-agent", tool: "edit", input: { filePath: "src/lib.rs" } }))
      .rejects.toThrow("unregistered agent 'future-agent'")
  })
})

test("Orchestrator is limited to its declared state and STATUS files; Root has no autonomous exemption", async () => {
  await withGate(async (before, root) => {
    await expect(before({ sessionID: "orch-1", agent: "orchestrator", tool: "edit", input: { filePath: ".opencode/state/updated.md" } }))
      .resolves.toBeUndefined()
    await expect(before({ sessionID: "orch-1", agent: "orchestrator", tool: "edit", input: { filePath: "src/lib.rs" } }))
      .rejects.toThrow("Orchestrator may edit only")
    // Root has no blanket exemption by default: an autonomous root session cannot
    // use the root name to bypass the exact ownership/slice gate.
    await expect(before({ sessionID: "root-1", agent: "root", tool: "edit", input: { filePath: "src/lib.rs" } }))
      .rejects.toThrow()
  })
})

test("Root can modify outside the workspace without OPENCODE_DEV_ADMIN, non-root cannot", async () => {
  const outsideDir = mkdtempSync(join(tmpdir(), "rust-gate-outside-"))
  const outsideFile = join(outsideDir, "note.txt")
  try {
    await withGate(async (before) => {
      await expect(before({ sessionID: "root-out", agent: "root", tool: "write", input: { filePath: outsideFile } }))
        .resolves.toBeUndefined()
      await expect(before({ sessionID: "coder-out", agent: "coder", tool: "write", input: { filePath: outsideFile } }))
        .rejects.toThrow("out-of-workspace mutation target")
      await expect(before({ sessionID: "orch-out", agent: "orchestrator", tool: "write", input: { filePath: outsideFile } }))
        .rejects.toThrow("out-of-workspace mutation target")
    })
  } finally {
    rmSync(outsideDir, { recursive: true, force: true })
  }
})

test("Root only regains full scope under the explicit admin escape hatch", async () => {
  const previous = process.env.OPENCODE_DEV_ADMIN
  process.env.OPENCODE_DEV_ADMIN = "1"
  try {
    // withGate calls rustGate.setup again so the reloaded ADMIN_ESCAPE applies.
    await withGate(async (before) => {
      await expect(before({ sessionID: "root-2", agent: "root", tool: "edit", input: { filePath: "src/lib.rs" } }))
        .resolves.toBeUndefined()
    })
  } finally {
    if (previous === undefined) delete process.env.OPENCODE_DEV_ADMIN
    else process.env.OPENCODE_DEV_ADMIN = previous
  }
})
test("Rust Gate rejects a worker whose registered package file set differs from its reservation", async () => {
  await withGate(async (before, root) => {
    writeFileSync(join(root, ".opencode", "state", "slice-01.md"), activeState)
    writeRegistry(root, [worker("coder-1", "coder", ["src/lib.rs"])])
    const registryPath = join(root, ".opencode", "state", "worker-registry.json")
    const registry = JSON.parse(readFileSync(registryPath, "utf8"))
    registry.assignments[0].writable_paths = ["src/other.rs"]
    writeFileSync(registryPath, JSON.stringify(registry))
    await expect(before(coderEvent("src/lib.rs"))).rejects.toThrow("does not match a registered, claimed work package")
  })
})


test("harness_claim reservation is not blocked by the pre-existing file-ownership gate", async () => {
  await withGate(async (before) => {
    await expect(before({
      sessionID: "coder-claim-smoke",
      agent: "coder",
      tool: "harness_claim",
      input: {
        assignment_id: "smoke-claim",
        slice_id: "slice-01",
        files: ["src/lib.rs"],
      },
    })).resolves.toBeUndefined()
  })
})

test("rust-gate fences stale lease epochs and mismatched scheduler sessions (Phase 2)", async () => {
  await withGate(async (before, root) => {
    writeFileSync(join(root, ".opencode", "state", "slice-01.md"), activeState)
    writeRegistry(root, [worker("coder-1", "coder", ["src/lib.rs"])])
    writeSchedulerState(root, "task-coder-1", "coder-1", 2, 1, "running")
    await expect(before(coderEvent("src/lib.rs"))).rejects.toThrow("STALE_LEASE_EPOCH")
    writeSchedulerState(root, "task-coder-1", "coder-2", 2, 2, "running")
    await expect(before(coderEvent("src/lib.rs"))).rejects.toThrow("STALE_LEASE_EPOCH")
    writeSchedulerState(root, "task-coder-1", "coder-1", 2, 2, "running")
    await expect(before(coderEvent("src/lib.rs"))).resolves.toBeUndefined()
  })
})
