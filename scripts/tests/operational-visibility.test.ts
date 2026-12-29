import { expect, test } from "bun:test"
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { buildOperationalSnapshot, executeGuardedControl } from "../../lib/operational-visibility"
import { addTasks, emptyScheduler, runningSlots, schedule } from "../../lib/scheduler-core"
import { readScheduler, writeScheduler, updateScheduler } from "../../lib/scheduler-store"
import {
  applyWorkerEvent,
  claimWorkerFiles,
  dispatchWorkPackage,
  emptyWorkerRegistry,
  failWorkPackageDispatch,
  registerWorkPackage,
  submitWorkPackageResult,
} from "../../lib/worker-registry-core"
import { writeWorkerRegistry, updateWorkerRegistry } from "../../lib/worker-registry-store"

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
    expect(snapshot.task_assignment_tree[0].selected_profile).toBe("coder")
    expect(snapshot.task_assignment_tree[0].role_contract?.agent).toBe("coder")
    expect(snapshot.task_assignment_tree[0].actual_model).toBeNull()
    expect(snapshot.budget_and_usage.observed_cost_usd).toBeNull()
    expect(snapshot.event_timeline.length).toBeGreaterThan(0)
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
    let sched = emptyScheduler({ total_slots: 4, reserved: { coordinator: 0, verifier: 1, recovery: 1 } }, now)
    sched = addTasks(sched, [{ task_id: "task-ctrl-1", depends_on: [], role: "worker", slots: 1, priority: 0 }], now)
    await writeScheduler(join(root, ".opencode", "state", "scheduler.json"), sched)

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

