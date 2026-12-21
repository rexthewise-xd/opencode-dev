import { expect, test } from "bun:test"
import {
  calculateQuotaPosition,
  calculateRequestCost,
  selectEffectivePricing,
  sumScopedQuotaUsage,
  type PricingVersion,
} from "../economics/pricing"

function price(overrides: Partial<PricingVersion> = {}): PricingVersion {
  return {
    pricingVersionId: "price-v1",
    providerId: "runtime-discovered-provider",
    modelId: "runtime-discovered-model",
    currency: "USD",
    effectiveFrom: "2026-01-01T00:00:00.000Z",
    effectiveUntil: null,
    ratesPerMillion: { input: 2, output: 10, cacheRead: 0.2, cacheWrite: 3, reasoning: 4 },
    cacheReadTokensIncludedInInput: true,
    cacheWriteTokensIncludedInInput: true,
    reasoningBilling: "included_in_output",
    fixedRequestFee: 0.001,
    source: "user-entered price sheet",
    verifiedAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  }
}

test("calculates input, cache read/write, output, and fixed fee without double counting", () => {
  const result = calculateRequestCost({
    pricing: price(),
    usage: { inputTokens: 100, outputTokens: 10, cacheReadInputTokens: 20, cacheWriteInputTokens: 5, reasoningTokens: 2 },
    actualRuntimeReportedCost: 0.002,
    actualRuntimeCurrency: "USD",
  })

  expect(result.calculatedCostStatus).toBe("calculated")
  expect(result.calculatedCost).toBeCloseTo(0.001269, 12)
  expect(result.lineItems.map((item) => [item.category, item.quantity, item.status])).toEqual([
    ["uncached_input", 75, "calculated"],
    ["cache_read_input", 20, "calculated"],
    ["cache_write_input", 5, "calculated"],
    ["output", 10, "calculated"],
    ["reasoning", 2, "not_applicable"],
    ["fixed_request", 1, "calculated"],
  ])
  expect(result.actualRuntimeReportedCost).toEqual({ amount: 0.002, currency: "USD" })
})

test("honors providers where cached input is additional to reported input", () => {
  const result = calculateRequestCost({
    pricing: price({ cacheReadTokensIncludedInInput: false, cacheWriteTokensIncludedInInput: false }),
    usage: { inputTokens: 100, outputTokens: 0, cacheReadInputTokens: 20, cacheWriteInputTokens: 5, reasoningTokens: 0 },
  })
  expect(result.lineItems[0]).toMatchObject({ category: "uncached_input", quantity: 100 })
  expect(result.calculatedCost).toBeCloseTo(0.001219, 12)
})

test("unknown cache billing semantics never assume overlap or claim a complete total", () => {
  const result = calculateRequestCost({
    pricing: price({ cacheReadAccounting: "unknown", cacheWriteAccounting: "unknown" }),
    usage: { inputTokens: 100, outputTokens: 10, cacheReadInputTokens: 20, cacheWriteInputTokens: 5, reasoningTokens: 0 },
  })
  expect(result.calculatedCost).toBeNull()
  expect(result.calculatedCostStatus).toBe("partial")
  expect(result.lineItems[0]).toMatchObject({ category: "uncached_input", quantity: null, status: "unknown" })
  expect(result.warnings).toContain("cache inclusion semantics are unknown for this price route")
})

test("separately priced reasoning has its own line and missing reasoning rate is unknown", () => {
  const usage = { inputTokens: 0, outputTokens: 0, cacheReadInputTokens: 0, cacheWriteInputTokens: 0, reasoningTokens: 8 }
  const separate = calculateRequestCost({ pricing: price({ reasoningBilling: "separately_priced" }), usage })
  expect(separate.lineItems.find((item) => item.category === "reasoning")).toMatchObject({ amount: 0.000032, status: "calculated" })

  const unknown = calculateRequestCost({
    pricing: price({ reasoningBilling: "unknown", ratesPerMillion: { input: 2, output: 10, cacheRead: 0.2, cacheWrite: 3, reasoning: null } }),
    usage,
  })
  expect(unknown.calculatedCost).toBeNull()
  expect(unknown.calculatedCostStatus).toBe("partial")
  expect(unknown.lineItems.find((item) => item.category === "reasoning")).toMatchObject({ amount: null, status: "unknown" })
})

