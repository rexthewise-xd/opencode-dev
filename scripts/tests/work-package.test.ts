import { expect, test } from "bun:test"
import { emptyWorkerRegistry, registerWorkPackage, type WorkerRecord, type WorkerRegistry } from "../../lib/worker-registry-core"
import { validateWorkPackage, type WorkPackageInput } from "../../lib/work-package"

const context = () => ({
  activeSliceId: "slice-62",
  filesByScope: {
    assigned_files: ["src/one.ts", "src/two.ts"],
    builder_files: ["tests/one.test.ts", "tests/two.test.ts"],
    scaffolding_files: ["src/new.ts"],
    schema_files: ["schemas/project.schema.json"],
  },
  registry: emptyWorkerRegistry("2026-12-15T00:00:00.000Z"),
})

const input = (overrides: Partial<WorkPackageInput> = {}): WorkPackageInput => ({
  assignment_id: "task-001",
  target_agent: "coder",
  objective: "Implement the isolated adapter behavior.",
  slice_id: "slice-62",
  input_paths: ["src/one.ts"],
  writable_paths: ["src/two.ts"],
  expected_outputs: ["Updated adapter implementation"],
  acceptance_criteria: ["No behavior regressions", "Existing interfaces remain compatible"],
  verification_agent: "verifier",
  ...overrides,
})

test("valid work package is normalized and carries exact worker instructions", () => {
  const result = validateWorkPackage(input(), context())
  expect(result.status).toBe("ready_for_dispatch")
  expect(result.writable_paths).toEqual(["src/two.ts"])
  expect(result.preflight).toEqual({
    capability_registered: true,
    target_scope_valid: true,
    slice_valid: true,
    inputs_valid: true,
    write_paths_unowned: true,
    verifier_valid: true,
  })
  expect(result.dispatch_instructions.join("\n")).toContain("harness_claim")
})

test("unknown agent and coordination role are rejected before dispatch", () => {
  expect(() => validateWorkPackage(input({ target_agent: "brand-new-agent" }), context()))
    .toThrow("not registered")
  expect(() => validateWorkPackage(input({ target_agent: "orchestrator" }), context()))
    .toThrow("coordination role")
})

test("wrong slice, wrong resource scope and read-only writer mismatch are rejected", () => {
  expect(() => validateWorkPackage(input({ slice_id: "slice-61" }), context()))
    .toThrow("slice mismatch")
  expect(() => validateWorkPackage(input({ writable_paths: ["tests/one.test.ts"] }), context()))
    .toThrow("central path policy")
  expect(() => validateWorkPackage(input({ target_agent: "explorer", writable_paths: ["src/two.ts"] }), context()))
    .toThrow("read-only agent")
  expect(() => validateWorkPackage(input({ target_agent: "builder", writable_paths: [] }), context()))
    .toThrow("requires at least one exact writable path")
})

test("central path restrictions are applied before worker dispatch", () => {
  expect(() => validateWorkPackage(input({ writable_paths: ["Cargo.toml"] }), context()))
    .toThrow("central path policy")
  expect(() => validateWorkPackage(input({ writable_paths: ["tests/one.test.ts"] }), context()))
    .toThrow("central path policy")
  expect(() => validateWorkPackage(input({ target_agent: "builder", writable_paths: ["docs/architecture.md"] }), context()))
    .toThrow("central path policy")
})

test("verification role must be separately declared as a verifier or reviewer", () => {
  expect(() => validateWorkPackage(input({ verification_agent: "explorer" }), context()))
    .toThrow("not declared as a verifier or reviewer")
  expect(() => validateWorkPackage(input({ verification_agent: "coder" }), context()))
    .toThrow("not declared as a verifier or reviewer")
  expect(() => validateWorkPackage(input({ target_agent: "verifier", verification_agent: "verifier", writable_paths: [] }), context()))
    .toThrow("verification_agent must be separate")
})

test("already active work package IDs and reserved file paths are rejected", () => {
  const now = "2026-12-15T00:00:00.000Z"
  const worker: WorkerRecord = {
    session_id: "builder-session",
    agent: "builder",
    status: "active",
    slice_id: "slice-62",
    assignment_id: "task-001",
    owned_files: ["tests/one.test.ts"],
    parent_id: null,
    started_at: now,
    last_seen_at: now,
    last_event: "worker.files.claimed",
  }
  const ctx = context()
  ctx.registry.workers.push(worker)
  expect(() => validateWorkPackage(input(), ctx)).toThrow("already active")

  const second = context()
  second.registry.workers.push({ ...worker, assignment_id: "another-task" })
  expect(() => validateWorkPackage(input({
    assignment_id: "task-002",
    writable_paths: ["tests/one.test.ts"],
    target_agent: "builder",
  }), second)).toThrow("already reserved")
})

test("task contract requires stable IDs, outputs and actionable acceptance criteria", () => {
  expect(() => validateWorkPackage(input({ assignment_id: "bad id" }), context()))
    .toThrow("unsupported characters")
  expect(() => validateWorkPackage(input({ expected_outputs: [] }), context()))
    .toThrow("expected_outputs")
  expect(() => validateWorkPackage(input({ acceptance_criteria: ["", "criterion"] }), context()))
    .toThrow("acceptance_criteria[0] is required")
  expect(() => validateWorkPackage(input({ objective: " " }), context()))
    .toThrow("objective is required")
})

test("new resource categories can support future agents without changing the validator", () => {
  const ctx = context()
  ctx.filesByScope.schema_files = ["schemas/project.schema.json"]
  // A future writer remains blocked until registered; no parser special case grants access.
  expect(() => validateWorkPackage(input({
    target_agent: "schema-author",
    writable_paths: ["schemas/project.schema.json"],
  }), ctx)).toThrow("not registered")
})
test("verification-pending and blocked assignments continue reserving their exact paths", () => {
  for (const status of ["ready_for_verification", "blocked"] as const) {
    const ctx = context()
    ctx.registry = registerWorkPackage(ctx.registry, {
      assignment_id: "existing-" + status,
      target_agent: "coder",
      objective: "Existing package awaiting verification or remediation.",
      slice_id: "slice-62",
      input_paths: [],
      writable_paths: ["src/two.ts"],
      expected_outputs: ["Updated adapter"],
      acceptance_criteria: ["Focused checks pass"],
      verification_agent: "verifier",
    })
    ctx.registry.assignments[0].status = status
    expect(() => validateWorkPackage(input({ assignment_id: "new-" + status }), ctx))
      .toThrow("reserved by assignment")
  }
})
