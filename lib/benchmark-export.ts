/**
 * Audit-verified benchmark data export (Gate 3 / Wave 3 close-out).
 *
 * A benchmark export is only publishable when it is:
 * - 100% attributed (every row maps to a benchmark case),
 * - reconciled (provider totals agree with the stored disjoint buckets),
 * - free of private prompt/source data (only allowlisted identifiers, counters
 *   and case metadata leave the system),
 * - auditable (a stable content hash proves the exported payload).
 */
import type { AttributionReport, BenchmarkCase } from "./benchmark-attribution"
import { assertBenchmarkComplete } from "./benchmark-attribution"
import type { DisjointBuckets, ProviderNativeUsage, ReconciliationResult } from "./provider-usage"
import { reconcileUsage } from "./provider-usage"

const ALLOWED_PRIVATE_KEYS = new Set(["prompt", "text", "source", "content", "messages", "input", "output", "system", "file", "diff", "body", "raw"])

export interface BenchmarkUsageRow {
  row_id: string
  session_id: string
  provider: string
  model_id: string
  native: ProviderNativeUsage
  buckets: DisjointBuckets
  accounting: { cacheIncludedInPrompt: boolean; reasoningIncludedInOutput: boolean }
  cost_usd: number | null
}

export interface BenchmarkExport {
  benchmark_ids: string[]
  exported_at: string
  cases: Array<Pick<BenchmarkCase, "benchmark_id" | "fixture_id" | "category" | "arm" | "trial" | "task_id" | "assignment_id" | "attempt" | "role" | "profile" | "route_variant">>
  rows: Array<{
    row_id: string
    kind: "inference" | "tool"
    benchmark_id: string
    fixture_id: string
    arm: string
    trial: number
    provider: string | null
    model_id: string | null
    cost_usd: number | null
    buckets: DisjointBuckets | null
    reconciliation: "reconciled" | "unknown" | "mismatch" | null
  }>
  totals: { rows: number; attributed: number; reconciled: number; mismatch: number; unknown: number; cost_usd: number | null }
  content_hash: string
}

/** Deep-canonical content hash (stable across nested key order). */
export function contentHash(value: unknown): string {
  const canonicalize = (input: unknown): unknown => {
    if (Array.isArray(input)) return input.map(canonicalize)
    if (input && typeof input === "object") {
      return Object.fromEntries(Object.keys(input as object).sort().map((key) => [key, canonicalize((input as any)[key])]))
    }
    return input
  }
  const text = JSON.stringify(canonicalize(value))
  let hash = 0
  for (let index = 0; index < text.length; index++) hash = (Math.imul(31, hash) + text.charCodeAt(index)) | 0
  return "h" + (hash >>> 0).toString(16).padStart(8, "0")
}

/** Reject any payload that still carries private prompt/source content. */
export function assertNoPrivateContent(value: unknown, path = "$"): void {
  if (Array.isArray(value)) {
    value.forEach((entry, index) => assertNoPrivateContent(entry, path + "[" + index + "]"))
    return
  }
  if (!value || typeof value !== "object") return
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (ALLOWED_PRIVATE_KEYS.has(key.toLowerCase())) {
      throw new Error("PRIVATE_CONTENT_IN_EXPORT: '" + key + "' at " + path + (typeof entry === "string" ? " (string content)" : ""))
    }
    assertNoPrivateContent(entry, path + "." + key)
  }
}

/**
 * Builds an export only from a complete attribution report. Throws when the run
 * is incomplete, when any row mismatches reconciliation, or when private
 * content would leak. Unknown usage stays unknown (NULL), never zero.
 */
export function buildBenchmarkExport(input: {
  report: AttributionReport
  cases: BenchmarkCase[]
  usage: BenchmarkUsageRow[]
  exportedAt: string
}): BenchmarkExport {
  assertBenchmarkComplete(input.report, input.cases)
  if (Number.isNaN(Date.parse(input.exportedAt))) throw new Error("exportedAt must be an ISO timestamp")
  const usageByRow = new Map(input.usage.map((row) => [row.row_id, row]))
  const reconciliations: Array<{ row: BenchmarkUsageRow; result: ReconciliationResult }> = []
  for (const row of input.report.rows) {
    if (row.status !== "attributed") continue
    const usage = usageByRow.get(row.row_id)
    if (!usage) continue // A tool row may have no inference usage; it is still attributed.
    reconciliations.push({ row: usage, result: reconcileUsage(usage.native, usage.buckets, usage.accounting) })
  }
  const mismatch = reconciliations.filter((entry) => entry.result.status === "mismatch")
  if (mismatch.length > 0) {
    throw new Error("benchmark export blocked: " + mismatch.length + " row(s) failed provider usage reconciliation")
  }
  const pricedCosts = reconciliations.map((entry) => entry.row.cost_usd).filter((cost): cost is number => cost !== null)
  const exportPayload: BenchmarkExport = {
    benchmark_ids: [...new Set(input.cases.map((entry) => entry.benchmark_id))].sort(),
    exported_at: input.exportedAt,
    cases: input.cases.map(({ benchmark_id, fixture_id, category, arm, trial, task_id, assignment_id, attempt, role, profile, route_variant }) =>
      ({ benchmark_id, fixture_id, category, arm, trial, task_id, assignment_id, attempt, role, profile, route_variant })),
    rows: input.report.rows.filter((row) => row.status === "attributed").map((row) => {
      const usage = usageByRow.get(row.row_id)
      return {
        row_id: row.row_id,
        kind: row.kind,
        benchmark_id: (row as any).benchmark_id,
        fixture_id: (row as any).fixture_id,
        arm: (row as any).arm,
        trial: (row as any).trial,
        provider: usage?.provider ?? null,
        model_id: usage?.model_id ?? null,
        cost_usd: usage?.cost_usd ?? null,
        buckets: usage?.buckets ?? null,
        reconciliation: usage ? reconcileUsage(usage.native, usage.buckets, usage.accounting).status : null,
      }
    }),
    totals: {
      rows: input.report.rows.length,
      attributed: input.report.attributed,
      reconciled: reconciliations.filter((entry) => entry.result.status === "reconciled").length,
      mismatch: mismatch.length,
      unknown: reconciliations.filter((entry) => entry.result.status === "unknown").length,
      cost_usd: pricedCosts.length === reconciliations.length && reconciliations.length > 0
        ? pricedCosts.reduce((sum, cost) => sum + cost, 0)
        : null,
    },
    content_hash: "",
  }
  assertNoPrivateContent(exportPayload)
  exportPayload.content_hash = contentHash({ ...exportPayload, content_hash: undefined })
  return exportPayload
}

/** Recompute the hash to verify an export was not edited after generation. */
export function verifyBenchmarkExport(exported: BenchmarkExport): boolean {
  const { content_hash, ...rest } = exported
  return contentHash(rest) === content_hash
}
