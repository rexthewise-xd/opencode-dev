import { expect, test } from "bun:test"
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { buildOperationalSnapshot, executeGuardedControl } from "../../lib/operational-visibility"
import { addTasks, emptyScheduler, schedule } from "../../lib/scheduler-core"
import { writeScheduler } from "../../lib/scheduler-store"
import {
  claimWorkerFiles,
  dispatchWorkPackage,
  emptyWorkerRegistry,
  registerWorkPackage,
  submitWorkPackageResult,
} from "../../lib/worker-registry-core"
import { writeWorkerRegistry } from "../../lib/worker-registry-store"

const now = "2026-12-21T00:00:00.000Z"

test("operational snapshot exposes task tree, DAG, slots, role contracts, and pending verification", async () => {
  const root = await mkdtemp(join(tmpdir(), "ops-vis-"))
  try {
    await mkdir(join(root, ".opencode", "state"), { recursive: true })
    let reg = registerWorkPackage(emptyWorkerRegistry(now), {
      assignment_id: "task-ops-1",
      target_agent: "coder",
      objective: "Implement feature",
      slice_id: "slice-1",
      input_paths: [],
      writable_paths: ["src/lib.rs"],
      expected_outputs: ["updated lib.rs"],
      acceptance_criteria: ["passes check"],
      verification_agent: "verifier",
    }, now)
    reg = dispatchWorkPackage(reg, { assignmentID: "task-ops-1", agent: "coder", sessionID: "sess-1" }, now)
    reg = claimWorkerFiles(reg, {
      assignmentID: "task-ops-1",
      agent: "coder",
      sessionID: "sess-1",
      slice: { sliceId: "slice-1", filesByScope: { assigned_files: ["src/lib.rs"] } },
      files: ["src/lib.rs"],
    }, now)
    reg = submitWorkPackageResult(reg, {
      assignmentID: "task-ops-1",
      agent: "coder",
      sessionID: "sess-1",
      summary: "done",
      changedPaths: ["src/lib.rs"],
      decisions: [],
      blockers: [],
      checksRun: ["cargo check"],
    }, now)
    reg = {
      ...reg,
      assignments: reg.assignments.map((a) =>
        a.assignment_id === "task-ops-1" ? { ...a, status: "ready_for_verification" as const } : a),
    }
    await writeWorkerRegistry(join(root, ".opencode", "state", "worker-registry.json"), reg)

    let sched = emptyScheduler({ total_slots: 4, reserved: { coordinator: 0, verifier: 1, recovery: 1 } }, now)
    sched = addTasks(sched, [
      { task_id: "task-ops-1", depends_on: [], role: "worker", slots: 1, priority: 1 },
      { task_id: "task-ops-2", depends_on: ["task-ops-1"], role: "verifier", slots: 1, priority: 0 },
    ], now)
    schedule(sched, now)
    await writeScheduler(join(root, ".opencode", "state", "scheduler.json"), sched)

    const snapshot = await buildOperationalSnapshot(root)
    expect(snapshot.task_assignment_tree).toHaveLength(1)
    expect(snapshot.pending_verification).toEqual(["task-ops-1"])
    expect(snapshot.dependency_graph.tasks).toHaveLength(2)
    expect(snapshot.dependency_graph.running_slots.total).toBe(1)
    expect(Object.keys(snapshot.role_contracts).length).toBeGreaterThanOrEqual(6)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("guarded controls obey lifecycle rules and never claim session termination", async () => {
  const root = await mkdtemp(join(tmpdir(), "ops-ctrl-"))
  try {
    await mkdir(join(root, ".opencode", "state"), { recursive: true })
    const reg = registerWorkPackage(emptyWorkerRegistry(now), {
      assignment_id: "task-ctrl-1",
      target_agent: "coder",
      objective: "Implement feature",
      slice_id: "slice-1",
      input_paths: [],
      writable_paths: ["src/lib.rs"],
      expected_outputs: ["updated lib.rs"],
      acceptance_criteria: ["passes check"],
      verification_agent: "verifier",
    }, now)
    await writeWorkerRegistry(join(root, ".opencode", "state", "worker-registry.json"), reg)

    // request_verification on a `ready` assignment must fail lifecycle rule.
    await expect(executeGuardedControl({
      workspaceRoot: root,
      action: "request_verification",
      assignmentId: "task-ctrl-1",
      actor: "orchestrator",
      reason: "premature",
    })).rejects.toThrow("not eligible for verification")

    const abandoned = await executeGuardedControl({
      workspaceRoot: root,
      action: "abandon_assignment",
      assignmentId: "task-ctrl-1",
      actor: "orchestrator",
      reason: "superseded",
    })
    expect(abandoned.status).toBe("abandoned")
    expect(abandoned.active_worker_session_terminated).toBe(false)
    expect(abandoned.note).toContain("NOT terminated")
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