test("does not turn unknown rates or missing token categories into zero cost", () => {
  const unknownRate = calculateRequestCost({
    pricing: price({ ratesPerMillion: { input: null, output: 10, cacheRead: null, cacheWrite: null, reasoning: 4 }, fixedRequestFee: null }),
    usage: { inputTokens: 100, outputTokens: 5, cacheReadInputTokens: 0, cacheWriteInputTokens: 0, reasoningTokens: 0 },
  })
  expect(unknownRate.calculatedCost).toBeNull()
  expect(unknownRate.lineItems.find((item) => item.category === "uncached_input")).toMatchObject({ amount: null, status: "unknown" })
  expect(unknownRate.lineItems.find((item) => item.category === "fixed_request")).toMatchObject({ amount: null, status: "unknown" })

  const noPrice = calculateRequestCost({
    pricing: null,
    usage: { inputTokens: null, outputTokens: null, cacheReadInputTokens: null, cacheWriteInputTokens: null, reasoningTokens: null },
    actualRuntimeReportedCost: 0.02,
  })
  expect(noPrice.calculatedCost).toBeNull()
  expect(noPrice.actualRuntimeReportedCost).toEqual({ amount: 0.02, currency: null })
})

test("missing included cache counters and inconsistent counters keep input cost unknown", () => {
  const baseUsage = { inputTokens: 5, outputTokens: 0, cacheReadInputTokens: null, cacheWriteInputTokens: 0, reasoningTokens: 0 }
  const missing = calculateRequestCost({ pricing: price(), usage: baseUsage })
  expect(missing.lineItems[0]).toMatchObject({ quantity: null, status: "unknown" })

  const inconsistent = calculateRequestCost({
    pricing: price(),
    usage: { ...baseUsage, cacheReadInputTokens: 8 },
  })
  expect(inconsistent.lineItems[0]).toMatchObject({ quantity: null, status: "unknown" })
  expect(inconsistent.warnings).toContain("reported cache token counts exceed reported input tokens")
})

test("selects only an exact provider/model price effective at the request time", () => {
  const earlier = price({ pricingVersionId: "v1", effectiveFrom: "2026-01-01T00:00:00.000Z", effectiveUntil: "2026-06-01T00:00:00.000Z" })
  const later = price({ pricingVersionId: "v2", effectiveFrom: "2026-06-01T00:00:00.000Z", ratesPerMillion: { input: 5, output: 20, cacheRead: 1, cacheWrite: 6, reasoning: 8 } })
  const versions = [earlier, later]
  expect(selectEffectivePricing(versions, later.providerId, later.modelId, "2026-03-01T00:00:00.000Z")?.pricingVersionId).toBe("v1")
  expect(selectEffectivePricing(versions, later.providerId, later.modelId, "2026-06-01T00:00:00.000Z")?.pricingVersionId).toBe("v2")
  expect(selectEffectivePricing(versions, "another-provider", later.modelId, "2026-06-01T00:00:00.000Z")).toBeNull()
})

test("rejects overlapping price versions and invalid rates", () => {
  expect(() => selectEffectivePricing([
    price(),
    price({ pricingVersionId: "overlap", effectiveFrom: "2026-06-01T00:00:00.000Z" }),
  ], "runtime-discovered-provider", "runtime-discovered-model", "2026-07-01T00:00:00.000Z")).toThrow("overlapping pricing versions")
  expect(() => calculateRequestCost({
    pricing: price({ ratesPerMillion: { input: -1, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0 } }),
    usage: { inputTokens: 1, outputTokens: 0, cacheReadInputTokens: 0, cacheWriteInputTokens: 0, reasoningTokens: 0 },
  })).toThrow("rate must be NULL or non-negative")
})

test("shared quota totals deduplicate events and forecast exhaustion at the declared scope", () => {
  const totals = sumScopedQuotaUsage([
    { scopeKey: "provider-account:shared", eventId: "request-1", amount: 4 },
    { scopeKey: "provider-account:shared", eventId: "request-1", amount: 4 },
    { scopeKey: "provider-account:shared", eventId: "request-2", amount: 6 },
    { scopeKey: "model:separate", eventId: "request-1", amount: 4 },
  ])
  expect(totals.get("provider-account:shared")).toBe(10)
  expect(totals.get("model:separate")).toBe(4)

  expect(calculateQuotaPosition({
    scopeKey: "provider-account:shared",
    explicitLimit: 100,
    observedUsage: totals.get("provider-account:shared") ?? null,
    observedAt: "2026-12-11T00:00:00.000Z",
    projectedUsagePerDay: 30,
  })).toMatchObject({ remaining: 90, exceededBy: 0, projectionStatus: "projected", projectedExhaustionAt: "2026-12-14T00:00:00.000Z" })
})

test("unknown quota limits or observations are reported as unknown; exhausted quota is not negative", () => {
  expect(calculateQuotaPosition({ scopeKey: "shared", explicitLimit: null, observedUsage: 1, observedAt: "2026-12-11T00:00:00.000Z" })).toMatchObject({ remaining: null, projectionStatus: "unknown" })
  expect(calculateQuotaPosition({ scopeKey: "shared", explicitLimit: 10, observedUsage: 12, observedAt: "2026-12-11T00:00:00.000Z", projectedUsagePerDay: 2 })).toMatchObject({ remaining: 0, exceededBy: 2, projectionStatus: "no_exhaustion_at_observed_rate" })
})
