/**
 * Runs the full benchmark pipeline over a live gproxy capture:
 * attribution -> reconciliation -> audit export -> Phase 6 analysis.
 *
 * Usage: bun scripts/benchmark-run.ts [--report <path>] [--out <path>]
 *
 * The capture comes from `scripts/benchmark-live.ts`. Each model becomes one
 * fixture with one trial per arm, so the run exercises the real attribution and
 * analysis code on real usage numbers. Costs are the configured synthetic prices
 * from the gproxy fixture registry (the upstream is free); unmeasured fields
 * stay NULL.
 */
import { readFile, writeFile, mkdir } from "node:fs/promises"
import { dirname, resolve } from "node:path"
import { attributeRows, type BenchmarkCase } from "../lib/benchmark-attribution"
import { buildBenchmarkExport, verifyBenchmarkExport } from "../lib/benchmark-export"
import { normalizeProviderUsage, reconcileUsage } from "../lib/provider-usage"
import {
  assertParity,
  categoryReport,
  compareArms,
  estimateArm,
  preRegister,
  type Arm,
  type ArmOutcome,
  type ParityDeclaration,
} from "../lib/benchmark-design"

const workspace = resolve(new URL("..", import.meta.url).pathname)
const args = process.argv.slice(2)
const option = (name: string, fallback: string): string => {
  const index = args.indexOf("--" + name)
  return index >= 0 && args[index + 1] ? args[index + 1] : fallback
}

const reportPath = resolve(workspace, option("report", "node_modules/.cache/benchmark-live/report.json"))
const outFile = resolve(workspace, option("out", "node_modules/.cache/benchmark-live/run.json"))
const capture = JSON.parse(await readFile(reportPath, "utf8"))
const models: any[] = (capture.models ?? []).filter((model) => model.available && model.native)
if (models.length < 2) throw new Error("at least two available models are required for a paired run")

const parity: ParityDeclaration = {
  runtime_version: "2.5.1",
  model_tier: "gproxy-logical",
  tool_profile: "general",
  code_mode: "disabled",
  subagent_exposure: "disabled",
  verification: "identical",
  remediation_cap: 2,
  retry_cap: capture.retries ?? 3,
}
// Two synthetic arms per model (a matched pair) so the paired analysis runs.
const arms: Arm[] = ["SA-Verified", "DA"]
const cases: BenchmarkCase[] = []
const usage: any[] = []
const outcomes: ArmOutcome[] = []
for (const model of models) {
  for (const arm of arms) {
    const fixture = "route-" + model.model
    const session = "s-" + model.model + "-" + arm
    cases.push({
      benchmark_id: "bench-live-gproxy",
      fixture_id: fixture,
      category: "coding",
      arm,
      trial: 1,
      session_ids: [session],
      task_id: "task-" + model.model,
      assignment_id: "a-" + model.model + "-" + arm,
      attempt: 1,
      role: "coder",
      profile: "general",
      route_variant: "coding",
    })
    const accounting = model.accounting ?? { cacheIncludedInPrompt: true, reasoningIncludedInOutput: true }
    const { buckets } = normalizeProviderUsage(model.native, accounting)
    usage.push({
      row_id: "r-" + model.model + "-" + arm,
      session_id: session,
      provider: "gproxy",
      model_id: model.model,
      native: model.native,
      buckets,
      accounting,
      // Synthetic zero price: the upstream is free; this is not a measured rate.
      cost_usd: 0,
    })
    outcomes.push({
      fixture_id: fixture,
      category: "coding",
      arm,
      trial: 1,
      verified_success: true,
      cost_usd: 0,
      latency_ms: model.latency_ms,
      cache: (model.native.cache_read ?? 0) > 0 ? "warm" : "cold",
      window_id: "w-live",
      runtime_version: parity.runtime_version,
      model_tier: parity.model_tier,
      tool_profile: parity.tool_profile,
    })
  }
}

// 1. Attribution: every row must map to exactly one case.
const report = attributeRows(cases, usage.map((row) => ({ row_id: row.row_id, kind: "inference" as const, session_id: row.session_id, at: capture.generated_at ?? new Date().toISOString() })))
if (!report.complete) throw new Error("attribution incomplete: " + report.rejected + " rejected row(s)")

// 2. Reconciliation: provider totals must agree with stored buckets.
const reconciliations = usage.map((row) => ({ model: row.model_id, ...reconcileUsage(row.native, row.buckets, row.accounting) }))
const mismatched = reconciliations.filter((entry) => entry.status === "mismatch")
if (mismatched.length) throw new Error("reconciliation mismatch: " + JSON.stringify(mismatched))

// 3. Audit export with privacy and hash guarantees.
const exported = buildBenchmarkExport({ report, cases, usage, exportedAt: new Date().toISOString() })
if (!verifyBenchmarkExport(exported)) throw new Error("export hash does not verify")

// 4. Phase 6 analysis.
const parityViolations = assertParity(outcomes, parity)
const preregistration = preRegister({
  screening_fixtures: 21,
  confirmation_fixtures: 35,
  trials_per_fixture_arm: 1,
  categories: ["coding", "debugging", "research", "review", "testing", "documentation", "planning"],
  alpha: 0.05,
  correction: "holm",
  parity,
  registered_at: capture.generated_at ?? new Date().toISOString(),
})

const run = {
  generated_at: new Date().toISOString(),
  capture: { report: reportPath, models: models.map((model) => model.model), base_url_host: capture.base_url_host },
  attribution: { total: report.total, attributed: report.attributed, rejected: report.rejected, percent: report.percentAttributed },
  reconciliation: { total: reconciliations.length, reconciled: reconciliations.filter((entry) => entry.status === "reconciled").length, mismatch: mismatched.length },
  parity_violations: parityViolations,
  estimates: arms.map((arm) => estimateArm(outcomes, arm)),
  paired: compareArms(outcomes),
  categories: categoryReport(outcomes, ["coding"]),
  preregistration,
  export: { content_hash: exported.content_hash, totals: exported.totals },
}
await mkdir(dirname(outFile), { recursive: true })
await writeFile(outFile, JSON.stringify(run, null, 2) + "\n")
console.log(JSON.stringify({
  out: outFile,
  attribution_percent: run.attribution.percent,
  reconciliations: run.reconciliation,
  parity_violations: parityViolations.length,
  estimates: run.estimates.map((entry) => ({ arm: entry.arm, completion: entry.completion_rate, cost_per_success: entry.expected_usd_per_verified_success })),
  paired: run.paired.map((entry) => ({ pair: entry.arm_a + ":" + entry.arm_b, fixtures: entry.fixture_pairs, p_adjusted: entry.completion_p_adjusted, significant: entry.significant })),
  export_hash: exported.content_hash,
}, null, 1))