test("pause/resume admission controls guard new dispatches without touching live sessions", async () => {
  const root = await mkdtemp(join(tmpdir(), "ops-pause-"))
  try {
    await mkdir(join(root, ".opencode", "state"), { recursive: true })
    const paused = await executeGuardedControl({
      workspaceRoot: root,
      action: "pause_admission",
      assignmentId: "",
      actor: "orchestrator",
      reason: "maintenance",
    })
    expect(paused.active_worker_session_terminated).toBe(false)
    const snapshot = await buildOperationalSnapshot(root)
    expect(snapshot.dependency_graph.admission_paused).toBe(true)

    await executeGuardedControl({
      workspaceRoot: root,
      action: "resume_scheduling",
      assignmentId: "",
      actor: "orchestrator",
      reason: "maintenance complete",
    })
    const after = await buildOperationalSnapshot(root)
    expect(after.dependency_graph.admission_paused).toBe(false)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("cancel, retry, and reassign guarded controls enforce lifecycle and capability invariants", async () => {
  const root = await mkdtemp(join(tmpdir(), "ops-retry-"))
  try {
    await mkdir(join(root, ".opencode", "state"), { recursive: true })
    let reg = registerWorkPackage(emptyWorkerRegistry(now), {
      assignment_id: "task-cancel-1",
      target_agent: "coder",
      objective: "Cancel before claim",
      slice_id: "slice-1",
      input_paths: [],
      writable_paths: ["src/a.rs"],
      expected_outputs: ["a.rs"],
      acceptance_criteria: ["compiles"],
      verification_agent: "verifier",
    }, now)
    reg = registerWorkPackage(reg, {
      assignment_id: "task-retry-1",
      target_agent: "coder",
      objective: "Retry blocked task",
      slice_id: "slice-1",
      input_paths: [],
      writable_paths: ["src/b.rs"],
      expected_outputs: ["b.rs"],
      acceptance_criteria: ["compiles"],
      verification_agent: "verifier",
    }, now)
    reg = dispatchWorkPackage(reg, { assignmentID: "task-retry-1", agent: "coder", sessionID: "sess-retry" }, now)
    reg = failWorkPackageDispatch(reg, { assignmentID: "task-retry-1", sessionID: "sess-retry", reason: "transport error" }, now)
    reg = applyWorkerEvent(reg, { type: "session.execution.failed", data: { sessionID: "sess-retry" } }, null, now)
    await writeWorkerRegistry(join(root, ".opencode", "state", "worker-registry.json"), reg)

    let sched = emptyScheduler({ total_slots: 4, reserved: { coordinator: 0, verifier: 1, recovery: 1 } }, now)
    sched = addTasks(sched, [
      { task_id: "task-retry-1", depends_on: [], role: "worker", slots: 1, priority: 0 },
      { task_id: "task-cancel-1", depends_on: [], role: "worker", slots: 1, priority: 0 },
    ], now)
    schedule(sched, now)
    sched.tasks[0].status = "blocked"
    sched.tasks[0].active_attempt = null
    await writeScheduler(join(root, ".opencode", "state", "scheduler.json"), sched)

    const cancelled = await executeGuardedControl({
      workspaceRoot: root,
      action: "cancel_assignment",
      assignmentId: "task-cancel-1",
      actor: "orchestrator",
      reason: "no longer needed",
    })
    expect(cancelled.status).toBe("abandoned")
    expect(cancelled.active_worker_session_terminated).toBe(false)

    // Reassign to disallowed agent (explorer is read-only) must fail closed.
    await expect(executeGuardedControl({
      workspaceRoot: root,
      action: "reassign_assignment",
      assignmentId: "task-retry-1",
      actor: "orchestrator",
      targetAgent: "explorer",
      reason: "bad reassign",
    })).rejects.toThrow("not a registered slice-writing agent")

    const retried = await executeGuardedControl({
      workspaceRoot: root,
      action: "retry_assignment",
      assignmentId: "task-retry-1",
      actor: "orchestrator",
      reason: "transient transport failure",
    })
    expect(retried.status).toBe("ready")
    const reassigned = await executeGuardedControl({
      workspaceRoot: root,
      action: "reassign_assignment",
      assignmentId: "task-retry-1",
      actor: "orchestrator",
      targetAgent: "builder",
      reason: "move to builder",
    })
    expect(reassigned.status).toBe("ready")

    // Exceeding retry limit (max_attempts=3) fails closed with RETRY_LIMIT_EXCEEDED.
    for (let i = 0; i < 2; i++) {
      await updateWorkerRegistry(join(root, ".opencode", "state", "worker-registry.json"), (r) => ({
        ...r,
        assignments: r.assignments.map((a) => a.assignment_id === "task-retry-1" ? { ...a, status: "blocked" as const, dispatch_session_id: "sess-retry" } : a),
      }))
      await updateScheduler(join(root, ".opencode", "state", "scheduler.json"), (s) => {
        s.tasks[0].status = "blocked"
        return s
      })
      await executeGuardedControl({
        workspaceRoot: root,
        action: "retry_assignment",
        assignmentId: "task-retry-1",
        actor: "orchestrator",
        reason: "retry " + (i + 2),
      })
    }
    await updateWorkerRegistry(join(root, ".opencode", "state", "worker-registry.json"), (r) => ({
      ...r,
      assignments: r.assignments.map((a) => a.assignment_id === "task-retry-1" ? { ...a, status: "blocked" as const, dispatch_session_id: "sess-retry" } : a),
    }))
    await expect(executeGuardedControl({
      workspaceRoot: root,
      action: "retry_assignment",
      assignmentId: "task-retry-1",
      actor: "orchestrator",
      reason: "retry beyond cap",
    })).rejects.toThrow("RETRY_LIMIT_EXCEEDED")
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("operational snapshot populates budget_and_usage.rpm_tpm_pressure from scheduler route samples", async () => {
  const root = await mkdtemp(join(tmpdir(), "ops-rpm-"))
  try {
    await mkdir(join(root, ".opencode", "state"), { recursive: true })
    await writeWorkerRegistry(join(root, ".opencode", "state", "worker-registry.json"), emptyWorkerRegistry(now))
    const { recordRouteUsage } = await import("../../lib/scheduler-core")
    const sched = emptyScheduler({ total_slots: 4, reserved: { coordinator: 0, verifier: 1, recovery: 1 }, route_limits: { "gproxy:coder": { rpm: 10, tpm: 50_000 } } })
    recordRouteUsage(sched, "gproxy:coder", 1200)
    await writeScheduler(join(root, ".opencode", "state", "scheduler.json"), sched)

    const snapshot = await buildOperationalSnapshot(root)
    expect(snapshot.budget_and_usage.observed_requests).toBe(1)
    expect(snapshot.budget_and_usage.rpm_tpm_pressure).toContain("gproxy:coder:rpm=1/10,tpm=1200/50000")
    expect(snapshot.budget_and_usage.source).toBe("scheduler.route_samples")
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("cancel_assignment and abandon_assignment retain live slot until termination confirmation", async () => {
  const root = await mkdtemp(join(tmpdir(), "ops-pending-stop-"))
  try {
    await mkdir(join(root, ".opencode", "state"), { recursive: true })
    let reg = registerWorkPackage(emptyWorkerRegistry(now), {
      assignment_id: "task-live-abandon",
      target_agent: "coder",
      objective: "Abandon while scheduler attempt running",
      slice_id: "slice-1",
      input_paths: [],
      writable_paths: ["src/a.rs"],
      expected_outputs: ["a.rs"],
      acceptance_criteria: ["compiles"],
      verification_agent: "verifier",
    }, now)
    reg = dispatchWorkPackage(reg, { assignmentID: "task-live-abandon", agent: "coder", sessionID: "sess-live-1" }, now)
    reg = applyWorkerEvent(reg, { type: "session.execution.interrupted", data: { sessionID: "sess-live-1" } }, null, now)
    await writeWorkerRegistry(join(root, ".opencode", "state", "worker-registry.json"), reg)

    let sched = emptyScheduler({ total_slots: 3, reserved: { coordinator: 0, verifier: 1, recovery: 1 } }, now)
    sched = addTasks(sched, [{ task_id: "task-live-abandon", depends_on: [], role: "worker", slots: 1, priority: 0 }], now)
    schedule(sched, now)
    await writeScheduler(join(root, ".opencode", "state", "scheduler.json"), sched)

    const abandoned = await executeGuardedControl({
      workspaceRoot: root,
      action: "abandon_assignment",
      assignmentId: "task-live-abandon",
      actor: "orchestrator",
      reason: "operator abandon",
    })
    expect(abandoned.active_worker_session_terminated).toBe(false)
    expect(abandoned.note).toContain("remains reserved pending confirmed worker termination")
    const after = await readScheduler(join(root, ".opencode", "state", "scheduler.json"))
    expect(runningSlots(after).total).toBe(1)
    const task = after.tasks.find((t: any) => t.task_id === "task-live-abandon")
    expect(task?.status).toBe("running")
    expect(task?.active_attempt?.stop_requested_at).toBeTruthy()
    expect(task?.active_attempt?.stop_disposition).toBe("abandoned")
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("retry_assignment does not mutate registry when scheduler cannot requeue (Case B)", async () => {
  const { readFile } = await import("node:fs/promises")
  const root = await mkdtemp(join(tmpdir(), "ops-retry-caseb-"))
  try {
    await mkdir(join(root, ".opencode", "state"), { recursive: true })
    const regFile = join(root, ".opencode", "state", "worker-registry.json")
    const schedFile = join(root, ".opencode", "state", "scheduler.json")

    let reg = registerWorkPackage(emptyWorkerRegistry(now), {
      assignment_id: "task-caseb",
      target_agent: "coder",
      objective: "Case B",
      slice_id: "slice-1",
      input_paths: [],
      writable_paths: ["src/a.rs"],
      expected_outputs: ["a.rs"],
      acceptance_criteria: ["ok"],
      verification_agent: "verifier",
    }, now)
    reg = dispatchWorkPackage(reg, { assignmentID: "task-caseb", agent: "coder", sessionID: "sess-b" }, now)
    reg = failWorkPackageDispatch(reg, { assignmentID: "task-caseb", sessionID: "sess-b", reason: "fail" }, now)
    reg = applyWorkerEvent(reg, { type: "session.execution.failed", data: { sessionID: "sess-b" } }, null, now)
    await writeWorkerRegistry(regFile, reg)
    const beforeRegBytes = await readFile(regFile, "utf8")

    const sched = emptyScheduler({ total_slots: 4, reserved: { coordinator: 0, verifier: 1, recovery: 1 } }, now)
    addTasks(sched, [{ task_id: "task-caseb", depends_on: [], role: "worker", slots: 1, priority: 0 }], now)
    schedule(sched, now)
    // Stuck in awaiting_verification — cannot be requeued.
    sched.tasks[0].status = "awaiting_verification"
    sched.tasks[0].active_attempt = null
    await writeScheduler(schedFile, sched)
    const beforeSchedBytes = await readFile(schedFile, "utf8")

    await expect(executeGuardedControl({
      workspaceRoot: root,
      action: "retry_assignment",
      assignmentId: "task-caseb",
      actor: "orchestrator",
      reason: "retry on awaiting_verification",
    })).rejects.toThrow("cannot requeue task 'task-caseb' in status=awaiting_verification")

    expect(await readFile(regFile, "utf8")).toBe(beforeRegBytes)
    expect(await readFile(schedFile, "utf8")).toBe(beforeSchedBytes)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("retry_assignment does not mutate scheduler when worker is still active", async () => {
  const { readFile } = await import("node:fs/promises")
  const root = await mkdtemp(join(tmpdir(), "ops-retry-active-"))
  try {
    await mkdir(join(root, ".opencode", "state"), { recursive: true })
    const regFile = join(root, ".opencode", "state", "worker-registry.json")
    const schedFile = join(root, ".opencode", "state", "scheduler.json")

    let reg = registerWorkPackage(emptyWorkerRegistry(now), {
      assignment_id: "task-active",
      target_agent: "coder",
      objective: "Active worker",
      slice_id: "slice-1",
      input_paths: [],
      writable_paths: ["src/a.rs"],
      expected_outputs: ["a.rs"],
      acceptance_criteria: ["ok"],
      verification_agent: "verifier",
    }, now)
    reg = dispatchWorkPackage(reg, { assignmentID: "task-active", agent: "coder", sessionID: "sess-a" }, now)
    reg = applyWorkerEvent(reg, { type: "session.step.started", data: { sessionID: "sess-a", agent: "coder" } }, null, now)
    reg = failWorkPackageDispatch(reg, { assignmentID: "task-active", sessionID: "sess-a", reason: "fail" }, now)
    await writeWorkerRegistry(regFile, reg)
    const beforeRegBytes = await readFile(regFile, "utf8")

    const sched = emptyScheduler({ total_slots: 4, reserved: { coordinator: 0, verifier: 1, recovery: 1 } }, now)
    addTasks(sched, [{ task_id: "task-active", depends_on: [], role: "worker", slots: 1, priority: 0 }], now)
    sched.tasks[0].status = "blocked"
    await writeScheduler(schedFile, sched)
    const beforeSchedBytes = await readFile(schedFile, "utf8")

    await expect(executeGuardedControl({
      workspaceRoot: root,
      action: "retry_assignment",
      assignmentId: "task-active",
      actor: "orchestrator",
      reason: "retry while active",
    })).rejects.toThrow("active or unknown")

    expect(await readFile(regFile, "utf8")).toBe(beforeRegBytes)
    expect(await readFile(schedFile, "utf8")).toBe(beforeSchedBytes)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
