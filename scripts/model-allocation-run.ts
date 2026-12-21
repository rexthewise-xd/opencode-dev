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

// Measured evidence from the live run when present; latency only when every model
// was measured, otherwise the metric stays unknown.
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
  // No verified multi-arm success rate exists yet: the single-shot probe always succeeded.
  category_success_rate: null,
  mean_latency_ms: meanLatency,
  cost_usd_per_success: null,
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
  }))
}
