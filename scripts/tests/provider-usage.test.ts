import { expect, test } from "bun:test"
import { join, resolve } from "node:path"
import {
  loadGoldenFixtures,
  normalizeProviderUsage,
  reconcileUsage,
  runGoldenFixture,
  validateGoldenFixture,
} from "../../lib/provider-usage"

const fixturesPath = resolve(new URL("../../observability/tests/fixtures/provider-usage-golden.json", import.meta.url).pathname)

test("golden fixtures are valid and pass exactly", async () => {
  const fixtures = await loadGoldenFixtures(fixturesPath)
  expect(fixtures.length).toBe(4)
  for (const fixture of fixtures) {
    const result = runGoldenFixture(fixture)
    expect({ name: fixture.name, issues: result.issues }).toEqual({ name: fixture.name, issues: [] })
  }
})

test("provider prompt totals reconcile against disjoint hooks", () => {
  // Cache included in prompt: subtract cache buckets, visible = output - reasoning.
  const included = normalizeProviderUsage(
    { prompt_total: 10_000, output_total: 1_200, cache_read: 4_000, cache_write: 1_000, visible_output: null, reasoning: 200 },
    { cacheIncludedInPrompt: true, reasoningIncludedInOutput: true },
  )
  expect(included.buckets).toEqual({ uncached_input: 5_000, cache_read: 4_000, cache_write: 1_000, visible_output: 1_000, reasoning: 200 })
  const ok = reconcileUsage(
    { prompt_total: 10_000, output_total: 1_200, cache_read: 4_000, cache_write: 1_000, visible_output: null, reasoning: 200 },
    included.buckets,
    { cacheIncludedInPrompt: true, reasoningIncludedInOutput: true },
  )
  expect(ok.status).toBe("reconciled")
  expect(ok.prompt_delta).toBe(0)
  expect(ok.output_delta).toBe(0)
})

test("a mismatch is reported, never clamped into agreement", () => {
  const buckets = { uncached_input: 5_000, cache_read: 4_000, cache_write: 1_000, visible_output: 1_000, reasoning: 200 }
  const mismatch = reconcileUsage(
    { prompt_total: 9_000, output_total: 1_200, cache_read: 4_000, cache_write: 1_000, visible_output: null, reasoning: 200 },
    buckets,
    { cacheIncludedInPrompt: true, reasoningIncludedInOutput: true },
  )
  expect(mismatch.status).toBe("mismatch")
  expect(mismatch.prompt_delta).toBe(1_000)
})

test("unknown buckets keep the whole reconciliation unknown, not zero", () => {
  const result = normalizeProviderUsage(
    { prompt_total: 2_500, output_total: null, cache_read: null, cache_write: null, visible_output: null, reasoning: null },
    { cacheIncludedInPrompt: true, reasoningIncludedInOutput: true },
  )
  expect(result.buckets.uncached_input).toBe(2_500)
  expect(result.buckets.visible_output).toBeNull()
  const reconciled = reconcileUsage(
    { prompt_total: 2_500, output_total: null, cache_read: null, cache_write: null, visible_output: null, reasoning: null },
    result.buckets,
    { cacheIncludedInPrompt: true, reasoningIncludedInOutput: true },
  )
  expect(reconciled.status).toBe("unknown")
})

test("golden fixture validation rejects malformed native usage", () => {
  expect(() => validateGoldenFixture({ name: "x", native: { prompt_total: -1 } })).toThrow("non-negative")
  expect(() => validateGoldenFixture({ name: "", native: {} })).toThrow("needs a name")
})
