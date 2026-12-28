import { expect, test } from "bun:test"
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import workerRegistryPlugin from "../../plugins/worker-registry"
import {
  applyWorkerEvent,
  abandonWorkPackage,
  beginWorkPackageDispatch,
  buildWorkerConflicts,
  claimWorkerFiles,
  commitWorkPackageDispatch,
  dispatchWorkPackage,
  emptyWorkerRegistry,
  failWorkPackageDispatch,
  markWorkPackageDispatchAmbiguous,
  reconcileWorkPackageDispatch,
  recordWorkPackageVerification,
  registerWorkPackage,
  submitWorkPackageResult,
  mergeWorkerRegistries,
  normalizeWorkerRegistry,
  reconcileWorker,
} from "../../lib/worker-registry-core"
import {
  readWorkerRegistry,
  updateWorkerRegistry,
  writeWorkerRegistry,
} from "../../lib/worker-registry-store"

const slice = {
  sliceId: "slice-01",
  filesByScope: {
    assigned_files: ["src/lib.rs", "src/other.rs"],
    builder_files: ["tests/one.rs", "tests/two.rs"],
    scaffolding_files: ["src/new_module.rs"],
  },
}
const now = "2026-12-10T18:00:00.000Z"
const workerInput = (sessionID: string, agent: string, files: string[], assignmentID = sessionID) => ({
  sessionID,
  agent,
  slice,
  files,
  assignmentID,
})

function addPackage(registry: ReturnType<typeof emptyWorkerRegistry>, assignmentID: string, agent: string, files: string[], at = now) {
  return registerWorkPackage(registry, {
    assignment_id: assignmentID,
    target_agent: agent,
    objective: "Test-only focused assignment",
    slice_id: slice.sliceId,
    input_paths: [],
    writable_paths: files,
    expected_outputs: ["Updated assigned files"],
    acceptance_criteria: ["Focused checks pass"],
    verification_agent: "verifier",
  }, at)
}

function completeAssistantOutput(registry: ReturnType<typeof emptyWorkerRegistry>, sessionID: string, at = now) {
  registry = applyWorkerEvent(registry, {
    type: "session.text.ended",
    data: { sessionID, assistantMessageID: "test-final-message", text: "Implementation finished." },
  }, null, at)
  return applyWorkerEvent(registry, {
    type: "session.step.ended",
    data: { sessionID, assistantMessageID: "test-final-message", finish: "stop" },
  }, null, at)
}

test("worker lifecycle starts without implicit role-wide ownership", () => {
  let registry = emptyWorkerRegistry(now)
  registry = applyWorkerEvent(registry, { type: "session.step.started", data: { sessionID: "s1", agent: "coder" } }, slice, now)
  expect(registry.workers[0]).toMatchObject({
    session_id: "s1",
    agent: "coder",
    status: "active",
    slice_id: "slice-01",
    assignment_id: null,
    owned_files: [],
  })
  registry = applyWorkerEvent(registry, { type: "session.idle", data: { sessionID: "s1" } }, null, "2026-12-10T18:01:00.000Z")
  expect(registry.workers[0].status).toBe("idle")
  registry = applyWorkerEvent(registry, { type: "session.step.started", data: { sessionID: "s1", agent: "coder" } }, slice, "2026-12-10T18:02:00.000Z")
  registry = applyWorkerEvent(registry, { type: "session.execution.failed", data: { sessionID: "s1" } }, null, "2026-12-10T18:03:00.000Z")
  expect(registry.workers[0].status).toBe("failed")
  registry = applyWorkerEvent(registry, { type: "session.deleted", data: { sessionID: "s1" } }, null, "2026-12-10T18:04:00.000Z")
  expect(registry.workers[0].status).toBe("deleted")
})

test("workers claim only the exact files assigned to their work package", () => {
  let registry = emptyWorkerRegistry(now)
  registry = applyWorkerEvent(registry, { type: "session.step.started", data: { sessionID: "builder-1", agent: "builder" } }, slice, now)
  registry = applyWorkerEvent(registry, { type: "session.step.started", data: { sessionID: "builder-2", agent: "builder" } }, slice, now)
  expect(registry.workers.every((worker) => worker.owned_files.length === 0)).toBe(true)

  registry = addPackage(registry, "builder-1", "builder", ["tests/one.rs"], now)
  registry = addPackage(registry, "builder-2", "builder", ["tests/two.rs"], "2026-12-10T18:00:01.000Z")
  registry = claimWorkerFiles(registry, workerInput("builder-1", "builder", ["tests/one.rs"]), "2026-12-10T18:00:02.000Z")
  registry = claimWorkerFiles(registry, workerInput("builder-2", "builder", ["tests/two.rs"]), "2026-12-10T18:00:03.000Z")
  expect(registry.workers.find((worker) => worker.session_id === "builder-1")?.owned_files).toEqual(["tests/one.rs"])
  expect(registry.workers.find((worker) => worker.session_id === "builder-2")?.owned_files).toEqual(["tests/two.rs"])
  expect(registry.conflicts).toHaveLength(0)
})

test("overlapping claims are rejected atomically and do not mutate existing reservations", () => {
  let registry = emptyWorkerRegistry(now)
  registry = addPackage(registry, "builder-1", "builder", ["tests/one.rs"], now)
  registry = claimWorkerFiles(registry, workerInput("builder-1", "builder", ["tests/one.rs"]), "2026-12-10T18:00:01.000Z")
  expect(() => addPackage(registry, "builder-2", "builder", ["tests/one.rs"], "2026-12-10T18:00:02.000Z"))
    .toThrow("assignment reservation conflict")
  expect(() => claimWorkerFiles(registry, workerInput("builder-2", "builder", ["tests/one.rs"], "builder-1"), "2026-12-10T18:00:03.000Z"))
    .toThrow("already claimed")
  expect(registry.workers).toHaveLength(1)
  expect(registry.workers[0].owned_files).toEqual(["tests/one.rs"])
})

