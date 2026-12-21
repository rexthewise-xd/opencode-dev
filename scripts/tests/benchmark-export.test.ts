import { expect, test } from "bun:test"
import {
  assertNoPrivateContent,
  buildBenchmarkExport,
  contentHash,
  verifyBenchmarkExport,
} from "../../lib/benchmark-export"
import { attributeRows, type BenchmarkCase } from "../../lib/benchmark-attribution"

function caseOf(overrides: Partial<BenchmarkCase> = {}): BenchmarkCase {
  return {
    benchmark_id: "bench-1",
    fixture_id: "f-1",
    category: "coding",
    arm: "SA-Verified",
    trial: 1,
    session_ids: ["s-1"],
    task_id: "task-1",
    assignment_id: "a-1",
    attempt: 1,
    role: "coder",
    profile: "general",
    route_variant: "coding",
    ...overrides,
  }
}

const cases = [caseOf()]
const usage = [
  {
    row_id: "r-1",
    session_id: "s-1",
    provider: "gproxy",
    model_id: "default",
    native: { prompt_total: 10_000, output_total: 1_200, cache_read: 4_000, cache_write: 1_000, visible_output: null, reasoning: 200 },
    buckets: { uncached_input: 5_000, cache_read: 4_000, cache_write: 1_000, visible_output: 1_000, reasoning: 200 },
    accounting: { cacheIncludedInPrompt: true, reasoningIncludedInOutput: true },
    cost_usd: 0.5,
  },
]

function reportWith(rows: Array<{ row_id: string; session_id: string }>) {
  return attributeRows(cases, rows.map((row) => ({ row_id: row.row_id, kind: "inference" as const, session_id: row.session_id, at: "2026-12-18T00:00:00Z" })))
}

test("a complete, reconciled run exports with a verifying hash and no private content", () => {
  const report = reportWith([{ row_id: "r-1", session_id: "s-1" }])
  const exported = buildBenchmarkExport({ report, cases, usage, exportedAt: "2026-12-18T00:00:00.000Z" })
  expect(exported.totals.rows).toBe(1)
  expect(exported.totals.attributed).toBe(1)
  expect(exported.totals.reconciled).toBe(1)
  expect(exported.totals.mismatch).toBe(0)
  expect(exported.totals.cost_usd).toBe(0.5)
  expect(verifyBenchmarkExport(exported)).toBe(true)
})

test("an incomplete run cannot be exported", () => {
  const report = reportWith([
    { row_id: "r-1", session_id: "s-1" },
    { row_id: "r-2", session_id: "s-nobody" },
  ])
  expect(() => buildBenchmarkExport({ report, cases, usage, exportedAt: "2026-12-18T00:00:00.000Z" }))
    .toThrow("incomplete")
})

test("a reconciliation mismatch blocks the export instead of being shipped", () => {
  const badUsage = [{ ...usage[0], buckets: { ...usage[0].buckets, uncached_input: 9_000 } }]
  const report = reportWith([{ row_id: "r-1", session_id: "s-1" }])
  expect(() => buildBenchmarkExport({ report, cases, usage: badUsage, exportedAt: "2026-12-18T00:00:00.000Z" }))
    .toThrow("failed provider usage reconciliation")
})

test("unknown usage stays unknown (NULL) in the export, never zero", () => {
  const unknownUsage = [{ ...usage[0], cost_usd: null, buckets: { ...usage[0].buckets, visible_output: null } }]
  const report = reportWith([{ row_id: "r-1", session_id: "s-1" }])
  const exported = buildBenchmarkExport({ report, cases, usage: unknownUsage, exportedAt: "2026-12-18T00:00:00.000Z" })
  expect(exported.rows[0].cost_usd).toBeNull()
})

test("private prompt/source content anywhere in the payload is a hard error", () => {
  expect(() => assertNoPrivateContent({ rows: [{ prompt: "implement x" }] })).toThrow("PRIVATE_CONTENT_IN_EXPORT")
  expect(() => assertNoPrivateContent({ nested: { source: "leak" } })).toThrow("PRIVATE_CONTENT_IN_EXPORT")
  expect(() => assertNoPrivateContent({ safe: ["a", "b"], row_id: "r" })).not.toThrow()
})

test("the content hash is stable and a tampered export fails verification", () => {
  expect(contentHash({ a: 1, b: { c: 2 } })).toBe(contentHash({ b: { c: 2 }, a: 1 }))
  const report = reportWith([{ row_id: "r-1", session_id: "s-1" }])
  const exported = buildBenchmarkExport({ report, cases, usage, exportedAt: "2026-12-18T00:00:00.000Z" })
  expect(verifyBenchmarkExport({ ...exported, totals: { ...exported.totals, cost_usd: 999 } })).toBe(false)
})
