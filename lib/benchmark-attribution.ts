/**
 * Benchmark correlation and 100% event attribution (Gate 3 / Phase 5 item 2).
 *
 * Pure domain logic over the existing telemetry event vocabulary in
 * `observability/collector/opencode-events.ts`; no second telemetry system.
 *
 * Invariants:
 * - Every inference/tool row in a benchmark window maps to a benchmark
 *   task/assignment (plus attempt/role/profile/route-variant/session correlation)
 *   or is explicitly rejected with a reason. Nothing is silently dropped or
 *   silently attributed.
 * - Attribution is by exact identifiers only. No fuzzy matching, no "closest
 *   session": an unattributable row is a rejection, not a guess.
 * - A benchmark run cannot close while any row is unattributed.
 */

export type BenchmarkArm = "SA-Direct" | "SA-Verified" | "FA" | "DA"

export interface BenchmarkCase {
  benchmark_id: string
  fixture_id: string
  category: string
  arm: BenchmarkArm
  trial: number
  /** Sessions this case is allowed to produce (task/assignment/attempt lineage). */
  session_ids: string[]
  task_id: string
  assignment_id: string
  attempt: number
  role: string
  profile: string
  route_variant: string
}

export interface BenchmarkedRow {
  row_id: string
  kind: "inference" | "tool"
  session_id: string
  at: string
}

export interface AttributedRow {
  row_id: string
  kind: "inference" | "tool"
  status: "attributed"
  benchmark_id: string
  fixture_id: string
  arm: BenchmarkArm
  trial: number
  task_id: string
  assignment_id: string
  attempt: number
  role: string
  profile: string
  route_variant: string
}

export interface RejectedRow {
  row_id: string
  kind: "inference" | "tool"
  status: "rejected"
  reason: string
  session_id: string
}

export interface AttributionReport {
  total: number
  attributed: number
  rejected: number
  percentAttributed: number
  complete: boolean
  rows: Array<AttributedRow | RejectedRow>
  duplicates: string[]
}

export function attributeRows(cases: BenchmarkCase[], rows: BenchmarkedRow[]): AttributionReport {
  const byCaseKey = new Map<string, BenchmarkCase[]>()
  for (const entry of cases) {
    if (!entry.benchmark_id.trim() || !entry.fixture_id.trim() || !entry.session_ids.length) {
      throw new Error("benchmark case " + (entry.benchmark_id || "<missing>") + " needs an id, fixture and at least one session")
    }
    if (!Number.isSafeInteger(entry.trial) || entry.trial < 1) throw new Error("benchmark case " + entry.benchmark_id + " needs a positive trial number")
    for (const session of entry.session_ids) {
      const list = byCaseKey.get(session) ?? []
      // One session belongs to exactly one benchmark case. Any other claimant is a
      // configuration error: shared sessions would double-attribute usage across
      // arms, even when the arm name happens to match.
      if (list.length > 0) {
        throw new Error("session " + session + " is claimed by more than one benchmark case")
      }
      byCaseKey.set(session, [entry])
    }
  }

  const seen = new Set<string>()
  const duplicates: string[] = []
  const output: Array<AttributedRow | RejectedRow> = []
  for (const row of rows) {
    if (seen.has(row.row_id)) {
      duplicates.push(row.row_id)
      output.push({ row_id: row.row_id, kind: row.kind, status: "rejected", reason: "duplicate row id", session_id: row.session_id })
      continue
    }
    seen.add(row.row_id)
    const matches = byCaseKey.get(row.session_id) ?? []
    if (matches.length !== 1) {
      output.push({
        row_id: row.row_id,
        kind: row.kind,
        status: "rejected",
        reason: matches.length === 0 ? "session is not part of any benchmark case" : "session matches multiple benchmark cases",
        session_id: row.session_id,
      })
      continue
    }
    const match = matches[0]
    output.push({
      row_id: row.row_id,
      kind: row.kind,
      status: "attributed",
      benchmark_id: match.benchmark_id,
      fixture_id: match.fixture_id,
      arm: match.arm,
      trial: match.trial,
      task_id: match.task_id,
      assignment_id: match.assignment_id,
      attempt: match.attempt,
      role: match.role,
      profile: match.profile,
      route_variant: match.route_variant,
    })
  }

  const attributed = output.filter((row) => row.status === "attributed").length
  return {
    total: rows.length,
    attributed,
    rejected: output.length - attributed,
    percentAttributed: rows.length === 0 ? 0 : (attributed / rows.length) * 100,
    complete: rows.length > 0 && attributed === rows.length,
    rows: output,
    duplicates,
  }
}

/** A run may only be closed when every row is attributed and trial counts are equal. */
export function assertBenchmarkComplete(report: AttributionReport, cases: BenchmarkCase[]): void {
  if (report.total === 0) throw new Error("benchmark run has no rows")
  if (!report.complete) {
    const rejected = report.rows.filter((row) => row.status === "rejected").map((row) => row.row_id + ": " + (row as RejectedRow).reason)
    throw new Error("benchmark run is incomplete: " + report.rejected + " unattributed row(s): " + rejected.slice(0, 5).join("; "))
  }
  const arms = new Map<string, number>()
  for (const entry of cases) arms.set(entry.arm, (arms.get(entry.arm) ?? 0) + 1)
  for (const entry of cases) {
    const sameFixture = cases.filter((other) => other.fixture_id === entry.fixture_id)
    const counts = new Map<number, number>()
    for (const other of sameFixture) counts.set(other.trial, (counts.get(other.trial) ?? 0) + 1)
    const armsPerFixture = new Set(sameFixture.map((other) => other.arm))
    if (armsPerFixture.size > 1) {
      const first = [...counts.values()][0]
      if ([...counts.values()].some((count) => count !== first)) {
        throw new Error("fixture " + entry.fixture_id + " has unequal arm counts across trials; the comparison would not be matched")
      }
    }
  }
}

/** Group attributed rows into per-arm totals for matched comparison. */
export function summarizeByArm(report: AttributionReport): Record<string, { rows: number; inference: number; tool: number }> {
  const summary: Record<string, { rows: number; inference: number; tool: number }> = {}
  for (const row of report.rows) {
    if (row.status !== "attributed") continue
    const entry = summary[row.arm] ?? { rows: 0, inference: 0, tool: 0 }
    entry.rows += 1
    if (row.kind === "inference") entry.inference += 1
    else entry.tool += 1
    summary[row.arm] = entry
  }
  return summary
}