test("claims must be within the declared role scope and safe exact paths", () => {
  let registry = addPackage(emptyWorkerRegistry(now), "coder-test-scope", "coder", ["tests/one.rs"])
  expect(() => claimWorkerFiles(registry, workerInput("coder-1", "coder", ["tests/one.rs"], "coder-test-scope"), now))
    .toThrow("exceeds 'coder' slice scope")
  registry = addPackage(emptyWorkerRegistry(now), "coder-safe-path", "coder", ["src/lib.rs"])
  expect(() => claimWorkerFiles(registry, workerInput("coder-1", "coder", ["../secrets"], "coder-safe-path"), now))
    .toThrow("unsafe")
  registry = addPackage(emptyWorkerRegistry(now), "unknown-agent", "new-agent", ["src/lib.rs"])
  expect(() => claimWorkerFiles(registry, workerInput("unknown-1", "new-agent", ["src/lib.rs"], "unknown-agent"), now))
    .toThrow("no declared writable slice scope")
})

test("a repeated step event preserves the current session's same-slice exact reservation", () => {
  let registry = emptyWorkerRegistry(now)
  registry = applyWorkerEvent(registry, { type: "session.step.started", data: { sessionID: "coder-1", agent: "coder" } }, slice, now)
  registry = addPackage(registry, "coder-1", "coder", ["src/lib.rs"])
  registry = claimWorkerFiles(registry, workerInput("coder-1", "coder", ["src/lib.rs"]), "2026-12-10T18:00:01.000Z")
  registry = applyWorkerEvent(registry, { type: "session.step.started", data: { sessionID: "coder-1", agent: "coder" } }, slice, "2026-12-10T18:00:02.000Z")
  expect(registry.workers[0].owned_files).toEqual(["src/lib.rs"])
})

test("startup reconciliation uses live session outcome and preserves unknown state safely", () => {
  let registry = emptyWorkerRegistry(now)
  registry = applyWorkerEvent(registry, { type: "session.step.started", data: { sessionID: "s1", agent: "coder" } }, slice, now)
  const active = reconcileWorker(registry.workers[0], { time: { updated: 123 } })
  const idle = reconcileWorker(registry.workers[0], { time: { idle: 124 }, outcome: "succeeded" })
  const missing = reconcileWorker(registry.workers[0], null)
  expect(active.status).toBe("active")
  expect(idle.status).toBe("idle")
  expect(missing.status).toBe("stale")
})

test("registry normalization migrates version one/two entries without trusting legacy role-wide file claims", () => {
  const value = normalizeWorkerRegistry({
    version: 1,
    updated_at: now,
    workers: [{
      session_id: "s1", agent: "coder", status: "active", owned_files: ["src/lib.rs"],
      last_seen_at: now, started_at: now, parent_id: null, slice_id: "slice-01",
      last_event: "session.step.started",
    }],
  }, now)
  expect(value.workers).toHaveLength(1)
  expect(value.version).toBe(3)
  expect(value.assignments).toEqual([])
  expect(value.workers[0].assignment_id).toBeNull()
  expect(value.workers[0].owned_files).toEqual([])
  expect(value.workers[0].last_event).toBe("registry.v3.migration.requires_new_assignment")
  expect(value.assignments).toEqual([])
  expect(buildWorkerConflicts(value.workers)).toHaveLength(0)
})

test("cross-process registry merges preserve the newest session state", () => {
  let left = emptyWorkerRegistry(now)
  left = applyWorkerEvent(left, { type: "session.step.started", data: { sessionID: "s1", agent: "coder" } }, slice, now)
  let right = emptyWorkerRegistry(now)
  right = applyWorkerEvent(right, { type: "session.step.started", data: { sessionID: "s2", agent: "builder" } }, slice, now)
  const merged = mergeWorkerRegistries(left, right, "2026-12-10T18:01:00.000Z")
  expect(merged.workers.map((worker) => worker.session_id).sort()).toEqual(["s1", "s2"])
  const latest = applyWorkerEvent(left, { type: "session.idle", data: { sessionID: "s1" } }, null, "2026-12-10T18:02:00.000Z")
  const result = mergeWorkerRegistries(latest, right, "2026-12-10T18:03:00.000Z")
  expect(result.workers.find((worker) => worker.session_id === "s1")?.status).toBe("idle")
  expect(result.workers.find((worker) => worker.session_id === "s2")?.status).toBe("active")
})

test("mergeWorkerRegistries preserves claimed owned_files when an active step event has empty owned_files", () => {
  let claimed = addPackage(emptyWorkerRegistry(now), "task-merge-claim", "coder", ["src/lib.rs"], now)
  claimed = claimWorkerFiles(claimed, workerInput("coder-merge", "coder", ["src/lib.rs"], "task-merge-claim"), now)
  const staleStep = {
    ...claimed,
    workers: [{ ...claimed.workers[0], owned_files: [], last_event: "session.step.started", last_seen_at: "2026-12-10T18:00:05.000Z" }],
  }
  const merged = mergeWorkerRegistries(claimed, staleStep, "2026-12-10T18:00:05.000Z")
  expect(merged.workers[0].owned_files).toEqual(["src/lib.rs"])
  expect(merged.workers[0].assignment_id).toBe("task-merge-claim")
})

