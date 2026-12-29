import { expect, test } from "bun:test"
import { existsSync } from "node:fs"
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
  reassignWorkPackage,
  recordWorkPackageVerification,
  registerWorkPackage,
  retryWorkPackage,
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
    expectedWorkerSessionID: "coder-1",
    expectedLeaseEpoch: 1,
    outcome: "pass",
    evidence: ["cargo nextest passed"],
  })).toThrow("not the assigned verifier")

  registry = recordWorkPackageVerification(registry, {
    assignmentID: "task-verify-pass",
    agent: "verifier",
    sessionID: "verifier-1",
    expectedWorkerSessionID: "coder-1",
    expectedLeaseEpoch: 1,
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
    expectedWorkerSessionID: "builder-1",
    expectedLeaseEpoch: 1,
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
test("registry lock timeout fails closed when a live owner holds the kernel flock and releases on SIGKILL", async () => {
  const { spawn } = await import("node:child_process")
  const { stat } = await import("node:fs/promises")
  const root = await mkdtemp(join(tmpdir(), "worker-registry-lock-"))
  const file = join(root, "worker-registry.json")
  const lock = file + ".lock"
  let child: ReturnType<typeof spawn> | null = null
  try {
    await writeWorkerRegistry(file, emptyWorkerRegistry(now))
    const holderScript = `
      import { withWorkerRegistryLock } from "./lib/worker-registry-store";
      await withWorkerRegistryLock(process.argv[1], async () => {
        console.log("LOCK_HELD");
        await new Promise((r) => setTimeout(r, 30000));
      });
    `
    child = spawn("bun", ["-e", holderScript, lock], { stdio: ["ignore", "pipe", "pipe"] })
    await new Promise<void>((resolveReady, rejectReady) => {
      child!.stdout!.on("data", (chunk) => {
        if (String(chunk).includes("LOCK_HELD")) resolveReady()
      })
      child!.once("exit", (code) => rejectReady(new Error("holder exited early: " + code)))
    })
    const inodeBefore = (await stat(lock)).ino

    // Live owner blocks competing caller until timeout; lock file is never unlinked.
    await expect(updateWorkerRegistry(file, (current) => current))
      .rejects.toThrow("exclusive operation lock timeout")

    // SIGKILL releases the kernel flock automatically without deleting or rotating the inode.
    child.kill("SIGKILL")
    await new Promise((r) => child!.once("exit", r))
    child = null
    expect(existsSync(lock)).toBe(true)
    expect((await stat(lock)).ino).toBe(inodeBefore)

    // Next caller acquires lock on the exact same stable inode.
    await updateWorkerRegistry(file, (current) => current)
    expect(existsSync(lock)).toBe(true)
    expect((await stat(lock)).ino).toBe(inodeBefore)

    // Exceptions release the kernel lock cleanly.
    await expect(updateWorkerRegistry(file, () => { throw new Error("boom") }))
      .rejects.toThrow("boom")
    await updateWorkerRegistry(file, (current) => current)
  } finally {
    if (child) {
      child.kill("SIGKILL")
      await new Promise((r) => child!.once("exit", r))
    }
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
    expectedWorkerSessionID: "coder-1",
    expectedLeaseEpoch: 1,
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
  expect(() => beginWorkPackageDispatch(registry, { assignmentID: "task-two-phase", dispatchNonce: "nonce-0001", dispatchLeaseEpoch: 0 }, now))
    .toThrow("dispatchLeaseEpoch")
  registry = beginWorkPackageDispatch(registry, { assignmentID: "task-two-phase", dispatchNonce: "nonce-0001", dispatchLeaseEpoch: 1 }, now)
  const dispatching = registry.assignments.find((entry) => entry.assignment_id === "task-two-phase")!
  expect(dispatching.status).toBe("dispatching")
  expect(dispatching.dispatch_nonce).toBe("nonce-0001")
  expect(dispatching.dispatch_lease_epoch).toBe(1)
  expect(dispatching.dispatch_session_id).toBeNull()
  // A crash after session.create but before the commit would leave this state.
  // The same assignment cannot be redispatched blindly.
  expect(() => beginWorkPackageDispatch(registry, { assignmentID: "task-two-phase", dispatchNonce: "nonce-0002", dispatchLeaseEpoch: 1 }, now))
    .toThrow("unresolved dispatch intent")
  // Mismatched lease epoch cannot commit even with the matching nonce.
  expect(() => commitWorkPackageDispatch(registry, {
    assignmentID: "task-two-phase",
    dispatchNonce: "nonce-0001",
    dispatchLeaseEpoch: 2,
    sessionID: "child-wrong-epoch",
    agent: "coder",
  }, now)).toThrow("STALE_LEASE_EPOCH")
  // Invalid epoch rejected before mutation.
  expect(() => commitWorkPackageDispatch(registry, {
    assignmentID: "task-two-phase",
    dispatchNonce: "nonce-0001",
    dispatchLeaseEpoch: 0,
    sessionID: "child-zero-epoch",
    agent: "coder",
  }, now)).toThrow("dispatchLeaseEpoch")
  // Commit the exact nonce and lease epoch; the session is linked.
  registry = commitWorkPackageDispatch(registry, {
    assignmentID: "task-two-phase",
    dispatchNonce: "nonce-0001",
    dispatchLeaseEpoch: 1,
    sessionID: "child-two-phase",
    agent: "coder",
  }, now)
  expect(registry.assignments.find((entry) => entry.assignment_id === "task-two-phase")!.status).toBe("dispatched")
  // A different nonce cannot adopt the session (stale-intent fencing).
  registry = addPackage(emptyWorkerRegistry(now), "task-two-phase-2", "builder", ["tests/one.rs"])
  registry = beginWorkPackageDispatch(registry, { assignmentID: "task-two-phase-2", dispatchNonce: "nonce-0003", dispatchLeaseEpoch: 1 }, now)
  expect(() => commitWorkPackageDispatch(registry, {
    assignmentID: "task-two-phase-2",
    dispatchNonce: "nonce-other",
    dispatchLeaseEpoch: 1,
    sessionID: "child-x",
    agent: "builder",
  }, now)).toThrow("STALE_DISPATCH_NONCE")
})

test("T-11: an unprovable dispatch outcome is blocked, an adopted session is linked", () => {
  let registry = addPackage(emptyWorkerRegistry(now), "task-ambiguous", "coder", ["src/lib.rs"])
  registry = beginWorkPackageDispatch(registry, { assignmentID: "task-ambiguous", dispatchNonce: "nonce-amb", dispatchLeaseEpoch: 1 }, now)
  // Crash: session.create may have succeeded but the ID was never committed.
  // No blind redispatch; the operator reconciles with matching lease epoch.
  expect(() => reconcileWorkPackageDispatch(registry, {
    assignmentID: "task-ambiguous",
    dispatchNonce: "nonce-amb",
    dispatchLeaseEpoch: 2,
    provedSessionID: null,
    actor: "operator",
    reason: "wrong epoch",
  }, now)).toThrow("STALE_LEASE_EPOCH")
  registry = reconcileWorkPackageDispatch(registry, {
    assignmentID: "task-ambiguous",
    dispatchNonce: "nonce-amb",
    dispatchLeaseEpoch: 1,
    provedSessionID: null,
    actor: "operator",
    reason: "session existence could not be proven after crash",
  }, now)
  expect(registry.assignments.find((entry) => entry.assignment_id === "task-ambiguous")!.status).toBe("blocked")
  expect(registry.assignments.find((entry) => entry.assignment_id === "task-ambiguous")!.close_reason).toContain("proven")

  // If the session is proved, it is adopted not redispatched.
  let adopted = addPackage(emptyWorkerRegistry(now), "task-adopt", "coder", ["src/lib.rs"])
  adopted = beginWorkPackageDispatch(adopted, { assignmentID: "task-adopt", dispatchNonce: "nonce-adopt", dispatchLeaseEpoch: 1 }, now)
  adopted = reconcileWorkPackageDispatch(adopted, {
    assignmentID: "task-adopt",
    dispatchNonce: "nonce-adopt",
    dispatchLeaseEpoch: 1,
    provedSessionID: "child-adopted",
    actor: "operator",
    reason: "session found by nonce",
  }, now)
  const adoptedAssignment = adopted.assignments.find((entry) => entry.assignment_id === "task-adopt")!
  expect(adoptedAssignment.status).toBe("dispatched")
  expect(adoptedAssignment.dispatch_session_id).toBe("child-adopted")

  // Legacy record with null dispatch_lease_epoch cannot be reconciled with an invented epoch.
  const legacy = {
    ...adopted,
    assignments: adopted.assignments.map((entry) => ({
      ...entry,
      status: "dispatching" as const,
      dispatch_nonce: "nonce-legacy",
      dispatch_lease_epoch: null,
      dispatch_session_id: null,
    })),
  }
  expect(() => reconcileWorkPackageDispatch(legacy, {
    assignmentID: "task-adopt",
    dispatchNonce: "nonce-legacy",
    dispatchLeaseEpoch: 1,
    provedSessionID: "child-legacy",
    actor: "operator",
    reason: "invented epoch",
  }, now)).toThrow("no persisted dispatch_lease_epoch")
})

test("T-11: a failed session.create marks the intent ambiguous, never ready-again blob", () => {
  let registry = addPackage(emptyWorkerRegistry(now), "task-fail-create", "coder", ["src/lib.rs"])
  const nonce = "nonce-fail"
  registry = beginWorkPackageDispatch(registry, { assignmentID: "task-fail-create", dispatchNonce: nonce, dispatchLeaseEpoch: 1 }, now)
  registry = markWorkPackageDispatchAmbiguous(registry, { assignmentID: "task-fail-create", dispatchNonce: nonce, reason: "create threw" }, now)
  const assignment = registry.assignments.find((entry) => entry.assignment_id === "task-fail-create")!
  expect(assignment.status).toBe("dispatching")
  expect(assignment.dispatch_ambiguous_reason).toContain("create threw")
  // Still not blindly redispatchable.
  expect(() => beginWorkPackageDispatch(registry, { assignmentID: "task-fail-create", dispatchNonce: "nonce-fail-2", dispatchLeaseEpoch: 1 }, now))
    .toThrow("unresolved dispatch intent")
})

async function runStartupReconcileFixture(opts: {
  assignmentId: string
  sessionId: string
  workerStatus?: "active" | "idle" | "failed" | "interrupted" | "deleted" | "stale" | "unknown"
  assignmentStatus?: "claimed" | "dispatched" | "blocked" | "abandoned"
  pendingStop?: boolean
  otherWorker?: { sessionId: string; status: "failed" | "interrupted" | "deleted" | "idle" }
  sessionGet: (args: { sessionID: string }) => Promise<any>
}) {
  const { addTasks, attachSession, emptyScheduler, requestStopAttempt, schedule } = await import("../../lib/scheduler-core")
  const { readScheduler, writeScheduler } = await import("../../lib/scheduler-store")
  const reconcileNow = new Date().toISOString()
  const root = await mkdtemp(join(tmpdir(), "wr-startup-pos-"))
  const stateDir = join(root, ".opencode", "state")
  await mkdir(stateDir, { recursive: true })
  const regFile = join(stateDir, "worker-registry.json")
  const schedFile = join(stateDir, "scheduler.json")

  let reg = addPackage(emptyWorkerRegistry(reconcileNow), opts.assignmentId, "coder", ["src/lib.rs"])
  reg = dispatchWorkPackage(reg, { assignmentID: opts.assignmentId, agent: "coder", sessionID: opts.sessionId }, reconcileNow)
  reg = {
    ...reg,
    assignments: reg.assignments.map((a) =>
      a.assignment_id === opts.assignmentId
        ? { ...a, status: opts.assignmentStatus ?? "dispatched", claimed_session_id: opts.assignmentStatus === "claimed" ? opts.sessionId : a.claimed_session_id }
        : a),
    workers: [
      ...(opts.workerStatus
        ? [{
            session_id: opts.sessionId,
            agent: "coder",
            status: opts.workerStatus,
            slice_id: "slice-1",
            assignment_id: opts.assignmentId,
            owned_files: opts.assignmentStatus === "claimed" ? ["src/lib.rs"] : [],
            parent_id: "root",
            started_at: reconcileNow,
            last_seen_at: reconcileNow,
            last_event: "session.step.ended",
          }]
        : []),
      ...(opts.otherWorker
        ? [{
            session_id: opts.otherWorker.sessionId,
            agent: "coder",
            status: opts.otherWorker.status,
            slice_id: "slice-1",
            assignment_id: opts.assignmentId,
            owned_files: [],
            parent_id: "root",
            started_at: reconcileNow,
            last_seen_at: reconcileNow,
            last_event: "session.execution." + opts.otherWorker.status,
          }]
        : []),
    ],
  }
  await writeWorkerRegistry(regFile, reg)

  let sched = emptyScheduler({ total_slots: 3, reserved: { coordinator: 0, verifier: 1, recovery: 1 } }, reconcileNow)
  sched = addTasks(sched, [{ task_id: opts.assignmentId, depends_on: [], role: "worker", slots: 1, priority: 0 }], reconcileNow)
  schedule(sched, reconcileNow)
  const epoch = sched.tasks[0].active_attempt!.lease_epoch
  attachSession(sched, opts.assignmentId, epoch, opts.sessionId, reconcileNow)
  if (opts.pendingStop) {
    requestStopAttempt(sched, opts.assignmentId, epoch, "blocked", "abort pending across restart", reconcileNow)
  }
  await writeScheduler(schedFile, sched)

  const cleanup = await workerRegistryPlugin.setup({
    location: { directory: root },
    event: { subscribe: async function* () {} },
    session: { get: opts.sessionGet },
  }) as (() => Promise<void>)
  const afterSched = await readScheduler(schedFile)
  const afterReg = await readWorkerRegistry(regFile)
  return {
    task: afterSched.tasks[0],
    assignment: afterReg.assignments[0],
    workers: afterReg.workers,
    cleanup: async () => {
      await cleanup()
      await rm(root, { recursive: true, force: true })
    },
  }
}

test("startup reconciliation retains slot when session.get throws or returns missing session", async () => {
  const thrown = await runStartupReconcileFixture({
    assignmentId: "task-get-throws",
    sessionId: "sess-throws",
    workerStatus: "active",
    assignmentStatus: "blocked",
    sessionGet: async () => { throw new Error("network error") },
  })
  try {
    expect(thrown.task.status).toBe("running")
    expect(thrown.task.active_attempt?.session_id).toBe("sess-throws")
    expect(thrown.assignment.status).toBe("blocked")
    expect(thrown.workers[0].status).toBe("stale")
  } finally {
    await thrown.cleanup()
  }

  const missing = await runStartupReconcileFixture({
    assignmentId: "task-get-null",
    sessionId: "sess-null",
    workerStatus: "unknown",
    assignmentStatus: "dispatched",
    sessionGet: async () => ({ data: null }),
  })
  try {
    expect(missing.task.status).toBe("running")
    expect(missing.task.active_attempt?.session_id).toBe("sess-null")
    expect(missing.assignment.status).toBe("dispatched")
  } finally {
    await missing.cleanup()
  }
})

test("startup reconciliation retains slot for blocked assignment whose worker is still active, releases when confirmed stopped", async () => {
  const stillActive = await runStartupReconcileFixture({
    assignmentId: "task-step-ended-active",
    sessionId: "sess-active",
    workerStatus: "active",
    assignmentStatus: "blocked",
    sessionGet: async ({ sessionID }) => ({ data: { id: sessionID, time: { updated: 1 } } }),
  })
  try {
    expect(stillActive.task.status).toBe("running")
    expect(stillActive.task.active_attempt?.session_id).toBe("sess-active")
    expect(stillActive.workers[0].status).toBe("active")
  } finally {
    await stillActive.cleanup()
  }

  const nowStopped = await runStartupReconcileFixture({
    assignmentId: "task-step-ended-stopped",
    sessionId: "sess-stopped",
    workerStatus: "active",
    assignmentStatus: "blocked",
    sessionGet: async ({ sessionID }) => ({ data: { id: sessionID, time: { idle: 2 }, outcome: "failed" } }),
  })
  try {
    expect(nowStopped.task.status).toBe("blocked")
    expect(nowStopped.task.active_attempt).toBeNull()
  } finally {
    await nowStopped.cleanup()
  }
})

test("startup reconciliation handles confirmed failed, interrupted, and idle outcomes and ignores other session IDs", async () => {
  for (const [status, get] of [
    ["failed", async ({ sessionID }: any) => ({ data: { id: sessionID, time: { idle: 1 }, outcome: "failed" } })],
    ["interrupted", async ({ sessionID }: any) => ({ data: { id: sessionID, time: { idle: 1 }, outcome: "interrupted" } })],
    ["idle", async ({ sessionID }: any) => ({ data: { id: sessionID, time: { idle: 1 } } })],
  ] as const) {
    const res = await runStartupReconcileFixture({
      assignmentId: "task-term-" + status,
      sessionId: "sess-term-" + status,
      workerStatus: "active",
      assignmentStatus: "dispatched",
      sessionGet: get,
    })
    try {
      expect(res.task.status).toBe("blocked")
      expect(res.task.active_attempt).toBeNull()
      expect(res.workers[0].status).toBe(status)
    } finally {
      await res.cleanup()
    }
  }

  const wrongSession = await runStartupReconcileFixture({
    assignmentId: "task-wrong-sess",
    sessionId: "sess-current",
    workerStatus: "active",
    assignmentStatus: "blocked",
    otherWorker: { sessionId: "sess-old", status: "failed" },
    sessionGet: async ({ sessionID }) => sessionID === "sess-old"
      ? { data: { id: sessionID, time: { idle: 1 }, outcome: "failed" } }
      : { data: { id: sessionID, time: { updated: 1 } } },
  })
  try {
    expect(wrongSession.task.status).toBe("running")
    expect(wrongSession.task.active_attempt?.session_id).toBe("sess-current")
  } finally {
    await wrongSession.cleanup()
  }
})

test("startup reconciliation releases slot for persisted deleted worker and ignores deleted worker with different session ID", async () => {
  let getCalls = 0
  const matchingDeleted = await runStartupReconcileFixture({
    assignmentId: "task-persisted-deleted",
    sessionId: "sess-deleted",
    workerStatus: "deleted",
    assignmentStatus: "blocked",
    pendingStop: true,
    sessionGet: async () => {
      getCalls += 1
      return { data: null }
    },
  })
  try {
    expect(getCalls).toBe(0)
    expect(matchingDeleted.workers[0].status).toBe("deleted")
    expect(matchingDeleted.task.status).toBe("blocked")
    expect(matchingDeleted.task.active_attempt).toBeNull()
  } finally {
    await matchingDeleted.cleanup()
  }

  const otherDeleted = await runStartupReconcileFixture({
    assignmentId: "task-other-deleted",
    sessionId: "sess-live",
    workerStatus: "active",
    assignmentStatus: "blocked",
    pendingStop: true,
    otherWorker: { sessionId: "sess-other-deleted", status: "deleted" },
    sessionGet: async ({ sessionID }) => ({ data: { id: sessionID, time: { updated: 1 } } }),
  })
  try {
    expect(otherDeleted.task.status).toBe("running")
    expect(otherDeleted.task.active_attempt?.session_id).toBe("sess-live")
    expect(otherDeleted.task.active_attempt?.stop_requested_at).toBeTruthy()
  } finally {
    await otherDeleted.cleanup()
  }
})

test("pending-stop attempt survives plugin restart until positive stop evidence arrives", async () => {
  const stillPending = await runStartupReconcileFixture({
    assignmentId: "task-pending-restart",
    sessionId: "sess-pending",
    workerStatus: "active",
    assignmentStatus: "blocked",
    pendingStop: true,
    sessionGet: async () => { throw new Error("timeout") },
  })
  try {
    expect(stillPending.task.status).toBe("running")
    expect(stillPending.task.active_attempt?.stop_requested_at).toBeTruthy()
    expect(stillPending.task.active_attempt?.stop_disposition).toBe("blocked")
  } finally {
    await stillPending.cleanup()
  }
})

async function runVerificationReplayFixture(opts: {
  assignmentId: string
  outcome: "pass" | "fail"
  verifiedWorkerSessionId?: string | null
  verifiedLeaseEpoch?: number | null
  workerSessionId?: string
  schedulerStatus?: "awaiting_verification" | "running" | "completed" | "blocked"
  schedulerEpoch?: number
  withDependent?: boolean
  activeAttemptSessionId?: string
}) {
  const { addTasks, attachSession, awaitVerification, emptyScheduler, schedule } = await import("../../lib/scheduler-core")
  const { readScheduler, writeScheduler } = await import("../../lib/scheduler-store")
  const { readFile } = await import("node:fs/promises")
  const replayNow = new Date().toISOString()
  const root = await mkdtemp(join(tmpdir(), "wr-replay-"))
  const stateDir = join(root, ".opencode", "state")
  await mkdir(stateDir, { recursive: true })
  const regFile = join(stateDir, "worker-registry.json")
  const schedFile = join(stateDir, "scheduler.json")
  const workerSess = opts.workerSessionId ?? "w-replay-1"

  let reg = addPackage(emptyWorkerRegistry(replayNow), opts.assignmentId, "coder", ["src/lib.rs"])
  reg = dispatchWorkPackage(reg, { assignmentID: opts.assignmentId, agent: "coder", sessionID: workerSess }, replayNow)
  reg = applyWorkerEvent(reg, { type: "session.step.started", data: { sessionID: workerSess, agent: "coder" } }, slice, replayNow)
  reg = claimWorkerFiles(reg, workerInput(workerSess, "coder", ["src/lib.rs"], opts.assignmentId), replayNow)
  reg = submitWorkPackageResult(reg, {
    assignmentID: opts.assignmentId, agent: "coder", sessionID: workerSess,
    summary: "done", changedPaths: ["src/lib.rs"], decisions: [], blockers: [], checksRun: [],
  }, replayNow)
  reg = completeAssistantOutput(reg, workerSess, replayNow)
  reg = applyWorkerEvent(reg, { type: "session.execution.succeeded", data: { sessionID: workerSess } }, null, replayNow)
  reg = recordWorkPackageVerification(reg, {
    assignmentID: opts.assignmentId, agent: "verifier", sessionID: "v-1",
    expectedWorkerSessionID: workerSess,
    expectedLeaseEpoch: opts.verifiedLeaseEpoch === undefined ? 1 : opts.verifiedLeaseEpoch as number,
    outcome: opts.outcome, evidence: ["replay evidence"],
  }, replayNow)
  if (opts.verifiedWorkerSessionId !== undefined) {
    reg = {
      ...reg,
      assignments: reg.assignments.map((a) =>
        a.assignment_id === opts.assignmentId
          ? { ...a, verified_worker_session_id: opts.verifiedWorkerSessionId }
          : a),
    }
  }
  await writeWorkerRegistry(regFile, reg)

  let sched = emptyScheduler({ total_slots: 4, reserved: { coordinator: 0, verifier: 1, recovery: 1 } }, replayNow)
  sched = addTasks(sched, [
    { task_id: opts.assignmentId, depends_on: [], role: "worker", slots: 1, priority: 0 },
    ...(opts.withDependent ? [{ task_id: "dep-" + opts.assignmentId, depends_on: [opts.assignmentId], role: "worker" as const, slots: 1, priority: 0 }] : []),
  ], replayNow)
  schedule(sched, replayNow)
  attachSession(sched, opts.assignmentId, 1, opts.activeAttemptSessionId ?? workerSess, replayNow)
  const targetStatus = opts.schedulerStatus ?? "awaiting_verification"
  if (targetStatus === "awaiting_verification") {
    awaitVerification(sched, opts.assignmentId, 1, replayNow)
  } else if (targetStatus === "completed" || targetStatus === "blocked") {
    awaitVerification(sched, opts.assignmentId, 1, replayNow)
    sched.tasks[0].status = targetStatus
  }
  if (opts.schedulerEpoch !== undefined) {
    sched.tasks[0].lease_epoch = opts.schedulerEpoch
    if (sched.tasks[0].active_attempt) sched.tasks[0].active_attempt.lease_epoch = opts.schedulerEpoch
  }
  await writeScheduler(schedFile, sched)

  const runSetup = async () => {
    const cleanup = await workerRegistryPlugin.setup({
      location: { directory: root },
      event: { subscribe: async function* () {} },
      session: { get: async ({ sessionID }: any) => ({ data: { id: sessionID, time: { idle: 1 }, outcome: "succeeded" } }) },
    }) as (() => Promise<void>)
    await cleanup()
  }

  return {
    root, regFile, schedFile, runSetup,
    readSched: () => readScheduler(schedFile),
    readReg: () => readWorkerRegistry(regFile),
    readSchedRaw: () => readFile(schedFile, "utf8"),
    cleanup: () => rm(root, { recursive: true, force: true }),
  }
}

test("startup replays interrupted PASS and FAIL verification and is idempotent", async () => {
  const passFx = await runVerificationReplayFixture({
    assignmentId: "task-replay-pass", outcome: "pass", withDependent: true,
  })
  try {
    await passFx.runSetup()
    const after1 = await passFx.readSched()
    expect(after1.tasks[0].status).toBe("completed")
    expect(after1.tasks[1].status).toBe("ready")
    const raw1 = await passFx.readSchedRaw()
    // Second startup is a harmless no-op.
    await passFx.runSetup()
    expect(await passFx.readSchedRaw()).toBe(raw1)
  } finally {
    await passFx.cleanup()
  }

  const failFx = await runVerificationReplayFixture({
    assignmentId: "task-replay-fail", outcome: "fail", withDependent: true,
  })
  try {
    await failFx.runSetup()
    const after = await failFx.readSched()
    expect(after.tasks[0].status).toBe("blocked")
    expect(after.tasks[1].status).toBe("blocked")
    // After startup repairs scheduler to blocked, retry succeeds consistently across both stores.
    const { executeGuardedControl } = await import("../../lib/operational-visibility")
    const retried = await executeGuardedControl({
      workspaceRoot: failFx.root, action: "retry_assignment", assignmentId: "task-replay-fail",
      actor: "orchestrator", reason: "retry after recovered FAIL",
    })
    expect(retried.status).toBe("ready")
    const r = await failFx.readReg()
    const s = await failFx.readSched()
    expect(r.assignments[0].status).toBe("ready")
    expect(r.assignments[0].verified_worker_session_id).toBeNull()
    expect(r.assignments[0].verified_lease_epoch).toBeNull()
    expect(s.tasks[0].status).toBe("ready")
  } finally {
    await failFx.cleanup()
  }
})

test("startup refuses verification replay on stale epoch, stale session, or missing identity fields", async () => {
  const staleEpoch = await runVerificationReplayFixture({
    assignmentId: "task-replay-stale-epoch", outcome: "pass", verifiedLeaseEpoch: 1, schedulerEpoch: 2,
  })
  try {
    await staleEpoch.runSetup()
    expect((await staleEpoch.readSched()).tasks[0].status).toBe("awaiting_verification")
  } finally {
    await staleEpoch.cleanup()
  }

  const staleSession = await runVerificationReplayFixture({
    assignmentId: "task-replay-stale-sess", outcome: "pass", verifiedWorkerSessionId: "w-other",
  })
  try {
    await staleSession.runSetup()
    expect((await staleSession.readSched()).tasks[0].status).toBe("awaiting_verification")
  } finally {
    await staleSession.cleanup()
  }

  const missingEpoch = await runVerificationReplayFixture({
    assignmentId: "task-replay-no-epoch", outcome: "pass", verifiedLeaseEpoch: 1,
  })
  try {
    // Strip verified_lease_epoch on disk to simulate a legacy/incomplete record.
    const raw = JSON.parse(await readFile(missingEpoch.regFile, "utf8"))
    raw.assignments[0].verified_lease_epoch = null
    await writeWorkerRegistry(missingEpoch.regFile, raw)
    await missingEpoch.runSetup()
    expect((await missingEpoch.readSched()).tasks[0].status).toBe("awaiting_verification")
  } finally {
    await missingEpoch.cleanup()
  }

  const runningMismatch = await runVerificationReplayFixture({
    assignmentId: "task-replay-run-mismatch", outcome: "pass", schedulerStatus: "running", activeAttemptSessionId: "w-other",
  })
  try {
    await runningMismatch.runSetup()
    expect((await runningMismatch.readSched()).tasks[0].status).toBe("running")
  } finally {
    await runningMismatch.cleanup()
  }

  const runningMatch = await runVerificationReplayFixture({
    assignmentId: "task-replay-run-match", outcome: "pass", schedulerStatus: "running",
  })
  try {
    await runningMatch.runSetup()
    expect((await runningMatch.readSched()).tasks[0].status).toBe("completed")
  } finally {
    await runningMatch.cleanup()
  }
})

test("retryWorkPackage and reassignWorkPackage clear stale worker_result and verification metadata", () => {
  const buildBlockedWithResult = (id: string, sessionId: string) => {
    let reg = addPackage(emptyWorkerRegistry(now), id, "coder", ["src/lib.rs"])
    reg = applyWorkerEvent(reg, { type: "session.step.started", data: { sessionID: sessionId, agent: "coder" } }, slice, now)
    reg = claimWorkerFiles(reg, workerInput(sessionId, "coder", ["src/lib.rs"], id), now)
    reg = submitWorkPackageResult(reg, {
      assignmentID: id, agent: "coder", sessionID: sessionId,
      summary: "old attempt result", changedPaths: ["src/lib.rs"], decisions: [], blockers: [], checksRun: [],
    }, now)
    reg = completeAssistantOutput(reg, sessionId, now)
    reg = applyWorkerEvent(reg, { type: "session.execution.succeeded", data: { sessionID: sessionId } }, null, now)
    reg = recordWorkPackageVerification(reg, {
      assignmentID: id, agent: "verifier", sessionID: "verifier-1", expectedWorkerSessionID: sessionId, expectedLeaseEpoch: 1, outcome: "fail", evidence: ["old fail"],
    }, now)
    return reg
  }

  const retried = retryWorkPackage(buildBlockedWithResult("task-retry-clear", "sess-1"), {
    assignmentID: "task-retry-clear", actor: "orchestrator", reason: "retry clean",
  }, now)
  expect(retried.assignments[0].status).toBe("ready")
  expect(retried.assignments[0].worker_result).toBeNull()
  expect(retried.assignments[0].verification_outcome).toBeNull()
  expect(retried.assignments[0].verification_evidence).toEqual([])
  expect(retried.assignments[0].verified_by).toBeNull()
  expect(retried.assignments[0].verified_at).toBeNull()

  const reassigned = reassignWorkPackage(buildBlockedWithResult("task-reassign-clear", "sess-2"), {
    assignmentID: "task-reassign-clear", actor: "orchestrator", targetAgent: "coder", reason: "reassign clean",
  }, now)
  expect(reassigned.assignments[0].status).toBe("ready")
  expect(reassigned.assignments[0].worker_result).toBeNull()
  expect(reassigned.assignments[0].verification_outcome).toBeNull()
  expect(reassigned.assignments[0].verification_evidence).toEqual([])
  expect(reassigned.assignments[0].verified_by).toBeNull()
  expect(reassigned.assignments[0].verified_at).toBeNull()
})

test("applyWorkerEvent requires worker_result.submitted_by to match the completing session", () => {
  let reg = addPackage(emptyWorkerRegistry(now), "task-prov-event", "coder", ["src/lib.rs"])
  reg = applyWorkerEvent(reg, { type: "session.step.started", data: { sessionID: "sess-new", agent: "coder" } }, slice, now)
  reg = claimWorkerFiles(reg, workerInput("sess-new", "coder", ["src/lib.rs"], "task-prov-event"), now)
  reg = {
    ...reg,
    assignments: reg.assignments.map((a) => ({
      ...a,
      worker_result: {
        summary: "stale", changed_paths: ["src/lib.rs"], decisions: [], blockers: [], checks_run: [],
        submitted_at: now, submitted_by: "sess-old",
      },
    })),
  }
  reg = completeAssistantOutput(reg, "sess-new", now)
  const blocked = applyWorkerEvent(reg, { type: "session.execution.succeeded", data: { sessionID: "sess-new" } }, null, now)
  expect(blocked.assignments[0].status).toBe("blocked")
  expect(blocked.assignments[0].close_reason).toContain("current session")

  let valid = addPackage(emptyWorkerRegistry(now), "task-prov-ok", "coder", ["src/lib.rs"])
  valid = applyWorkerEvent(valid, { type: "session.step.started", data: { sessionID: "sess-cur", agent: "coder" } }, slice, now)
  valid = claimWorkerFiles(valid, workerInput("sess-cur", "coder", ["src/lib.rs"], "task-prov-ok"), now)
  valid = submitWorkPackageResult(valid, {
    assignmentID: "task-prov-ok", agent: "coder", sessionID: "sess-cur",
    summary: "current result", changedPaths: ["src/lib.rs"], decisions: [], blockers: [], checksRun: [],
  }, now)
  valid = completeAssistantOutput(valid, "sess-cur", now)
  valid = applyWorkerEvent(valid, { type: "session.execution.succeeded", data: { sessionID: "sess-cur" } }, null, now)
  expect(valid.assignments[0].status).toBe("ready_for_verification")
})

test("startup reconciliation rejects stale worker_result provenance on succeeded session", async () => {
  const reconcileNow = new Date().toISOString()
  const root = await mkdtemp(join(tmpdir(), "wr-prov-startup-"))
  const stateDir = join(root, ".opencode", "state")
  await mkdir(stateDir, { recursive: true })
  const regFile = join(stateDir, "worker-registry.json")

  let reg = addPackage(emptyWorkerRegistry(reconcileNow), "task-prov-startup", "coder", ["src/lib.rs"])
  reg = dispatchWorkPackage(reg, { assignmentID: "task-prov-startup", agent: "coder", sessionID: "sess-new" }, reconcileNow)
  reg = claimWorkerFiles(reg, workerInput("sess-new", "coder", ["src/lib.rs"], "task-prov-startup"), reconcileNow)
  const raw = {
    ...reg,
    assignments: reg.assignments.map((a) => ({
      ...a,
      worker_result: {
        summary: "stale result", changed_paths: ["src/lib.rs"], decisions: [], blockers: [], checks_run: [],
        submitted_at: reconcileNow, submitted_by: "sess-old",
      },
    })),
  }
  const { writeFile } = await import("node:fs/promises")
  await writeFile(regFile, JSON.stringify(raw, null, 2))
  await expect(workerRegistryPlugin.setup({
    location: { directory: root },
    event: { subscribe: async function* () {} },
    session: { get: async ({ sessionID }: any) => ({ data: { id: sessionID, time: { idle: 1 }, outcome: "succeeded" } }) },
  })).rejects.toThrow("malformed")
  await rm(root, { recursive: true, force: true })
})

test("recordWorkPackageVerification rejects mismatched submitted_by provenance", () => {
  let reg = addPackage(emptyWorkerRegistry(now), "task-verify-prov", "coder", ["src/lib.rs"])
  reg = applyWorkerEvent(reg, { type: "session.step.started", data: { sessionID: "sess-cur", agent: "coder" } }, slice, now)
  reg = claimWorkerFiles(reg, workerInput("sess-cur", "coder", ["src/lib.rs"], "task-verify-prov"), now)
  reg = {
    ...reg,
    assignments: reg.assignments.map((a) => ({
      ...a,
      status: "ready_for_verification" as const,
      worker_result: {
        summary: "stale", changed_paths: ["src/lib.rs"], decisions: [], blockers: [], checks_run: [],
        submitted_at: now, submitted_by: "sess-old",
      },
    })),
  }
  expect(() => recordWorkPackageVerification(reg, {
    assignmentID: "task-verify-prov", agent: "verifier", sessionID: "verifier-1", expectedWorkerSessionID: "sess-cur", expectedLeaseEpoch: 1, outcome: "pass", evidence: ["ok"],
  }, now)).toThrow("provenance mismatch")
  expect(() => recordWorkPackageVerification(reg, {
    assignmentID: "task-verify-prov", agent: "verifier", sessionID: "verifier-1", expectedWorkerSessionID: "sess-old", expectedLeaseEpoch: 1, outcome: "pass", evidence: ["ok"],
  }, now)).toThrow("STALE_WORKER_ATTEMPT")
  expect(() => recordWorkPackageVerification(reg, {
    assignmentID: "task-verify-prov", agent: "verifier", sessionID: "verifier-1", expectedWorkerSessionID: "", expectedLeaseEpoch: 1, outcome: "pass", evidence: ["ok"],
  }, now)).toThrow("expected_worker_session_id")
  expect(() => recordWorkPackageVerification(reg, {
    assignmentID: "task-verify-prov", agent: "verifier", sessionID: "verifier-1", expectedWorkerSessionID: "sess-cur", expectedLeaseEpoch: 0, outcome: "pass", evidence: ["ok"],
  }, now)).toThrow("expected_lease_epoch")
  // Registry assignment must remain completely unmodified after all rejected calls.
  expect(reg.assignments[0].status).toBe("ready_for_verification")
  expect(reg.assignments[0].verification_outcome ?? null).toBeNull()
  expect(reg.assignments[0].verified_by ?? null).toBeNull()
})

test("previous session cannot submit a result after retry and new session claim", () => {
  let reg = addPackage(emptyWorkerRegistry(now), "task-late-submit", "coder", ["src/lib.rs"])
  reg = applyWorkerEvent(reg, { type: "session.step.started", data: { sessionID: "sess-1", agent: "coder" } }, slice, now)
  reg = claimWorkerFiles(reg, workerInput("sess-1", "coder", ["src/lib.rs"], "task-late-submit"), now)
  reg = applyWorkerEvent(reg, { type: "session.execution.failed", data: { sessionID: "sess-1" } }, null, now)
  reg = retryWorkPackage(reg, { assignmentID: "task-late-submit", actor: "orchestrator", reason: "retry" }, now)
  reg = applyWorkerEvent(reg, { type: "session.step.started", data: { sessionID: "sess-2", agent: "coder" } }, slice, now)
  reg = claimWorkerFiles(reg, workerInput("sess-2", "coder", ["src/lib.rs"], "task-late-submit"), now)
  expect(() => submitWorkPackageResult(reg, {
    assignmentID: "task-late-submit", agent: "coder", sessionID: "sess-1",
    summary: "late stale result", changedPaths: ["src/lib.rs"], decisions: [], blockers: [], checksRun: [],
  }, now)).toThrow("does not match the claimed assignment session")
})

async function runRetryReplayFixture(opts: {
  assignmentId: string
  markerEpoch: number
  schedulerStatus: "blocked" | "ready" | "pending" | "running"
  schedulerEpoch: number
  assignmentStatus?: "ready" | "blocked"
  missingSchedulerTask?: boolean
}) {
  const { addTasks, emptyScheduler, schedule } = await import("../../lib/scheduler-core")
  const { readScheduler, writeScheduler } = await import("../../lib/scheduler-store")
  const replayNow = new Date().toISOString()
  const root = await mkdtemp(join(tmpdir(), "wr-retry-replay-"))
  const stateDir = join(root, ".opencode", "state")
  await mkdir(stateDir, { recursive: true })
  const regFile = join(stateDir, "worker-registry.json")
  const schedFile = join(stateDir, "scheduler.json")

  let reg = addPackage(emptyWorkerRegistry(replayNow), opts.assignmentId, "coder", ["src/lib.rs"])
  reg = dispatchWorkPackage(reg, { assignmentID: opts.assignmentId, agent: "coder", sessionID: "w-retry-1" }, replayNow)
  reg = applyWorkerEvent(reg, { type: "session.execution.failed", data: { sessionID: "w-retry-1" } }, null, replayNow)
  reg = retryWorkPackage(reg, { assignmentID: opts.assignmentId, actor: "orchestrator", reason: "retry replay", retryFromLeaseEpoch: opts.markerEpoch }, replayNow)
  if (opts.assignmentStatus && opts.assignmentStatus !== "ready") {
    reg = { ...reg, assignments: reg.assignments.map((a) => ({ ...a, status: opts.assignmentStatus! })) }
  }
  await writeWorkerRegistry(regFile, reg)

  let sched = emptyScheduler({ total_slots: 4, reserved: { coordinator: 0, verifier: 1, recovery: 1 } }, replayNow)
  if (!opts.missingSchedulerTask) {
    sched = addTasks(sched, [{ task_id: opts.assignmentId, depends_on: [], role: "worker", slots: 1, priority: 0 }], replayNow)
    if (opts.schedulerStatus === "running" || opts.schedulerStatus === "blocked") {
      schedule(sched, replayNow)
    }
    sched.tasks[0].status = opts.schedulerStatus
    sched.tasks[0].lease_epoch = opts.schedulerEpoch
    if (opts.schedulerStatus !== "running") sched.tasks[0].active_attempt = null
  }
  await writeScheduler(schedFile, sched)

  const runSetup = async () => {
    const cleanup = await workerRegistryPlugin.setup({
      location: { directory: root },
      event: { subscribe: async function* () {} },
      session: { get: async ({ sessionID }: any) => ({ data: { id: sessionID, time: { idle: 1 }, outcome: "failed" } }) },
    }) as (() => Promise<void>)
    await cleanup()
  }

  return {
    root, regFile, schedFile, runSetup,
    readSched: () => readScheduler(schedFile),
    readReg: () => readWorkerRegistry(regFile),
    cleanup: () => rm(root, { recursive: true, force: true }),
  }
}

test("startup retry replay handles Cases A (before sched write), B (after sched write), C (newer epoch), D (lower/missing), and idempotence", async () => {
  // Case A: crash before scheduler write -> requeues scheduler and clears marker.
  const caseA = await runRetryReplayFixture({
    assignmentId: "task-retry-a", markerEpoch: 1, schedulerStatus: "blocked", schedulerEpoch: 1,
  })
  try {
    await caseA.runSetup()
    expect((await caseA.readSched()).tasks[0].status).toBe("ready")
    expect((await caseA.readReg()).assignments[0].pending_retry_from_lease_epoch).toBeNull()
    // Idempotent second run.
    await caseA.runSetup()
    expect((await caseA.readSched()).tasks[0].status).toBe("ready")
    expect((await caseA.readReg()).assignments[0].pending_retry_from_lease_epoch).toBeNull()
  } finally {
    await caseA.cleanup()
  }

  // Case B: crash after scheduler write -> clears marker without requeueing again.
  const caseB = await runRetryReplayFixture({
    assignmentId: "task-retry-b", markerEpoch: 1, schedulerStatus: "ready", schedulerEpoch: 1,
  })
  try {
    await caseB.runSetup()
    expect((await caseB.readSched()).tasks[0].status).toBe("ready")
    expect((await caseB.readReg()).assignments[0].pending_retry_from_lease_epoch).toBeNull()
  } finally {
    await caseB.cleanup()
  }

  // Case C: newer attempt already exists -> clears obsolete marker, preserves newer attempt.
  const caseC = await runRetryReplayFixture({
    assignmentId: "task-retry-c", markerEpoch: 1, schedulerStatus: "running", schedulerEpoch: 2,
  })
  try {
    await caseC.runSetup()
    expect((await caseC.readSched()).tasks[0].status).toBe("running")
    expect((await caseC.readSched()).tasks[0].lease_epoch).toBe(2)
    expect((await caseC.readReg()).assignments[0].pending_retry_from_lease_epoch).toBeNull()
  } finally {
    await caseC.cleanup()
  }

  // Case D (lower epoch): conflict -> preserves both states.
  const caseDLower = await runRetryReplayFixture({
    assignmentId: "task-retry-d-low", markerEpoch: 2, schedulerStatus: "blocked", schedulerEpoch: 1,
  })
  try {
    await caseDLower.runSetup()
    expect((await caseDLower.readSched()).tasks[0].status).toBe("blocked")
    expect((await caseDLower.readReg()).assignments[0].pending_retry_from_lease_epoch).toBe(2)
  } finally {
    await caseDLower.cleanup()
  }

  // Case D (missing task): preserves marker.
  const caseDMissing = await runRetryReplayFixture({
    assignmentId: "task-retry-d-miss", markerEpoch: 1, schedulerStatus: "blocked", schedulerEpoch: 1, missingSchedulerTask: true,
  })
  try {
    await caseDMissing.runSetup()
    expect((await caseDMissing.readReg()).assignments[0].pending_retry_from_lease_epoch).toBe(1)
  } finally {
    await caseDMissing.cleanup()
  }
})

test("SIGKILL while holding nested registry and scheduler flocks recovers cleanly on startup without deleting lock files", async () => {
  const { spawn } = await import("node:child_process")
  const { addTasks, attachSession, awaitVerification, emptyScheduler, schedule } = await import("../../lib/scheduler-core")
  const { readScheduler, writeScheduler } = await import("../../lib/scheduler-store")
  const killNow = new Date().toISOString()
  const root = await mkdtemp(join(tmpdir(), "wr-sigkill-recovery-"))
  const stateDir = join(root, ".opencode", "state")
  await mkdir(stateDir, { recursive: true })
  const regFile = join(stateDir, "worker-registry.json")
  const schedFile = join(stateDir, "scheduler.json")

  let reg = addPackage(emptyWorkerRegistry(killNow), "task-kill-verify", "coder", ["src/lib.rs"])
  reg = dispatchWorkPackage(reg, { assignmentID: "task-kill-verify", agent: "coder", sessionID: "w-kill" }, killNow)
  reg = applyWorkerEvent(reg, { type: "session.step.started", data: { sessionID: "w-kill", agent: "coder" } }, slice, killNow)
  reg = claimWorkerFiles(reg, workerInput("w-kill", "coder", ["src/lib.rs"], "task-kill-verify"), killNow)
  reg = submitWorkPackageResult(reg, {
    assignmentID: "task-kill-verify", agent: "coder", sessionID: "w-kill",
    summary: "ok", changedPaths: ["src/lib.rs"], decisions: [], blockers: [], checksRun: [],
  }, killNow)
  reg = completeAssistantOutput(reg, "w-kill", killNow)
  reg = applyWorkerEvent(reg, { type: "session.execution.succeeded", data: { sessionID: "w-kill" } }, null, killNow)
  await writeWorkerRegistry(regFile, reg)

  let sched = emptyScheduler({ total_slots: 4, reserved: { coordinator: 0, verifier: 1, recovery: 1 } }, killNow)
  sched = addTasks(sched, [{ task_id: "task-kill-verify", depends_on: [], role: "worker", slots: 1, priority: 0 }], killNow)
  schedule(sched, killNow)
  attachSession(sched, "task-kill-verify", 1, "w-kill", killNow)
  awaitVerification(sched, "task-kill-verify", 1, killNow)
  await writeScheduler(schedFile, sched)

  const childScript = `
    import { withWorkerRegistryLock, readWorkerRegistry, writeWorkerRegistry } from "./lib/worker-registry-store";
    import { recordWorkPackageVerification } from "./lib/worker-registry-core";
    const [regFile, schedFile] = process.argv.slice(1);
    await withWorkerRegistryLock(regFile + ".lock", async () => {
      await withWorkerRegistryLock(schedFile + ".lock", async () => {
        const current = await readWorkerRegistry(regFile);
        const next = recordWorkPackageVerification(current, {
          assignmentID: "task-kill-verify", agent: "verifier", sessionID: "v-kill",
          expectedWorkerSessionID: "w-kill", expectedLeaseEpoch: 1,
          outcome: "pass", evidence: ["verified before SIGKILL"],
        });
        await writeWorkerRegistry(regFile, next);
        console.log("READY_FOR_SIGKILL");
        await new Promise((r) => setTimeout(r, 30000));
      });
    });
  `
  const child = spawn("bun", ["-e", childScript, regFile, schedFile], { stdio: ["ignore", "pipe", "pipe"] })
  try {
    await new Promise<void>((resolveReady, rejectReady) => {
      child.stdout!.on("data", (chunk) => {
        if (String(chunk).includes("READY_FOR_SIGKILL")) resolveReady()
      })
      child.once("exit", (code) => rejectReady(new Error("child exited early: " + code)))
    })
    child.kill("SIGKILL")
    await new Promise((r) => child.once("exit", r))

    // Both lock files remain on disk, yet startup recovery acquires both kernel flocks and replays PASS.
    expect(existsSync(regFile + ".lock")).toBe(true)
    expect(existsSync(schedFile + ".lock")).toBe(true)
    const cleanup = await workerRegistryPlugin.setup({
      location: { directory: root },
      event: { subscribe: async function* () {} },
      session: { get: async ({ sessionID }: any) => ({ data: { id: sessionID, time: { idle: 1 }, outcome: "succeeded" } }) },
    }) as (() => Promise<void>)
    await cleanup()

    expect((await readScheduler(schedFile)).tasks[0].status).toBe("completed")
    expect((await readWorkerRegistry(regFile)).assignments[0].status).toBe("completed")
  } finally {
    child.kill("SIGKILL")
    await rm(root, { recursive: true, force: true })
  }
})

test("Instruction 026: SIGKILL recovery for reassign, cancel, close, and abandon replay Cases A–F", async () => {
  const { spawn } = await import("node:child_process")
  const { addTasks, attachSession, awaitVerification, emptyScheduler, schedule } = await import("../../lib/scheduler-core")
  const { readScheduler, writeScheduler } = await import("../../lib/scheduler-store")

  const runRestart = async (root: string, sessionGet: (a: any) => Promise<any>) => {
    const cleanup = await workerRegistryPlugin.setup({
      location: { directory: root },
      event: { subscribe: async function* () {} },
      session: { get: sessionGet },
    }) as (() => Promise<void>)
    await cleanup()
  }

  const killChildAfterRegWrite = async (regFile: string, schedFile: string, mode: "reassign" | "cancel" | "close") => {
    const script = `
      import { withWorkerRegistryLock, readWorkerRegistry, writeWorkerRegistry } from "./lib/worker-registry-store";
      import { readScheduler } from "./lib/scheduler-store";
      import { abandonWorkPackage, reassignWorkPackage } from "./lib/worker-registry-core";
      const [regFile, schedFile, mode] = process.argv.slice(1);
      await withWorkerRegistryLock(regFile + ".lock", async () => {
        await withWorkerRegistryLock(schedFile + ".lock", async () => {
          const reg = await readWorkerRegistry(regFile);
          const sched = await readScheduler(schedFile, true);
          const task = sched.tasks[0];
          const next = mode === "reassign"
            ? reassignWorkPackage(reg, { assignmentID: task.task_id, actor: "orchestrator", targetAgent: "builder", reason: "move", retryFromLeaseEpoch: task.lease_epoch })
            : abandonWorkPackage(reg, { assignmentID: task.task_id, actor: "orchestrator", reason: mode + " crash", abandonFromLeaseEpoch: task.lease_epoch });
          await writeWorkerRegistry(regFile, next);
          console.log("READY_FOR_SIGKILL");
          await new Promise((r) => setTimeout(r, 30000));
        });
      });
    `
    const child = spawn("bun", ["-e", script, regFile, schedFile, mode], { stdio: ["ignore", "pipe", "pipe"] })
    await new Promise<void>((res, rej) => {
      child.stdout!.on("data", (c) => { if (String(c).includes("READY_FOR_SIGKILL")) res() })
      child.once("exit", (code) => rej(new Error("child exited early: " + code)))
    })
    child.kill("SIGKILL")
    await new Promise((r) => child.once("exit", r))
  }

  const tNow = new Date().toISOString()

  // 1. Reassignment SIGKILL after registry write (blocked -> blocked): startup requeues and clears marker.
  {
    const root = await mkdtemp(join(tmpdir(), "wr-026-reassign-"))
    const stateDir = join(root, ".opencode", "state")
    await mkdir(stateDir, { recursive: true })
    const regFile = join(stateDir, "worker-registry.json")
    const schedFile = join(stateDir, "scheduler.json")
    try {
      let reg = addPackage(emptyWorkerRegistry(tNow), "t-re", "coder", ["src/lib.rs"])
      reg = dispatchWorkPackage(reg, { assignmentID: "t-re", agent: "coder", sessionID: "w-re" }, tNow)
      reg = applyWorkerEvent(reg, { type: "session.execution.failed", data: { sessionID: "w-re" } }, null, tNow)
      await writeWorkerRegistry(regFile, reg)
      const sched = addTasks(emptyScheduler({ total_slots: 4, reserved: { coordinator: 0, verifier: 1, recovery: 1 } }, tNow), [{ task_id: "t-re", depends_on: [], role: "worker", slots: 1, priority: 0 }], tNow)
      schedule(sched, tNow)
      sched.tasks[0].status = "blocked"
      sched.tasks[0].active_attempt = null
      await writeScheduler(schedFile, sched)

      await killChildAfterRegWrite(regFile, schedFile, "reassign")
      expect((await readWorkerRegistry(regFile)).assignments[0].pending_retry_from_lease_epoch).toBe(1)
      await runRestart(root, async ({ sessionID }) => ({ data: { id: sessionID, time: { idle: 1 }, outcome: "failed" } }))
      expect((await readScheduler(schedFile)).tasks[0].status).toBe("ready")
      expect((await readWorkerRegistry(regFile)).assignments[0].pending_retry_from_lease_epoch).toBeNull()
      // Idempotent second restart.
      await runRestart(root, async ({ sessionID }) => ({ data: { id: sessionID, time: { idle: 1 }, outcome: "failed" } }))
      expect((await readScheduler(schedFile)).tasks[0].status).toBe("ready")
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  }

  // 2. Cancellation SIGKILL after registry write (ready -> ready, epoch 0): startup abandons scheduler and clears marker.
  {
    const root = await mkdtemp(join(tmpdir(), "wr-026-cancel-"))
    const stateDir = join(root, ".opencode", "state")
    await mkdir(stateDir, { recursive: true })
    const regFile = join(stateDir, "worker-registry.json")
    const schedFile = join(stateDir, "scheduler.json")
    try {
      await writeWorkerRegistry(regFile, addPackage(emptyWorkerRegistry(tNow), "t-ca", "coder", ["src/lib.rs"]))
      await writeScheduler(schedFile, addTasks(emptyScheduler({ total_slots: 4, reserved: { coordinator: 0, verifier: 1, recovery: 1 } }, tNow), [{ task_id: "t-ca", depends_on: [], role: "worker", slots: 1, priority: 0 }], tNow))

      await killChildAfterRegWrite(regFile, schedFile, "cancel")
      expect((await readWorkerRegistry(regFile)).assignments[0].pending_abandon_from_lease_epoch).toBe(0)
      await runRestart(root, async ({ sessionID }) => ({ data: { id: sessionID, time: { idle: 1 } } }))
      expect((await readScheduler(schedFile)).tasks[0].status).toBe("abandoned")
      expect((await readWorkerRegistry(regFile)).assignments[0].pending_abandon_from_lease_epoch).toBeNull()
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  }

  // 3. Closure SIGKILL after registry write (ready_for_verification -> awaiting_verification): startup abandons scheduler.
  {
    const root = await mkdtemp(join(tmpdir(), "wr-026-close-"))
    const stateDir = join(root, ".opencode", "state")
    await mkdir(stateDir, { recursive: true })
    const regFile = join(stateDir, "worker-registry.json")
    const schedFile = join(stateDir, "scheduler.json")
    try {
      let reg = addPackage(emptyWorkerRegistry(tNow), "t-cl", "coder", ["src/lib.rs"])
      reg = dispatchWorkPackage(reg, { assignmentID: "t-cl", agent: "coder", sessionID: "w-cl" }, tNow)
      reg = applyWorkerEvent(reg, { type: "session.step.started", data: { sessionID: "w-cl", agent: "coder" } }, slice, tNow)
      reg = claimWorkerFiles(reg, workerInput("w-cl", "coder", ["src/lib.rs"], "t-cl"), tNow)
      reg = submitWorkPackageResult(reg, { assignmentID: "t-cl", agent: "coder", sessionID: "w-cl", summary: "ok", changedPaths: ["src/lib.rs"], decisions: [], blockers: [], checksRun: [] }, tNow)
      reg = completeAssistantOutput(reg, "w-cl", tNow)
      reg = applyWorkerEvent(reg, { type: "session.execution.succeeded", data: { sessionID: "w-cl" } }, null, tNow)
      await writeWorkerRegistry(regFile, reg)
      const sched = addTasks(emptyScheduler({ total_slots: 4, reserved: { coordinator: 0, verifier: 1, recovery: 1 } }, tNow), [{ task_id: "t-cl", depends_on: [], role: "worker", slots: 1, priority: 0 }], tNow)
      schedule(sched, tNow)
      attachSession(sched, "t-cl", 1, "w-cl", tNow)
      awaitVerification(sched, "t-cl", 1, tNow)
      await writeScheduler(schedFile, sched)

      await killChildAfterRegWrite(regFile, schedFile, "close")
      expect((await readWorkerRegistry(regFile)).assignments[0].pending_abandon_from_lease_epoch).toBe(1)
      await runRestart(root, async ({ sessionID }) => ({ data: { id: sessionID, time: { idle: 1 }, outcome: "succeeded" } }))
      expect((await readScheduler(schedFile)).tasks[0].status).toBe("abandoned")
      expect((await readWorkerRegistry(regFile)).assignments[0].pending_abandon_from_lease_epoch).toBeNull()
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  }

  // 4. Case A (already terminal), Case C (active worker retains slot), Case D (no session_id),
  //    Case E (newer epoch preserves marker), Case F (older epoch & missing task preserve marker).
  const caseSetup = async (id: string, opts: {
    marker: number
    schedStatus: "abandoned" | "running" | "blocked" | "ready"
    schedEpoch: number
    sessionId?: string | null
    workerStatus?: "active" | "failed"
    missingTask?: boolean
  }) => {
    const root = await mkdtemp(join(tmpdir(), "wr-026-case-"))
    const stateDir = join(root, ".opencode", "state")
    await mkdir(stateDir, { recursive: true })
    const regFile = join(stateDir, "worker-registry.json")
    const schedFile = join(stateDir, "scheduler.json")
    let reg = addPackage(emptyWorkerRegistry(tNow), id, "coder", ["src/lib.rs"])
    if (opts.workerStatus) {
      reg = dispatchWorkPackage(reg, { assignmentID: id, agent: "coder", sessionID: opts.sessionId ?? "w-c" }, tNow)
      reg = { ...reg, workers: [{ session_id: opts.sessionId ?? "w-c", agent: "coder", status: opts.workerStatus, slice_id: "slice-1", assignment_id: id, owned_files: [], parent_id: "root", started_at: tNow, last_seen_at: tNow, last_event: "session.step.started" }] }
      if (opts.workerStatus === "active") {
        reg = { ...reg, assignments: reg.assignments.map((a) => ({ ...a, status: "abandoned" as const, pending_abandon_from_lease_epoch: opts.marker, close_reason: "manual abandon" })) }
      } else {
        reg = abandonWorkPackage(reg, { assignmentID: id, actor: "orchestrator", reason: "abandon", abandonFromLeaseEpoch: opts.marker }, tNow)
      }
    } else {
      reg = abandonWorkPackage(reg, { assignmentID: id, actor: "orchestrator", reason: "abandon", abandonFromLeaseEpoch: opts.marker }, tNow)
    }
    await writeWorkerRegistry(regFile, reg)
    const sched = emptyScheduler({ total_slots: 4, reserved: { coordinator: 0, verifier: 1, recovery: 1 } }, tNow)
    if (!opts.missingTask) {
      addTasks(sched, [{ task_id: id, depends_on: [], role: "worker", slots: 1, priority: 0 }], tNow)
      if (opts.schedStatus === "running" || opts.schedStatus === "blocked") schedule(sched, tNow)
      sched.tasks[0].status = opts.schedStatus
      sched.tasks[0].lease_epoch = opts.schedEpoch
      if (opts.schedStatus === "running") {
        sched.tasks[0].active_attempt = {
          attempt: opts.schedEpoch, lease_epoch: opts.schedEpoch, session_id: opts.sessionId === undefined ? "w-c" : opts.sessionId,
          started_at: tNow, last_activity_at: tNow, pending_ask_at: null, pending_mcp_at: null,
          watchdog_expired_at: null, watchdog_expired_kind: null,
          stop_requested_at: null, stop_disposition: null, stop_reason: null,
        }
      } else {
        sched.tasks[0].active_attempt = null
      }
    }
    await writeScheduler(schedFile, sched)
    return { root, regFile, schedFile }
  }

  // Case A: scheduler already abandoned -> clears marker idempotently.
  {
    const fx = await caseSetup("t-ca-a", { marker: 1, schedStatus: "abandoned", schedEpoch: 1 })
    try {
      await runRestart(fx.root, async () => ({ data: null }))
      expect((await readWorkerRegistry(fx.regFile)).assignments[0].pending_abandon_from_lease_epoch).toBeNull()
    } finally { await rm(fx.root, { recursive: true, force: true }) }
  }
  // Case C (active): keeps running, sets stop_requested_at, retains marker.
  {
    const fx = await caseSetup("t-ca-c-act", { marker: 1, schedStatus: "running", schedEpoch: 1, sessionId: "w-act", workerStatus: "active" })
    try {
      await runRestart(fx.root, async ({ sessionID }) => ({ data: { id: sessionID, time: { updated: 1 } } }))
      const t = (await readScheduler(fx.schedFile)).tasks[0]
      expect(t.status).toBe("running")
      expect(t.active_attempt?.stop_requested_at).toBeTruthy()
      expect(t.active_attempt?.stop_disposition).toBe("abandoned")
      expect((await readWorkerRegistry(fx.regFile)).assignments[0].pending_abandon_from_lease_epoch).toBe(1)
    } finally { await rm(fx.root, { recursive: true, force: true }) }
  }
  // Case C (failed): finalizes to abandoned, clears slot and marker.
  {
    const fx = await caseSetup("t-ca-c-fail", { marker: 1, schedStatus: "running", schedEpoch: 1, sessionId: "w-fail", workerStatus: "failed" })
    try {
      await runRestart(fx.root, async ({ sessionID }) => ({ data: { id: sessionID, time: { idle: 1 }, outcome: "failed" } }))
      const t = (await readScheduler(fx.schedFile)).tasks[0]
      expect(t.status).toBe("abandoned")
      expect(t.active_attempt).toBeNull()
      expect((await readWorkerRegistry(fx.regFile)).assignments[0].pending_abandon_from_lease_epoch).toBeNull()
    } finally { await rm(fx.root, { recursive: true, force: true }) }
  }
  // Case D (no session_id): retains slot and marker.
  {
    const fx = await caseSetup("t-ca-d", { marker: 1, schedStatus: "running", schedEpoch: 1, sessionId: null })
    try {
      await runRestart(fx.root, async () => ({ data: null }))
      expect((await readScheduler(fx.schedFile)).tasks[0].status).toBe("running")
      expect((await readWorkerRegistry(fx.regFile)).assignments[0].pending_abandon_from_lease_epoch).toBe(1)
    } finally { await rm(fx.root, { recursive: true, force: true }) }
  }
  // Case E (newer epoch): preserves marker and leaves newer attempt untouched.
  {
    const fx = await caseSetup("t-ca-e", { marker: 1, schedStatus: "running", schedEpoch: 2, sessionId: "w-new", workerStatus: "active" })
    try {
      await runRestart(fx.root, async ({ sessionID }) => ({ data: { id: sessionID, time: { updated: 1 } } }))
      const t = (await readScheduler(fx.schedFile)).tasks[0]
      expect(t.status).toBe("running")
      expect(t.lease_epoch).toBe(2)
      expect(t.active_attempt?.stop_requested_at).toBeNull()
      expect((await readWorkerRegistry(fx.regFile)).assignments[0].pending_abandon_from_lease_epoch).toBe(1)
    } finally { await rm(fx.root, { recursive: true, force: true }) }
  }
  // Case F (older epoch & missing task): fail closed, preserve marker.
  {
    const fxOld = await caseSetup("t-ca-f-old", { marker: 2, schedStatus: "blocked", schedEpoch: 1 })
    try {
      await runRestart(fxOld.root, async () => ({ data: null }))
      expect((await readScheduler(fxOld.schedFile)).tasks[0].status).toBe("blocked")
      expect((await readWorkerRegistry(fxOld.regFile)).assignments[0].pending_abandon_from_lease_epoch).toBe(2)
    } finally { await rm(fxOld.root, { recursive: true, force: true }) }
    const fxMiss = await caseSetup("t-ca-f-miss", { marker: 1, schedStatus: "blocked", schedEpoch: 1, missingTask: true })
    try {
      await runRestart(fxMiss.root, async () => ({ data: null }))
      expect((await readWorkerRegistry(fxMiss.regFile)).assignments[0].pending_abandon_from_lease_epoch).toBe(1)
    } finally { await rm(fxMiss.root, { recursive: true, force: true }) }
  }
})

test("Instruction 028: SIGKILL dispatch recovery for incomplete reservation, committed session attach, orphan retention, and conflicts", async () => {
  const { spawn } = await import("node:child_process")
  const { addTasks, emptyScheduler, schedule } = await import("../../lib/scheduler-core")
  const { readScheduler, writeScheduler } = await import("../../lib/scheduler-store")
  const tNow = new Date().toISOString()

  const runRestart = async (root: string, sessionGet: (a: any) => Promise<any>) => {
    const cleanup = await workerRegistryPlugin.setup({
      location: { directory: root },
      event: { subscribe: async function* () {} },
      session: { get: sessionGet },
    }) as (() => Promise<void>)
    await cleanup()
  }

  // 1. SIGKILL after registry dispatch intent written, before scheduler admission -> safe rollback to ready.
  {
    const root = await mkdtemp(join(tmpdir(), "wr-028-rollback-"))
    const stateDir = join(root, ".opencode", "state")
    await mkdir(stateDir, { recursive: true })
    const regFile = join(stateDir, "worker-registry.json")
    const schedFile = join(stateDir, "scheduler.json")
    try {
      await writeWorkerRegistry(regFile, addPackage(emptyWorkerRegistry(tNow), "t-rb", "coder", ["src/lib.rs"]))
      await writeScheduler(schedFile, addTasks(emptyScheduler({ total_slots: 4, reserved: { coordinator: 0, verifier: 1, recovery: 1 } }, tNow), [{ task_id: "t-rb", depends_on: [], role: "worker", slots: 1, priority: 0 }], tNow))

      const script = `
        import { withWorkerRegistryLock, readWorkerRegistry, writeWorkerRegistry } from "./lib/worker-registry-store";
        import { beginWorkPackageDispatch } from "./lib/worker-registry-core";
        const [regFile, schedFile] = process.argv.slice(1);
        await withWorkerRegistryLock(regFile + ".lock", async () => {
          await withWorkerRegistryLock(schedFile + ".lock", async () => {
            const reg = await readWorkerRegistry(regFile);
            await writeWorkerRegistry(regFile, beginWorkPackageDispatch(reg, { assignmentID: "t-rb", dispatchNonce: "nonce-rb-1234", dispatchLeaseEpoch: 1 }));
            console.log("READY_FOR_SIGKILL");
            await new Promise((r) => setTimeout(r, 30000));
          });
        });
      `
      const child = spawn("bun", ["-e", script, regFile, schedFile], { stdio: ["ignore", "pipe", "pipe"] })
      await new Promise<void>((res, rej) => {
        child.stdout!.on("data", (c) => { if (String(c).includes("READY_FOR_SIGKILL")) res() })
        child.once("exit", (code) => rej(new Error("early exit " + code)))
      })
      child.kill("SIGKILL")
      await new Promise((r) => child.once("exit", r))

      await runRestart(root, async () => ({ data: null }))
      const afterReg = await readWorkerRegistry(regFile)
      expect(afterReg.assignments[0].status).toBe("ready")
      expect(afterReg.assignments[0].dispatch_nonce).toBeNull()
      expect(afterReg.assignments[0].dispatch_lease_epoch).toBeNull()
      expect((await readScheduler(schedFile)).tasks[0].status).toBe("ready")
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  }

  // 2. Ambiguous session.create (reg=dispatching, sched=running at matching epoch, no session_id) -> retain slot.
  {
    const root = await mkdtemp(join(tmpdir(), "wr-028-ambig-"))
    const stateDir = join(root, ".opencode", "state")
    await mkdir(stateDir, { recursive: true })
    const regFile = join(stateDir, "worker-registry.json")
    const schedFile = join(stateDir, "scheduler.json")
    try {
      const reg = beginWorkPackageDispatch(addPackage(emptyWorkerRegistry(tNow), "t-am", "coder", ["src/lib.rs"]), {
        assignmentID: "t-am", dispatchNonce: "nonce-am-1234", dispatchLeaseEpoch: 1,
      }, tNow)
      await writeWorkerRegistry(regFile, reg)
      const sched = addTasks(emptyScheduler({ total_slots: 4, reserved: { coordinator: 0, verifier: 1, recovery: 1 } }, tNow), [{ task_id: "t-am", depends_on: [], role: "worker", slots: 1, priority: 0 }], tNow)
      schedule(sched, tNow)
      await writeScheduler(schedFile, sched)

      await runRestart(root, async () => ({ data: null }))
      expect((await readWorkerRegistry(regFile)).assignments[0].status).toBe("dispatching")
      expect((await readWorkerRegistry(regFile)).assignments[0].dispatch_lease_epoch).toBe(1)
      expect((await readScheduler(schedFile)).tasks[0].status).toBe("running")
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  }

  // 3. SIGKILL after commitWorkPackageDispatch (reg=dispatched) before attachSession -> startup attaches exact session_id and reconciles terminal failure.
  {
    const root = await mkdtemp(join(tmpdir(), "wr-028-attach-"))
    const stateDir = join(root, ".opencode", "state")
    await mkdir(stateDir, { recursive: true })
    const regFile = join(stateDir, "worker-registry.json")
    const schedFile = join(stateDir, "scheduler.json")
    try {
      let reg = beginWorkPackageDispatch(addPackage(emptyWorkerRegistry(tNow), "t-at", "coder", ["src/lib.rs"]), {
        assignmentID: "t-at", dispatchNonce: "nonce-at-1234", dispatchLeaseEpoch: 1,
      }, tNow)
      await writeWorkerRegistry(regFile, reg)
      const sched = addTasks(emptyScheduler({ total_slots: 4, reserved: { coordinator: 0, verifier: 1, recovery: 1 } }, tNow), [{ task_id: "t-at", depends_on: [], role: "worker", slots: 1, priority: 0 }], tNow)
      schedule(sched, tNow)
      await writeScheduler(schedFile, sched)

      const script = `
        import { withWorkerRegistryLock, readWorkerRegistry, writeWorkerRegistry } from "./lib/worker-registry-store";
        import { commitWorkPackageDispatch } from "./lib/worker-registry-core";
        const [regFile, schedFile] = process.argv.slice(1);
        await withWorkerRegistryLock(regFile + ".lock", async () => {
          await withWorkerRegistryLock(schedFile + ".lock", async () => {
            const r = await readWorkerRegistry(regFile);
            await writeWorkerRegistry(regFile, commitWorkPackageDispatch(r, {
              assignmentID: "t-at", dispatchNonce: "nonce-at-1234", dispatchLeaseEpoch: 1,
              sessionID: "sess-at-1", agent: "coder", parentSessionID: "orch-1",
            }));
            console.log("READY_FOR_SIGKILL");
            await new Promise((res) => setTimeout(res, 30000));
          });
        });
      `
      const child = spawn("bun", ["-e", script, regFile, schedFile], { stdio: ["ignore", "pipe", "pipe"] })
      await new Promise<void>((res, rej) => {
        child.stdout!.on("data", (c) => { if (String(c).includes("READY_FOR_SIGKILL")) res() })
        child.once("exit", (code) => rej(new Error("early exit " + code)))
      })
      child.kill("SIGKILL")
      await new Promise((r) => child.once("exit", r))

      // Active worker -> attaches session_id and retains running slot.
      await runRestart(root, async ({ sessionID }) => ({ data: { id: sessionID, time: { updated: 1 } } }))
      expect((await readScheduler(schedFile)).tasks[0].active_attempt?.session_id).toBe("sess-at-1")
      expect((await readScheduler(schedFile)).tasks[0].status).toBe("running")

      // Idempotent second restart with same session_id (now failed) -> releases slot.
      await writeWorkerRegistry(regFile, {
        ...(await readWorkerRegistry(regFile)),
        workers: [{ session_id: "sess-at-1", agent: "coder", status: "active", slice_id: "slice-1", assignment_id: "t-at", owned_files: [], parent_id: "orch-1", started_at: tNow, last_seen_at: tNow, last_event: "session.step.started" }],
      })
      await runRestart(root, async ({ sessionID }) => ({ data: { id: sessionID, time: { idle: 1 }, outcome: "failed" } }))
      expect((await readScheduler(schedFile)).tasks[0].status).toBe("blocked")
      expect((await readScheduler(schedFile)).tasks[0].active_attempt).toBeNull()
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  }

  // 4. Conflicting session_id or mismatched dispatch_lease_epoch prevents startup attachment.
  {
    const root = await mkdtemp(join(tmpdir(), "wr-028-conflict-"))
    const stateDir = join(root, ".opencode", "state")
    await mkdir(stateDir, { recursive: true })
    const regFile = join(stateDir, "worker-registry.json")
    const schedFile = join(stateDir, "scheduler.json")
    try {
      let reg = beginWorkPackageDispatch(addPackage(emptyWorkerRegistry(tNow), "t-cf", "coder", ["src/lib.rs"]), {
        assignmentID: "t-cf", dispatchNonce: "nonce-cf-1234", dispatchLeaseEpoch: 1,
      }, tNow)
      reg = commitWorkPackageDispatch(reg, {
        assignmentID: "t-cf", dispatchNonce: "nonce-cf-1234", dispatchLeaseEpoch: 1,
        sessionID: "sess-old", agent: "coder", parentSessionID: "orch-1",
      }, tNow)
      await writeWorkerRegistry(regFile, reg)
      const sched = addTasks(emptyScheduler({ total_slots: 4, reserved: { coordinator: 0, verifier: 1, recovery: 1 } }, tNow), [{ task_id: "t-cf", depends_on: [], role: "worker", slots: 1, priority: 0 }], tNow)
      schedule(sched, tNow)
      sched.tasks[0].lease_epoch = 2
      sched.tasks[0].active_attempt!.lease_epoch = 2
      sched.tasks[0].active_attempt!.session_id = "sess-new"
      await writeScheduler(schedFile, sched)

      await runRestart(root, async () => ({ data: null }))
      expect((await readScheduler(schedFile)).tasks[0].active_attempt?.session_id).toBe("sess-new")
      expect((await readScheduler(schedFile)).tasks[0].lease_epoch).toBe(2)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  }
})

test("Instruction 029: startup retry marker clear survives equal-timestamp persistNow merge without +1ms hack", async () => {
  const { addTasks, emptyScheduler } = await import("../../lib/scheduler-core")
  const { writeScheduler } = await import("../../lib/scheduler-store")
  const root = await mkdtemp(join(tmpdir(), "wr-029-eqts-"))
  const stateDir = join(root, ".opencode", "state")
  await mkdir(stateDir, { recursive: true })
  const regFile = join(stateDir, "worker-registry.json")
  const schedFile = join(stateDir, "scheduler.json")
  const origNow = Date.prototype.toISOString
  const frozen = "2026-12-29T12:00:00.000Z"
  try {
    Date.prototype.toISOString = () => frozen
    let reg = addPackage(emptyWorkerRegistry(frozen), "t-eqts", "coder", ["src/lib.rs"])
    reg = dispatchWorkPackage(reg, { assignmentID: "t-eqts", agent: "coder", sessionID: "w-eqts" }, frozen)
    reg = applyWorkerEvent(reg, { type: "session.execution.failed", data: { sessionID: "w-eqts" } }, null, frozen)
    reg = retryWorkPackage(reg, { assignmentID: "t-eqts", actor: "orchestrator", reason: "eqts", retryFromLeaseEpoch: 1 }, frozen)
    await writeWorkerRegistry(regFile, reg)

    const sched = addTasks(emptyScheduler({ total_slots: 4, reserved: { coordinator: 0, verifier: 1, recovery: 1 } }, frozen), [{ task_id: "t-eqts", depends_on: [], role: "worker", slots: 1, priority: 0 }], frozen)
    sched.tasks[0].status = "ready"
    sched.tasks[0].lease_epoch = 1
    sched.tasks[0].active_attempt = null
    await writeScheduler(schedFile, sched)

    const cleanup = await workerRegistryPlugin.setup({
      location: { directory: root },
      event: { subscribe: async function* () {} },
      session: { get: async ({ sessionID }: any) => ({ data: { id: sessionID, time: { idle: 1 }, outcome: "failed" } }) },
    }) as (() => Promise<void>)
    await cleanup()

    const after = await readWorkerRegistry(regFile)
    expect(after.assignments[0].pending_retry_from_lease_epoch).toBeNull()
    expect(after.assignments[0].updated_at).toBe(frozen)
  } finally {
    Date.prototype.toISOString = origNow
    await rm(root, { recursive: true, force: true })
  }
})

test("Instruction 033: event-stream terminal abandon clear updates registry closure so equal-timestamp persistNow keeps marker cleared", async () => {
  const { addTasks, attachSession, emptyScheduler, schedule } = await import("../../lib/scheduler-core")
  const { readScheduler, writeScheduler } = await import("../../lib/scheduler-store")
  const root = await mkdtemp(join(tmpdir(), "wr-033-evt-closure-"))
  const stateDir = join(root, ".opencode", "state")
  await mkdir(stateDir, { recursive: true })
  const regFile = join(stateDir, "worker-registry.json")
  const schedFile = join(stateDir, "scheduler.json")
  const origNow = Date.prototype.toISOString
  const frozen = "2026-12-29T13:50:00.000Z"
  const newer = "2026-12-29T13:50:05.000Z"
  let releaseEvent!: () => void
  const eventProcessed = new Promise<void>((resolve) => { releaseEvent = resolve })
  try {
    Date.prototype.toISOString = () => frozen
    let reg = addPackage(emptyWorkerRegistry(frozen), "t-033", "coder", ["src/lib.rs"])
    reg = dispatchWorkPackage(reg, { assignmentID: "t-033", agent: "coder", sessionID: "w-033" }, frozen)
    // Add an unrelated newer assignment to ensure merge preserves unrelated state.
    reg = addPackage(reg, "t-033-other", "builder", ["src/other.rs"])
    reg = {
      ...reg,
      assignments: reg.assignments.map((a) =>
        a.assignment_id === "t-033"
          ? { ...a, status: "abandoned" as const, pending_abandon_from_lease_epoch: 1, close_reason: "abandoned mid-run", updated_at: frozen }
          : { ...a, updated_at: newer }),
    }
    await writeWorkerRegistry(regFile, reg)

    const sched = addTasks(emptyScheduler({ total_slots: 4, reserved: { coordinator: 0, verifier: 1, recovery: 1 } }, frozen), [
      { task_id: "t-033", depends_on: [], role: "worker", slots: 1, priority: 0 },
    ], frozen)
    schedule(sched, frozen)
    attachSession(sched, "t-033", 1, "w-033", frozen)
    await writeScheduler(schedFile, sched)

    let delivered = false
    const cleanup = await workerRegistryPlugin.setup({
      location: { directory: root },
      event: {
        subscribe: async function* () {
          yield { type: "session.execution.failed", data: { sessionID: "w-033" } }
          delivered = true
          releaseEvent()
          await new Promise(() => {})
        },
      },
      session: { get: async ({ sessionID }: any) => ({ data: { id: sessionID, time: { updated: 1 } } }) },
    }) as (() => Promise<void>)

    await eventProcessed
    // Allow async terminal sync lock section to complete with identical frozen timestamp.
    for (let i = 0; i < 50; i++) {
      const s = await readScheduler(schedFile)
      if (s.tasks[0].status === "abandoned") break
      await new Promise((r) => setTimeout(r, 5))
    }
    expect(delivered).toBe(true)
    expect((await readScheduler(schedFile)).tasks[0].status).toBe("abandoned")
    expect((await readWorkerRegistry(regFile)).assignments.find((a) => a.assignment_id === "t-033")?.pending_abandon_from_lease_epoch).toBeNull()

    // Trigger persistNow() via plugin cleanup while timestamp is still frozen.
    await cleanup()

    const finalReg = await readWorkerRegistry(regFile)
    const abandoned = finalReg.assignments.find((a) => a.assignment_id === "t-033")!
    const other = finalReg.assignments.find((a) => a.assignment_id === "t-033-other")!
    expect(abandoned.pending_abandon_from_lease_epoch).toBeNull()
    expect(abandoned.updated_at).toBe(frozen)
    expect(other.status).toBe("ready")
    expect(other.updated_at).toBe(newer)
  } finally {
    Date.prototype.toISOString = origNow
    await rm(root, { recursive: true, force: true })
  }
})
