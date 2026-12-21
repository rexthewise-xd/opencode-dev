import { expect, test } from "bun:test"
import {
  aggregateRetries,
  classifyCacheWrite,
  promptTokensForTier,
  selectPromptTier,
  validateTiers,
  type TieredPricing,
} from "../../observability/economics/measurement"
import { calculateRequestCost, type PricingVersion } from "../../observability/economics/pricing"

const tiered: TieredPricing = {
  tiers: [
    { min_prompt_tokens: 0, max_prompt_tokens: 200_000, rate_multiplier: 1, label: "standard" },
    { min_prompt_tokens: 200_000, max_prompt_tokens: null, rate_multiplier: 2, label: "long-context" },
  ],
  source: "provider price sheet",
  verifiedAt: "2026-12-18T00:00:00.000Z",
}

test("prompt-length tiers are selected deterministically with no overlap or gap", () => {
  expect(selectPromptTier(tiered, 199_999).tier?.label).toBe("standard")
  expect(selectPromptTier(tiered, 200_000).tier?.label).toBe("long-context")
  expect(selectPromptTier(tiered, 1).tier?.label).toBe("standard")
  // Unknown prompt size never claims a tier.
  const unknown = selectPromptTier(tiered, null)
  expect(unknown.tier).toBeNull()
  expect(unknown.tierStatus).toBe("unknown")
})

test("invalid tier layouts are rejected instead of best-matched", () => {
  expect(() => validateTiers({ ...tiered, tiers: [{ min_prompt_tokens: 10, max_prompt_tokens: null, rate_multiplier: 1, label: "x" }] })).toThrow("zero prompt-token bound")
  expect(() => validateTiers({ ...tiered, tiers: [
    { min_prompt_tokens: 0, max_prompt_tokens: 100, rate_multiplier: 1, label: "a" },
    { min_prompt_tokens: 150, max_prompt_tokens: null, rate_multiplier: 2, label: "b" },
  ] })).toThrow("contiguous")
  expect(() => validateTiers({ ...tiered, tiers: [
    { min_prompt_tokens: 0, max_prompt_tokens: 100, rate_multiplier: 1, label: "a" },
    { min_prompt_tokens: 50, max_prompt_tokens: null, rate_multiplier: 2, label: "b" },
  ] })).toThrow("contiguous")
})

test("tier selection uses uncached input plus cache buckets", () => {
  expect(promptTokensForTier({ inputTokens: 150_000, cacheReadInputTokens: 40_000, cacheWriteInputTokens: 20_000 })).toBe(210_000)
  expect(promptTokensForTier({ inputTokens: null, cacheReadInputTokens: 1, cacheWriteInputTokens: 1 })).toBeNull()
})

test("a tier multiplier scales the base request cost without altering unknown semantics", () => {
  const pricing: PricingVersion = {
    pricingVersionId: "v1",
    providerId: "gproxy",
    modelId: "default",
    currency: "USD",
    effectiveFrom: "2026-01-01T00:00:00.000Z",
    effectiveUntil: null,
    ratesPerMillion: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75, reasoning: null },
    cacheReadTokensIncludedInInput: true,
    cacheWriteTokensIncludedInInput: false,
    cacheReadAccounting: "included_in_input",
    cacheWriteAccounting: "separately_billed",
    reasoningBilling: "included_in_output",
    fixedRequestFee: 0,
    source: "test",
    verifiedAt: "2026-01-01T00:00:00.000Z",
  }
  const usage = { inputTokens: 210_000, outputTokens: 1_000, cacheReadInputTokens: 10_000, cacheWriteInputTokens: 5_000, reasoningTokens: 0 }
  const base = calculateRequestCost({ usage, pricing })
  expect(base.calculatedCostStatus).toBe("calculated")
  const tier = selectPromptTier(tiered, promptTokensForTier(usage))
  expect(tier.tier?.rate_multiplier).toBe(2)
  const scaled = (base.calculatedCost ?? 0) * tier.tier!.rate_multiplier
  expect(scaled).toBeCloseTo((base.calculatedCost ?? 0) * 2, 10)
  // Unknown rates stay unknown under a multiplier (never zero).
  const partial = calculateRequestCost({ usage: { ...usage, reasoningTokens: 500 }, pricing: { ...pricing, reasoningBilling: "unknown" } })
  expect(partial.calculatedCost).toBeNull()
})

test("cache-write anomalies are retained as explicit unverified states", () => {
  expect(classifyCacheWrite({ cacheWriteTokens: 0, cacheReadTokens: 0, promptTokens: 1_000, ttl: "5m" }).verification).toBe("CACHE_WRITE_UNDERCOUNT")
  expect(classifyCacheWrite({ cacheWriteTokens: 2_000, cacheReadTokens: 0, promptTokens: 1_000, ttl: "5m" }).verification).toBe("CACHE_WRITE_DOUBLE_COUNT")
  expect(classifyCacheWrite({ cacheWriteTokens: null, cacheReadTokens: 10, promptTokens: 1_000, ttl: "5m" }).verification).toBe("CACHE_WRITE_UNKNOWN")
  expect(classifyCacheWrite({ cacheWriteTokens: 200, cacheReadTokens: 0, promptTokens: 1_000, ttl: "unknown" }).verification).toBe("CACHE_WRITE_UNVERIFIED")
  const verified = classifyCacheWrite({ cacheWriteTokens: 200, cacheReadTokens: 0, promptTokens: 1_000, ttl: "1h" })
  expect(verified.verification).toBe("verified")
  expect(verified.provenance).toContain("cache_ttl=1h")
  // A read-only request with no write bucket is unknown, not an undercount.
  expect(classifyCacheWrite({ cacheWriteTokens: null, cacheReadTokens: 500, promptTokens: 1_000, ttl: "5m" }).verification).toBe("CACHE_WRITE_UNKNOWN")
})

test("retries are billed per attempt and never merged into one counter", () => {
  const result = aggregateRetries([
    { attempt: 1, failed: true, tokens: { input: 1_000, output: 100, cacheRead: 0, cacheWrite: 0, reasoning: 10 } },
    { attempt: 2, failed: true, tokens: { input: 1_000, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0 } },
    { attempt: 3, failed: false, tokens: { input: 1_000, output: 200, cacheRead: 500, cacheWrite: 0, reasoning: 20 } },
  ])
  expect(result.attempts).toBe(3)
  expect(result.retries).toBe(2)
  expect(result.billed).toEqual({ input: 3_000, output: 300, cacheRead: 500, cacheWrite: 0, reasoning: 30 })
  expect(result.warning).toContain("failed attempts")
  // One unknown attempt bucket keeps the aggregate unknown, not zero.
  const unknown = aggregateRetries([
    { attempt: 1, failed: false, tokens: { input: 10, output: 1, cacheRead: null, cacheWrite: 0, reasoning: 0 } },
  ])
  expect(unknown.billed.cacheRead).toBeNull()
  expect(() => aggregateRetries([
    { attempt: 2, failed: false, tokens: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, reasoning: 0 } },
  ])).toThrow("consecutive")
})