test("coordinatorSessionLineage bounds child count and nesting depth for rotation", async () => {
  const { coordinatorSessionLineage } = await import("../../lib/worker-registry-core")
  let reg = emptyWorkerRegistry(now)
  reg = {
    ...reg,
    workers: [
      { session_id: "orch-0", agent: "orchestrator", status: "active", slice_id: "s1", assignment_id: null, owned_files: [], parent_id: null, started_at: now, last_seen_at: now, last_event: "s" },
      { session_id: "orch-1", agent: "orchestrator", status: "active", slice_id: "s1", assignment_id: null, owned_files: [], parent_id: "orch-0", started_at: now, last_seen_at: now, last_event: "s" },
    ],
    assignments: Array.from({ length: 24 }, (_, idx) => ({
      assignment_id: "a-" + idx,
      target_agent: "coder",
      objective: "obj",
      slice_id: "s1",
      input_paths: [],
      writable_paths: ["src/f" + idx + ".rs"],
      expected_outputs: ["out"],
      acceptance_criteria: ["ok"],
      verification_agent: "verifier",
      status: "completed" as const,
      dispatch_session_id: "w-" + idx,
      dispatch_parent_session_id: "orch-0",
      claimed_session_id: "w-" + idx,
      created_at: now,
      updated_at: now,
    })),
  }
  const childBound = coordinatorSessionLineage(reg, "orch-0")
  expect(childBound.rotation_required).toBe(true)
  expect(childBound.child_count).toBe(24)
  const depthBound = coordinatorSessionLineage(reg, "orch-1", { maxChildren: 24, maxDepth: 1 })
  expect(depthBound.rotation_required).toBe(true)
  expect(depthBound.depth).toBe(1)
  const ok = coordinatorSessionLineage(reg, "orch-1", { maxChildren: 24, maxDepth: 3 })
  expect(ok.rotation_required).toBe(false)
})

test("cross-process merges prefer the fresher registry on equal timestamps", () => {
  let stale = emptyWorkerRegistry(now)
  stale = applyWorkerEvent(stale, { type: "session.step.started", data: { sessionID: "s1", agent: "coder" } }, slice, now)
  const fresh = reconcileWorker(stale.workers[0], { time: { idle: 1 }, outcome: "interrupted" })
  expect(fresh.last_seen_at).toBe(stale.workers[0].last_seen_at)
  const merged = mergeWorkerRegistries(stale, { ...stale, workers: [fresh] }, now)
  expect(merged.workers[0].status).toBe("interrupted")
})

