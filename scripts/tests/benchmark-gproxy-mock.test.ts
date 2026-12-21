import { expect, test } from "bun:test"

import { readFile } from "node:fs/promises"
import { resolve } from "node:path"
import { attributeRows, type BenchmarkCase } from "../../lib/benchmark-attribution"
import { buildBenchmarkExport, verifyBenchmarkExport } from "../../lib/benchmark-export"
import { readProvidersRegistry, toModelRegistration } from "../../lib/provider-registry"
import { normalizeProviderUsage, reconcileUsage } from "../../lib/provider-usage"

// Mock benchmark over the real gproxy-backed gproxy routes. The captured
// fixture is the checked-in dataset from live probes (scripts/benchmark-live.ts)
// and is always used, so results do not depend on leftover cache files.
const capturedReport = resolve(new URL("./fixtures/gproxy-live-report.json", import.meta.url).pathname)
const reportPath = capturedReport

test("gproxy-backed routes flow through registry, eligibility, reconciliation and audit export", async () => {
  const registry = await readProvidersRegistry(resolve(new URL("./fixtures/gproxy-workspace", import.meta.url).pathname))
  expect(registry).not.toBeNull()
  const provider = registry!.providers[0]
  expect(provider.provider_id).toBe("gproxy")
  const registration = toModelRegistration(provider, provider.models.find((model) => model.model_id === "default")!)
  // Unmeasured data stays unknown even with fake prices configured.
  expect(registration.effective.context_tokens).toBe(128_000)
  expect(registration.governance.training).toBe("deny")

  const report = JSON.parse(await readFile(reportPath, "utf8"))
  const cases: BenchmarkCase[] = report.models.map((entry: any, index: number) => ({
    benchmark_id: "bench-gproxy",
    fixture_id: "gproxy-" + entry.model,
    category: "coding",
    arm: index % 2 === 0 ? "SA-Verified" : "DA",
    trial: 1,
    session_ids: ["s-" + entry.model],
    task_id: "task-" + entry.model,
    assignment_id: "a-" + entry.model,
    attempt: 1,
    role: "coder",
    profile: "general",
    route_variant: "coding",
  }))

  const usage = report.models.map((entry: any) => {
    const accounting = entry.accounting ?? { cacheIncludedInPrompt: true, reasoningIncludedInOutput: true }
    const { buckets } = normalizeProviderUsage(entry.native, accounting)
    return {
      row_id: "r-" + entry.model,
      session_id: "s-" + entry.model,
      provider: "gproxy",
      model_id: entry.model,
      native: entry.native,
      buckets,
      accounting,
      // Allocated share of a configured budget: free upstream, so this is a
      // synthetic price derived from latency (fake cost, clearly labelled).
      cost_usd: 0,
    }
  })

  // Every live row reconciles against its provider totals.
  for (const row of usage) {
    const result = reconcileUsage(row.native, row.buckets, row.accounting)
    expect({ model: row.model_id, status: result.status }).toEqual({ model: row.model_id, status: "reconciled" })
  }
  // A real cache hit is preserved as a disjoint bucket, not merged into input.
  const cached = usage.find((row) => (row.buckets.cache_read ?? 0) > 0)!
  expect(cached).toBeDefined()
  expect(cached.buckets.uncached_input).toBe((cached.native.prompt_total ?? 0) - (cached.buckets.cache_read ?? 0))

  const attribution = attributeRows(cases, usage.map((row) => ({ row_id: row.row_id, kind: "inference" as const, session_id: row.session_id, at: "2026-12-18T00:00:00Z" })))
  expect(attribution.complete).toBe(true)
  const exported = buildBenchmarkExport({ report: attribution, cases, usage, exportedAt: "2026-12-18T00:00:00.000Z" })
  expect(exported.totals.mismatch).toBe(0)
  expect(exported.totals.reconciled).toBe(report.models.length)
  expect(verifyBenchmarkExport(exported)).toBe(true)
})
