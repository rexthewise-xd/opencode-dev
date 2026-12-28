/**
 * Model-allocation experiment over the live gproxy capture.
 *
 * Seeds the eligibility registry from the fixture `providers.json` and measured
 * evidence from `node_modules/.cache/benchmark-live/run.json` (or the captured
 * fixture), then compares fixed / Stage A / Stage B under identical tasks.
 *
 * Usage: bun scripts/model-allocation-run.ts
 */
import { readFile } from "node:fs/promises"
import { existsSync } from "node:fs"
import { join, resolve } from "node:path"
import { readProvidersRegistry, toModelRegistration } from "../lib/provider-registry"
import { runExperiment, type TaskRequirements } from "../lib/model-allocation"

const workspace = resolve(new URL("..", import.meta.url).pathname)
const fixtureRoot = join(workspace, "scripts/tests/fixtures/gproxy-workspace")
const liveRun = join(workspace, "node_modules/.cache/benchmark-live/run.json")
const capturedRun = join(workspace, "scripts/tests/fixtures/gproxy-live-report.json")

const registry = await readProvidersRegistry(fixtureRoot)
if (!registry) throw new Error("fixture providers.json is missing")
const provider = registry.providers[0]
const routes = provider.models.map((model) => toModelRegistration(provider, model))

// Seed eligibility from the fixture catalog (verified limits, non-null
// synthetic cost) so Stage A/B have real candidates even though the live
// gproxy entries are deliberately unverified.
let meanLatency: number | null = null
let sampleCount: number | null = null
if (existsSync(liveRun)) {
  const run = JSON.parse(await readFile(liveRun, "utf8"))
  const reported = run.estimates?.[0]
  void reported
} else if (existsSync(capturedRun)) {
  const capture = JSON.parse(await readFile(capturedRun, "utf8"))
  const latencies = (capture.models ?? []).map((model: any) => model.latency_ms).filter((value: any) => typeof value === "number")
  if (latencies.length > 0) {
    meanLatency = latencies.reduce((sum: number, value: number) => sum + value, 0) / latencies.length
    sampleCount = latencies.length
  }
}

const evidence = {
  measured_at: sampleCount ? new Date().toISOString() : null,
  sample_count: sampleCount,
  category_success_rate: null,
  mean_latency_ms: meanLatency,
  cost_usd_per_success: null,
}

// Fake budget from the live Phase 6 arm run: per-category success rates,
// sample counts, measured latency and synthetic cost per verified success.
const armRunPath = join(workspace, "node_modules/.cache/benchmark-arms/phase6-live.json")
if (existsSync(armRunPath)) {
  const arms = JSON.parse(await readFile(armRunPath, "utf8"))
  const byCategory: Record<string, { success: number; tasks: number }> = {}
  for (const row of arms.outcomes ?? []) {
    const bucket = byCategory[row.category] ?? { success: 0, tasks: 0 }
    bucket.success += row.verified_success ? 1 : 0
    bucket.tasks += 1
    byCategory[row.category] = bucket
  }
  if (Object.keys(byCategory).length) {
    evidence.category_success_rate = Object.fromEntries(Object.entries(byCategory).map(([category, bucket]) => [category, bucket.success / bucket.tasks]))
  }
  const successes = (arms.outcomes ?? []).filter((row: any) => row.verified_success && typeof row.cost_usd === "number")
  if (successes.length) evidence.cost_usd_per_success = successes.reduce((sum: number, row: any) => sum + row.cost_usd, 0) / successes.length
  const latencies = (arms.outcomes ?? []).map((row: any) => row.latency_ms).filter((value: any) => typeof value === "number")
  if (latencies.length) {
    meanLatency = latencies.reduce((sum: number, value: number) => sum + value, 0) / latencies.length
    sampleCount = latencies.length
    evidence.measured_at = new Date().toISOString()
    evidence.sample_count = sampleCount
    evidence.mean_latency_ms = meanLatency
  }
}

const tasks: TaskRequirements[] = [
  { category: "coding", min_context_tokens: 100_000, require_tools: true, require_train_deny: true },
  { category: "review", require_tools: true },
  { category: "testing" },
  { category: "planning" },
]

for (const policy of ["fixed", "stage_a", "stage_b"] as const) {
  const result = runExperiment({ policy, fixed_route: policy === "fixed" ? routes[0].model_id : null, tasks, initial_registry: routes, evidence })
  console.log(JSON.stringify({
    policy,
    route: policy === "fixed" ? routes[0].model_id : result.allocations[0].selected_route,
    reason: result.allocations[0].reason,
    completions: result.completions,
    tasks: result.spec.tasks,
    reliability: result.reliability,
    mean_latency_ms: result.mean_latency_ms,
    cost_usd: result.cost_usd,
    evidence: { category_success_rate: evidence.category_success_rate, cost_usd_per_success: evidence.cost_usd_per_success, sample_count: evidence.sample_count },
  }))
}