test("registry store fails closed for missing or corrupt state unless initialization is explicit", async () => {
  const root = await mkdtemp(join(tmpdir(), "worker-registry-store-"))
  const file = join(root, "worker-registry.json")
  try {
    await expect(readWorkerRegistry(file)).rejects.toThrow()
    await expect(updateWorkerRegistry(file, (current) => current)).rejects.toThrow()
    await updateWorkerRegistry(file, (current) => current, true)
    expect((await readWorkerRegistry(file)).version).toBe(3)
    await writeFile(file, "{broken")
    await expect(readWorkerRegistry(file, true)).rejects.toThrow("corrupt")
    await expect(updateWorkerRegistry(file, (current) => current, true)).rejects.toThrow("corrupt")
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("concurrent registry updates serialize exact claims without losing workers", async () => {
  const root = await mkdtemp(join(tmpdir(), "worker-registry-atomic-"))
  const file = join(root, "worker-registry.json")
  try {
    await writeWorkerRegistry(file, emptyWorkerRegistry(now))
    await Promise.all([
      updateWorkerRegistry(file, (current) => {
        const prepared = addPackage(current, "builder-1", "builder", ["tests/one.rs"])
        return claimWorkerFiles(prepared, workerInput("builder-1", "builder", ["tests/one.rs"]))
      }),
      updateWorkerRegistry(file, (current) => {
        const prepared = addPackage(current, "builder-2", "builder", ["tests/two.rs"])
        return claimWorkerFiles(prepared, workerInput("builder-2", "builder", ["tests/two.rs"]))
      }),
    ])
    const registry = await readWorkerRegistry(file)
    expect(registry.workers.map((worker) => worker.session_id).sort()).toEqual(["builder-1", "builder-2"])
    await expect(updateWorkerRegistry(file, (current) => {
      const prepared = addPackage(current, "builder-3", "builder", ["tests/one.rs"])
      return claimWorkerFiles(prepared, workerInput("builder-3", "builder", ["tests/one.rs"]))
    })).rejects.toThrow("assignment reservation conflict")
    expect((await readWorkerRegistry(file)).workers).toHaveLength(2)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("two concurrent plugin instances persist worker sessions without implicit file claims", async () => {
  const root = await mkdtemp(join(tmpdir(), "worker-registry-cross-process-"))
  const stateDir = join(root, ".opencode", "state")
  await mkdir(stateDir, { recursive: true })
  await writeFile(join(stateDir, "slice-01.md"), [
    "---", "active: true", "status: active", "slice_id: slice-01",
    "assigned_files:", "  - src/lib.rs", "builder_files:", "  - tests/lib.rs", "---", "# Slice 01",
  ].join("\n"))
  const makeContext = (sessionID: string, agent: string) => ({
    location: { directory: root },
    event: {
      subscribe: async function* () {
        await new Promise((resolve) => setTimeout(resolve, 30))
        yield { type: "session.step.started", location: { directory: root }, data: { sessionID, agent } }
      },
    },
  })
  let cleanupA: any
  let cleanupB: any
  try {
    ;[cleanupA, cleanupB] = await Promise.all([
      workerRegistryPlugin.setup(makeContext("worker-a", "coder") as any),
      workerRegistryPlugin.setup(makeContext("worker-b", "builder") as any),
    ])
    await new Promise((resolve) => setTimeout(resolve, 450))
    await Promise.all([cleanupA?.(), cleanupB?.()])
    const registry = JSON.parse(await readFile(join(stateDir, "worker-registry.json"), "utf8"))
    expect(registry.workers.map((worker: any) => worker.session_id).sort()).toEqual(["worker-a", "worker-b"])
    expect(registry.workers.every((worker: any) => worker.owned_files.length === 0)).toBe(true)
    expect(registry.workers.find((worker: any) => worker.session_id === "worker-a").slice_id).toBe("slice-01")
    expect(registry.workers.find((worker: any) => worker.session_id === "worker-b").slice_id).toBe("slice-01")
    expect(registry.version).toBe(3)
    expect(registry.assignments).toEqual([])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
test("claims require a persisted validated package and its complete exact file list", () => {
  let registry = emptyWorkerRegistry(now)
  registry = applyWorkerEvent(registry, { type: "session.step.started", data: { sessionID: "coder-1", agent: "coder" } }, slice, now)
  expect(() => claimWorkerFiles(registry, workerInput("coder-1", "coder", ["src/lib.rs"], "missing-package"), now))
    .toThrow("no validated work package")

  registry = addPackage(registry, "task-exact", "coder", ["src/lib.rs", "src/other.rs"])
  expect(() => claimWorkerFiles(registry, workerInput("coder-1", "coder", ["src/lib.rs"], "task-exact"), now))
    .toThrow("do not exactly match")
  expect(() => claimWorkerFiles(registry, workerInput("coder-1", "coder", ["src/lib.rs", "src/other.rs", "src/extra.rs"], "task-exact"), now))
    .toThrow("do not exactly match")
  expect(() => claimWorkerFiles(registry, workerInput("coder-1", "builder", ["src/lib.rs", "src/other.rs"], "task-exact"), now))
    .toThrow("agent mismatch")
  expect(() => claimWorkerFiles(registry, { ...workerInput("coder-1", "coder", ["src/lib.rs", "src/other.rs"], "task-exact"), slice: { ...slice, sliceId: "slice-02" } }, now))
    .toThrow("slice mismatch")

  registry = claimWorkerFiles(registry, workerInput("coder-1", "coder", ["src/lib.rs", "src/other.rs"], "task-exact"), now)
  expect(registry.assignments[0]).toMatchObject({
    assignment_id: "task-exact",
    status: "claimed",
    claimed_session_id: "coder-1",
  })
  expect(registry.workers[0].owned_files).toEqual(["src/lib.rs", "src/other.rs"])
})
test("successful execution retains reservation for verification; verifier PASS releases it", () => {
  let registry = emptyWorkerRegistry(now)
  registry = addPackage(registry, "task-verify-pass", "coder", ["src/lib.rs"])
  registry = applyWorkerEvent(registry, {
    type: "session.step.started",
    data: { sessionID: "coder-1", agent: "coder" },
  }, slice, now)
  registry = claimWorkerFiles(registry, workerInput("coder-1", "coder", ["src/lib.rs"], "task-verify-pass"), now)
  registry = submitWorkPackageResult(registry, {
    assignmentID: "task-verify-pass",
    agent: "coder",
    sessionID: "coder-1",
    summary: "Implemented the requested adapter behavior.",
    changedPaths: ["src/lib.rs"],
    decisions: ["Preserved the existing public interface."],
    blockers: [],
    checksRun: ["cargo nextest run --package dru_daemon --locked: pass"],
  }, "2026-12-10T18:00:30.000Z")
  registry = completeAssistantOutput(registry, "coder-1", "2026-12-10T18:00:50.000Z")
  registry = applyWorkerEvent(registry, {
    type: "session.execution.succeeded",
    data: { sessionID: "coder-1" },
  }, null, "2026-12-10T18:01:00.000Z")
  expect(registry.assignments[0].status).toBe("ready_for_verification")
  expect(registry.workers[0].status).toBe("idle")

  expect(() => recordWorkPackageVerification(registry, {
    assignmentID: "task-verify-pass",
    agent: "explorer",
    sessionID: "explorer-1",
    outcome: "pass",
    evidence: ["cargo nextest passed"],
  })).toThrow("not the assigned verifier")

  registry = recordWorkPackageVerification(registry, {
    assignmentID: "task-verify-pass",
    agent: "verifier",
    sessionID: "verifier-1",
    outcome: "pass",
    evidence: ["cargo nextest: 100 passed", "clippy: clean"],
  }, "2026-12-10T18:02:00.000Z")
  expect(registry.assignments[0]).toMatchObject({
    status: "completed",
    verification_outcome: "pass",
    verified_by: "verifier-1",
  })
  const next = addPackage(registry, "task-after-pass", "coder", ["src/lib.rs"], "2026-12-10T18:03:00.000Z")
  expect(next.assignments.find((entry) => entry.assignment_id === "task-after-pass")?.status).toBe("ready")
})

test("verification FAIL and worker failure block the assignment and retain resource reservation", () => {
  let registry = emptyWorkerRegistry(now)
  registry = addPackage(registry, "task-verify-fail", "builder", ["tests/one.rs"])
  registry = applyWorkerEvent(registry, {
    type: "session.step.started",
    data: { sessionID: "builder-1", agent: "builder" },
  }, slice, now)
  registry = claimWorkerFiles(registry, workerInput("builder-1", "builder", ["tests/one.rs"], "task-verify-fail"), now)
  registry = submitWorkPackageResult(registry, {
    assignmentID: "task-verify-fail",
    agent: "builder",
    sessionID: "builder-1",
    summary: "Added focused regression tests.",
    changedPaths: ["tests/one.rs"],
    decisions: [],
    blockers: [],
    checksRun: ["cargo nextest run --no-run --package dru_daemon --locked: pass"],
  }, "2026-12-10T18:00:30.000Z")
  registry = completeAssistantOutput(registry, "builder-1", "2026-12-10T18:00:50.000Z")
  registry = applyWorkerEvent(registry, {
    type: "session.execution.succeeded",
    data: { sessionID: "builder-1" },
  }, null, "2026-12-10T18:01:00.000Z")
  registry = recordWorkPackageVerification(registry, {
    assignmentID: "task-verify-fail",
    agent: "verifier",
    sessionID: "verifier-1",
    outcome: "fail",
    evidence: ["nextest failed: tests/one.rs"],
  }, "2026-12-10T18:02:00.000Z")
  expect(registry.assignments[0].status).toBe("blocked")
  expect(() => addPackage(registry, "task-overlap-blocked", "builder", ["tests/one.rs"], "2026-12-10T18:03:00.000Z"))
    .toThrow("assignment reservation conflict")
})

test("Root/Orchestrator can abandon an unstarted or blocked package, never a resumable active worker", () => {
  let registry = addPackage(emptyWorkerRegistry(now), "task-unstarted", "coder", ["src/lib.rs"])
  registry = abandonWorkPackage(registry, {
    assignmentID: "task-unstarted",
    actor: "orchestrator",
    reason: "Dispatch cancelled before worker creation.",
  }, "2026-12-10T18:01:00.000Z")
  expect(registry.assignments[0].status).toBe("abandoned")
  registry = addPackage(registry, "task-reuse", "coder", ["src/lib.rs"], "2026-12-10T18:02:00.000Z")
  expect(registry.assignments[1].status).toBe("ready")

  registry = applyWorkerEvent(registry, {
    type: "session.step.started",
    data: { sessionID: "coder-2", agent: "coder" },
  }, slice, "2026-12-10T18:03:00.000Z")
  registry = claimWorkerFiles(registry, workerInput("coder-2", "coder", ["src/lib.rs"], "task-reuse"), "2026-12-10T18:04:00.000Z")
  expect(() => abandonWorkPackage(registry, {
    assignmentID: "task-reuse",
    actor: "root",
    reason: "Attempted unsafe close while worker still active.",
  })).toThrow("while its worker is active or its state is unknown")
})
test("registry lock timeout never steals or removes an existing lock", async () => {
  const root = await mkdtemp(join(tmpdir(), "worker-registry-lock-"))
  const file = join(root, "worker-registry.json")
  const lock = file + ".lock"
  const owner = JSON.stringify({ pid: process.pid, created_at: now })
  try {
    await writeWorkerRegistry(file, emptyWorkerRegistry(now))
    await writeFile(lock, owner)
    await expect(updateWorkerRegistry(file, (current) => current)).rejects.toThrow("will not delete another process's lock automatically")
    expect(await readFile(lock, "utf8")).toBe(owner)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
test("worker results are bound to the claimed session and exact writable paths", () => {
  let registry = emptyWorkerRegistry(now)
  registry = addPackage(registry, "task-result", "coder", ["src/lib.rs"])
  registry = applyWorkerEvent(registry, {
    type: "session.step.started",
    data: { sessionID: "coder-1", agent: "coder" },
  }, slice, now)
  registry = claimWorkerFiles(registry, workerInput("coder-1", "coder", ["src/lib.rs"], "task-result"), now)

  const resultInput = {
    assignmentID: "task-result",
    agent: "coder",
    sessionID: "coder-1",
    summary: "Updated adapter implementation.",
    changedPaths: ["src/lib.rs"],
    decisions: [],
    blockers: [],
    checksRun: [],
  }
  expect(() => submitWorkPackageResult(registry, { ...resultInput, sessionID: "other-session" }, now))
    .toThrow("identity does not match")
  expect(() => submitWorkPackageResult(registry, { ...resultInput, agent: "builder" }, now))
    .toThrow("identity does not match")
  expect(() => submitWorkPackageResult(registry, { ...resultInput, changedPaths: ["src/other.rs"] }, now))
    .toThrow("inside the exact registered writable_paths")

  registry = submitWorkPackageResult(registry, resultInput, now)
  expect(registry.assignments[0].worker_result).toMatchObject({
    summary: "Updated adapter implementation.",
    changed_paths: ["src/lib.rs"],
    submitted_by: "coder-1",
  })
})

test("successful worker without a persisted structured result is blocked from verification", () => {
  let registry = emptyWorkerRegistry(now)
  registry = addPackage(registry, "task-no-result", "coder", ["src/lib.rs"])
  registry = applyWorkerEvent(registry, {
    type: "session.step.started",
    data: { sessionID: "coder-1", agent: "coder" },
  }, slice, now)
  registry = claimWorkerFiles(registry, workerInput("coder-1", "coder", ["src/lib.rs"], "task-no-result"), now)
  registry = applyWorkerEvent(registry, {
    type: "session.execution.succeeded",
    data: { sessionID: "coder-1" },
  }, null, "2026-12-10T18:01:00.000Z")
  expect(registry.assignments[0].status).toBe("blocked")
  expect(() => recordWorkPackageVerification(registry, {
    assignmentID: "task-no-result",
    agent: "verifier",
    sessionID: "verifier-1",
    outcome: "pass",
    evidence: ["tests passed"],
  })).toThrow("not ready for verification")
})

test("truncated or empty assistant output blocks a submitted worker result", () => {
  for (const scenario of ["length", "empty"] as const) {
    const sessionID = "coder-" + scenario
    let registry = addPackage(emptyWorkerRegistry(now), "task-output-" + scenario, "coder", ["src/lib.rs"])
    registry = applyWorkerEvent(registry, {
      type: "session.step.started",
      data: { sessionID, agent: "coder" },
    }, slice, now)
    registry = claimWorkerFiles(registry, workerInput(sessionID, "coder", ["src/lib.rs"], "task-output-" + scenario), now)
    registry = submitWorkPackageResult(registry, {
      assignmentID: "task-output-" + scenario,
      agent: "coder",
      sessionID,
      summary: "Submitted a result before an incomplete final response.",
      changedPaths: ["src/lib.rs"],
      decisions: [],
      blockers: [],
      checksRun: [],
    }, now)
    registry = applyWorkerEvent(registry, {
      type: "session.text.ended",
      data: { sessionID, assistantMessageID: "incomplete-final", text: scenario === "empty" ? "" : "Partial output" },
    }, null, now)
    registry = applyWorkerEvent(registry, {
      type: "session.step.ended",
      data: { sessionID, assistantMessageID: "incomplete-final", finish: scenario === "empty" ? "stop" : "length" },
    }, null, now)
    registry = applyWorkerEvent(registry, {
      type: "session.execution.succeeded",
      data: { sessionID },
    }, null, now)
    expect(registry.assignments[0].status).toBe("blocked")
    expect(registry.assignments[0].close_reason).toContain(scenario === "empty" ? "empty or missing final text" : "finish=length")
  }
})
test("Root/Orchestrator may explicitly cancel a verification-pending package after the worker has exited", () => {
  let registry = addPackage(emptyWorkerRegistry(now), "task-cancel-verification", "coder", ["src/lib.rs"])
  registry = applyWorkerEvent(registry, {
    type: "session.step.started",
    data: { sessionID: "coder-verify-cancel", agent: "coder" },
  }, slice, now)
  registry = claimWorkerFiles(registry, workerInput("coder-verify-cancel", "coder", ["src/lib.rs"], "task-cancel-verification"), now)
  registry = submitWorkPackageResult(registry, {
    assignmentID: "task-cancel-verification",
    agent: "coder",
    sessionID: "coder-verify-cancel",
    summary: "Implementation complete; coordinator chose to cancel verification.",
    changedPaths: ["src/lib.rs"],
    decisions: [],
    blockers: [],
    checksRun: [],
  }, now)
  registry = completeAssistantOutput(registry, "coder-verify-cancel", "2026-12-10T18:00:50.000Z")
  registry = applyWorkerEvent(registry, {
    type: "session.execution.succeeded",
    data: { sessionID: "coder-verify-cancel" },
  }, null, "2026-12-10T18:01:00.000Z")
  expect(registry.assignments[0].status).toBe("ready_for_verification")
  registry = abandonWorkPackage(registry, {
    assignmentID: "task-cancel-verification",
    actor: "orchestrator",
    reason: "The coordinator explicitly cancelled this verification attempt.",
  }, "2026-12-10T18:02:00.000Z")
  expect(registry.assignments[0].status).toBe("abandoned")
})
test("dispatch binds a ready package to one child session before it can be claimed", () => {
  let registry = addPackage(emptyWorkerRegistry(now), "task-dispatch", "coder", ["src/lib.rs"])
  registry = dispatchWorkPackage(registry, {
    assignmentID: "task-dispatch",
    agent: "coder",
    sessionID: "child-001",
  }, "2026-12-10T18:00:10.000Z")
  expect(registry.assignments[0]).toMatchObject({
    status: "dispatched",
    dispatch_session_id: "child-001",
    claimed_session_id: null,
  })
  expect(() => claimWorkerFiles(registry, workerInput("child-002", "coder", ["src/lib.rs"], "task-dispatch"), now))
    .toThrow("was dispatched to session child-001")

  registry = applyWorkerEvent(registry, {
    type: "session.step.started",
    data: { sessionID: "child-001", agent: "coder" },
  }, slice, "2026-12-10T18:00:20.000Z")
  expect(registry.workers[0].assignment_id).toBe("task-dispatch")
  registry = claimWorkerFiles(registry, workerInput("child-001", "coder", ["src/lib.rs"], "task-dispatch"), "2026-12-10T18:00:30.000Z")
  expect(registry.assignments[0].status).toBe("claimed")
  expect(registry.assignments[0].claimed_session_id).toBe("child-001")
})

test("dispatch failure blocks the package and terminal child sessions are required before closeout", () => {
  let registry = addPackage(emptyWorkerRegistry(now), "task-dispatch-fail", "coder", ["src/lib.rs"])
  registry = dispatchWorkPackage(registry, {
    assignmentID: "task-dispatch-fail",
    agent: "coder",
    sessionID: "child-fail",
  }, now)
  registry = failWorkPackageDispatch(registry, {
    assignmentID: "task-dispatch-fail",
    sessionID: "child-fail",
    reason: "prompt_async returned a transport error",
  }, "2026-12-10T18:00:10.000Z")
  expect(registry.assignments[0].status).toBe("blocked")
  expect(registry.assignments[0].close_reason).toContain("Dispatch failed")
  registry.workers.push({
    session_id: "child-fail",
    agent: "coder",
    status: "stale",
    slice_id: slice.sliceId,
    assignment_id: "task-dispatch-fail",
    owned_files: [],
    parent_id: null,
    started_at: now,
    last_seen_at: now,
    last_event: "startup.reconcile.missing",
  })
  expect(() => abandonWorkPackage(registry, {
    assignmentID: "task-dispatch-fail",
    actor: "orchestrator",
    reason: "Prematurely free dispatch reservation.",
  })).toThrow("reconciled to idle/terminal")

  registry = applyWorkerEvent(registry, {
    type: "session.execution.interrupted",
    data: { sessionID: "child-fail" },
  }, null, "2026-12-10T18:00:20.000Z")
  registry = abandonWorkPackage(registry, {
    assignmentID: "task-dispatch-fail",
    actor: "orchestrator",
    reason: "Dispatch child session was confirmed interrupted.",
  }, "2026-12-10T18:00:30.000Z")
  expect(registry.assignments[0].status).toBe("abandoned")
})
test("worker-registry startup reconciles dispatched child sessions and blocks terminal failures", async () => {
  // Retention prunes non-active workers against the wall clock, so this test
  // anchors its event times to the current time instead of the shared fixture
  // constant. Otherwise an old hardcoded date silently expires the worker record
  // and the assertion fails days later.
  const reconcileNow = new Date().toISOString()
  const root = await mkdtemp(join(tmpdir(), "worker-registry-dispatch-reconcile-"))
  const state = join(root, ".opencode", "state")
  await mkdir(state, { recursive: true })
  const file = join(state, "worker-registry.json")
  let registry = addPackage(emptyWorkerRegistry(reconcileNow), "task-reconcile-dispatch", "coder", ["src/lib.rs"])
  registry = dispatchWorkPackage(registry, {
    assignmentID: "task-reconcile-dispatch",
    agent: "coder",
    sessionID: "child-reconcile",
  }, reconcileNow)
  await writeWorkerRegistry(file, registry)
  let cleanup: (() => Promise<void>) | undefined
  try {
    cleanup = await workerRegistryPlugin.setup({
      location: { directory: root },
      event: { subscribe: async function* () {} },
      session: {
        get: async ({ sessionID }: { sessionID: string }) => ({
          data: {
            id: sessionID,
            parentID: "root-session",
            time: { idle: 1 },
            outcome: "interrupted",
          },
        }),
      },
    }) as (() => Promise<void>)
    const persisted = await readWorkerRegistry(file)
    expect(persisted.assignments[0].status).toBe("blocked")
    expect(persisted.workers[0]).toMatchObject({
      session_id: "child-reconcile",
      agent: "coder",
      status: "interrupted",
      assignment_id: "task-reconcile-dispatch",
    })
  } finally {
    if (cleanup) await cleanup()
    await rm(root, { recursive: true, force: true })
  }
})
test("Root/Orchestrator can explicitly revoke a claimed package after its worker is idle", () => {
  let registry = addPackage(emptyWorkerRegistry(now), "task-revoke-idle", "coder", ["src/lib.rs"])
  registry = applyWorkerEvent(registry, {
    type: "session.step.started",
    data: { sessionID: "coder-idle", agent: "coder" },
  }, slice, now)
  registry = claimWorkerFiles(registry, workerInput("coder-idle", "coder", ["src/lib.rs"], "task-revoke-idle"), now)
  registry = applyWorkerEvent(registry, {
    type: "session.idle",
    data: { sessionID: "coder-idle" },
  }, slice, "2026-12-10T18:01:00.000Z")
  registry = abandonWorkPackage(registry, {
    assignmentID: "task-revoke-idle",
    actor: "orchestrator",
    reason: "Explicitly revoke a worker package after its session became idle.",
  }, "2026-12-10T18:02:00.000Z")
  expect(registry.assignments[0].status).toBe("abandoned")
})
test("late dispatch transport errors cannot downgrade or abort an already claimed worker", () => {
  let registry = addPackage(emptyWorkerRegistry(now), "task-dispatch-race", "coder", ["src/lib.rs"])
  registry = dispatchWorkPackage(registry, {
    assignmentID: "task-dispatch-race",
    agent: "coder",
    sessionID: "child-race",
  }, now)
  registry = applyWorkerEvent(registry, {
    type: "session.step.started",
    data: { sessionID: "child-race", agent: "coder" },
  }, slice, now)
  registry = claimWorkerFiles(registry, workerInput("child-race", "coder", ["src/lib.rs"], "task-dispatch-race"), now)
  const afterLateFailure = failWorkPackageDispatch(registry, {
    assignmentID: "task-dispatch-race",
    sessionID: "child-race",
    reason: "A delayed transport error arrived after the worker had claimed.",
  })
  expect(afterLateFailure.assignments[0].status).toBe("claimed")
  expect(afterLateFailure.assignments[0].close_reason).toBeNull()
  expect(afterLateFailure.workers[0].status).toBe("active")
})
test("session-start event preserves a claim that was persisted just before the event arrived", () => {
  let registry = addPackage(emptyWorkerRegistry(now), "task-claim-event-race", "coder", ["src/lib.rs"])
  registry = dispatchWorkPackage(registry, {
    assignmentID: "task-claim-event-race",
    agent: "coder",
    sessionID: "child-race",
  }, now)
  registry = claimWorkerFiles(registry, workerInput("child-race", "coder", ["src/lib.rs"], "task-claim-event-race"), now)
  registry = applyWorkerEvent(registry, {
    type: "session.step.started",
    data: { sessionID: "child-race", agent: "coder" },
  }, slice, "2026-12-10T18:00:10.000Z")
  expect(registry.workers[0]).toMatchObject({
    session_id: "child-race",
    agent: "coder",
    assignment_id: "task-claim-event-race",
    owned_files: ["src/lib.rs"],
  })
  registry = submitWorkPackageResult(registry, {
    assignmentID: "task-claim-event-race",
    agent: "coder",
    sessionID: "child-race",
    summary: "Completed the assigned implementation.",
    changedPaths: ["src/lib.rs"],
    decisions: [],
    blockers: [],
    checksRun: [],
  }, "2026-12-10T18:00:20.000Z")
  registry = completeAssistantOutput(registry, "child-race", "2026-12-10T18:00:25.000Z")
  registry = applyWorkerEvent(registry, {
    type: "session.execution.succeeded",
    data: { sessionID: "child-race" },
  }, null, "2026-12-10T18:00:30.000Z")
  expect(registry.assignments[0].status).toBe("ready_for_verification")
})

test("T-11: dispatch intent is persisted before session.create and committed by exact nonce", () => {
  let registry = addPackage(emptyWorkerRegistry(now), "task-two-phase", "coder", ["src/lib.rs"])
  registry = beginWorkPackageDispatch(registry, { assignmentID: "task-two-phase", dispatchNonce: "nonce-0001" }, now)
  const dispatching = registry.assignments.find((entry) => entry.assignment_id === "task-two-phase")!
  expect(dispatching.status).toBe("dispatching")
  expect(dispatching.dispatch_nonce).toBe("nonce-0001")
  expect(dispatching.dispatch_session_id).toBeNull()
  // A crash after session.create but before the commit would leave this state.
  // The same assignment cannot be redispatched blindly.
  expect(() => beginWorkPackageDispatch(registry, { assignmentID: "task-two-phase", dispatchNonce: "nonce-0002" }, now))
    .toThrow("unresolved dispatch intent")
  // Commit the exact nonce; the session is linked.
  registry = commitWorkPackageDispatch(registry, {
    assignmentID: "task-two-phase",
    dispatchNonce: "nonce-0001",
    sessionID: "child-two-phase",
    agent: "coder",
  }, now)
  expect(registry.assignments.find((entry) => entry.assignment_id === "task-two-phase")!.status).toBe("dispatched")
  // A different nonce cannot adopt the session (stale-intent fencing).
  registry = addPackage(emptyWorkerRegistry(now), "task-two-phase-2", "builder", ["tests/one.rs"])
  registry = beginWorkPackageDispatch(registry, { assignmentID: "task-two-phase-2", dispatchNonce: "nonce-0003" }, now)
  expect(() => commitWorkPackageDispatch(registry, {
    assignmentID: "task-two-phase-2",
    dispatchNonce: "nonce-other",
    sessionID: "child-x",
    agent: "builder",
  }, now)).toThrow("STALE_DISPATCH_NONCE")
})

test("T-11: an unprovable dispatch outcome is blocked, an adopted session is linked", () => {
  let registry = addPackage(emptyWorkerRegistry(now), "task-ambiguous", "coder", ["src/lib.rs"])
  registry = beginWorkPackageDispatch(registry, { assignmentID: "task-ambiguous", dispatchNonce: "nonce-amb" }, now)
  // Crash: session.create may have succeeded but the ID was never committed.
  // No blind redispatch; the operator reconciles.
  registry = reconcileWorkPackageDispatch(registry, {
    assignmentID: "task-ambiguous",
    dispatchNonce: "nonce-amb",
    provedSessionID: null,
    actor: "operator",
    reason: "session existence could not be proven after crash",
  }, now)
  expect(registry.assignments.find((entry) => entry.assignment_id === "task-ambiguous")!.status).toBe("blocked")
  expect(registry.assignments.find((entry) => entry.assignment_id === "task-ambiguous")!.close_reason).toContain("proven")

  // If the session is proved, it is adopted not redispatched.
  let adopted = addPackage(emptyWorkerRegistry(now), "task-adopt", "coder", ["src/lib.rs"])
  adopted = beginWorkPackageDispatch(adopted, { assignmentID: "task-adopt", dispatchNonce: "nonce-adopt" }, now)
  adopted = reconcileWorkPackageDispatch(adopted, {
    assignmentID: "task-adopt",
    dispatchNonce: "nonce-adopt",
    provedSessionID: "child-adopted",
    actor: "operator",
    reason: "session found by nonce",
  }, now)
  const adoptedAssignment = adopted.assignments.find((entry) => entry.assignment_id === "task-adopt")!
  expect(adoptedAssignment.status).toBe("dispatched")
  expect(adoptedAssignment.dispatch_session_id).toBe("child-adopted")
})

test("T-11: a failed session.create marks the intent ambiguous, never ready-again blob", () => {
  let registry = addPackage(emptyWorkerRegistry(now), "task-fail-create", "coder", ["src/lib.rs"])
  const nonce = "nonce-fail"
  registry = beginWorkPackageDispatch(registry, { assignmentID: "task-fail-create", dispatchNonce: nonce }, now)
  registry = markWorkPackageDispatchAmbiguous(registry, { assignmentID: "task-fail-create", dispatchNonce: nonce, reason: "create threw" }, now)
  const assignment = registry.assignments.find((entry) => entry.assignment_id === "task-fail-create")!
  expect(assignment.status).toBe("dispatching")
  expect(assignment.dispatch_ambiguous_reason).toContain("create threw")
  // Still not blindly redispatchable.
  expect(() => beginWorkPackageDispatch(registry, { assignmentID: "task-fail-create", dispatchNonce: "nonce-fail-2" }, now))
    .toThrow("unresolved dispatch intent")
})
