import { expect, test } from "bun:test"
import {
  assertBenchmarkComplete,
  attributeRows,
  summarizeByArm,
  type BenchmarkCase,
} from "../../lib/benchmark-attribution"

function caseOf(overrides: Partial<BenchmarkCase> = {}): BenchmarkCase {
  return {
    benchmark_id: "bench-1",
    fixture_id: "fixture-a",
    category: "coding",
    arm: "SA-Verified",
    trial: 1,
    session_ids: ["s-1"],
    task_id: "task-a",
    assignment_id: "assignment-a",
    attempt: 1,
    role: "coder",
    profile: "general",
    route_variant: "coding",
    ...overrides,
  }
}

test("T-17: every row maps to exactly one benchmark case or is explicitly rejected", () => {
  const cases = [caseOf(), caseOf({ arm: "DA", trial: 2, session_ids: ["s-2"] })]
  const rows = [
    { row_id: "r-1", kind: "inference" as const, session_id: "s-1", at: "2026-12-18T00:00:00Z" },
    { row_id: "r-2", kind: "tool" as const, session_id: "s-1", at: "2026-12-18T00:00:01Z" },
    { row_id: "r-3", kind: "inference" as const, session_id: "s-3", at: "2026-12-18T00:00:02Z" },
  ]
  const report = attributeRows(cases, rows)
  expect(report.percentAttributed).toBeCloseTo(66.667, 1)
  expect(report.complete).toBe(false)
  expect(report.rows.filter((row) => row.status === "attributed").length).toBe(2)
  const rejected = report.rows.find((row) => row.row_id === "r-3") as any
  expect(rejected.reason).toBe("session is not part of any benchmark case")
  // A run with unattributed rows cannot be closed.
  expect(() => assertBenchmarkComplete(report, cases)).toThrow("incomplete")
})

test("T-17: duplicate row ids are rejected, not double-counted", () => {
  const cases = [caseOf()]
  const rows = [
    { row_id: "dup", kind: "inference" as const, session_id: "s-1", at: "2026-12-18T00:00:00Z" },
    { row_id: "dup", kind: "inference" as const, session_id: "s-1", at: "2026-12-18T00:00:00Z" },
  ]
  const report = attributeRows(cases, rows)
  expect(report.duplicates).toEqual(["dup"])
  expect(report.complete).toBe(false)
  expect(report.rows.filter((row) => row.status === "attributed").length).toBe(1)
})

test("a session claimed by two benchmark cases is a configuration error, not an overlap", () => {
  expect(() => attributeRows([caseOf(), caseOf({ fixture_id: "fixture-b", session_ids: ["s-1"] })], []))
    .toThrow("claimed by more than one benchmark case")
})

test("multi-session cases and matched arms attribute cleanly and summarize by arm", () => {
  const cases = [caseOf({ session_ids: ["s-1", "s-1b"] }), caseOf({ arm: "DA", trial: 2, session_ids: ["s-2"] })]
  const rows = [
    { row_id: "a", kind: "inference" as const, session_id: "s-1", at: "2026-12-18T00:00:00Z" },
    { row_id: "b", kind: "tool" as const, session_id: "s-1b", at: "2026-12-18T00:00:01Z" },
    { row_id: "c", kind: "inference" as const, session_id: "s-2", at: "2026-12-18T00:00:02Z" },
  ]
  const report = attributeRows(cases, rows)
  expect(report.complete).toBe(true)
  assertBenchmarkComplete(report, cases)
  const summary = summarizeByArm(report)
  expect(summary["SA-Verified"]).toEqual({ rows: 2, inference: 1, tool: 1 })
  expect(summary["DA"]).toEqual({ rows: 1, inference: 1, tool: 0 })
})

test("matched arms must have equal trial counts per fixture, or the run is rejected", () => {
  const cases = [
    { ...caseOf(), fixture_id: "f", arm: "SA-Verified" as const, trial: 1, session_ids: ["ma-1"] },
    { ...caseOf(), fixture_id: "f", arm: "DA" as const, trial: 2, session_ids: ["ma-2"] },
    { ...caseOf(), fixture_id: "f", arm: "DA" as const, trial: 2, session_ids: ["ma-3"] }, // two DA trials, one SA — unmatched
  ]
  expect(() => assertBenchmarkComplete(attributeRows(cases, [
    { row_id: "1", kind: "inference" as const, session_id: "ma-1", at: "2026-12-18T00:00:00Z" },
    { row_id: "2", kind: "inference" as const, session_id: "ma-2", at: "2026-12-18T00:00:00Z" },
    { row_id: "3", kind: "inference" as const, session_id: "ma-3", at: "2026-12-18T00:00:00Z" },
  ]), cases)).toThrow("unequal arm counts")
})
