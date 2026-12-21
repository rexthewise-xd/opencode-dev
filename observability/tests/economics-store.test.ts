import { expect, test } from "bun:test"
import { chmodSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { UsageDatabase } from "../store/database"
import type { PricingVersion } from "../economics/pricing"

const at = "2026-12-11T10:00:00.000Z"

function price(overrides: Partial<PricingVersion> = {}): PricingVersion {
  return {
    pricingVersionId: "synthetic-price-v1",
    providerId: "provider-a",
    modelId: "model-a",
    currency: "USD",
    effectiveFrom: "2026-01-01T00:00:00.000Z",
    effectiveUntil: null,
    ratesPerMillion: { input: 1, output: 3, cacheRead: 0.1, cacheWrite: 1.5, reasoning: null },
    cacheReadTokensIncludedInInput: true,
    cacheWriteTokensIncludedInInput: true,
    reasoningBilling: "included_in_output",
    fixedRequestFee: 0,
    source: "synthetic fixture",
    verifiedAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  }
}

function setup<T>(run: (db: UsageDatabase) => T): T {
  const root = mkdtempSync(join(tmpdir(), "economics-store-test-"))
  chmodSync(root, 0o700)
  const db = new UsageDatabase(join(root, "usage.sqlite3"))
  try { return run(db) } finally {
    db.close()
    rmSync(root, { recursive: true, force: true })
  }
}

test("pricing versions are historical and cost calculations append instead of rewriting", () => {
  setup((db) => {
    db.addPricingVersion(price())
    expect(db.addPricingVersion(price())).toBe("synthetic-price-v1")
    expect(db.listPricingVersions()).toHaveLength(1)
    expect(() => db.addPricingVersion(price({
      pricingVersionId: "overlapping-price",
      effectiveFrom: "2026-06-01T00:00:00.000Z",
    }))).toThrow("may not overlap")

    db.ingestEvent({
      type: "inference_request",
      request_id: "request-for-price",
      service_instance_id: "service-instance",
      session_id: "session-for-price",
      message_id: "message-for-price",
      agent_name_snapshot: null,
      raw_provider_id: "provider-a",
      raw_model_id: "model-a",
      started_at: "2026-12-11T09:59:00.000Z",
      completed_at: at,
      duration_ms: 60_000,
      status: "completed",
      input_tokens_reported: 100,
      output_tokens_reported: 20,
      cache_read_input_tokens: 25,
      cache_write_input_tokens: 5,
      reasoning_tokens_reported: 2,
      runtime_reported_cost: 0.0002,
      runtime_reported_currency: null,
      error_type: null,
      usage_source: "opencode_assistant_message",
      usage_completeness: "complete",
      raw_usage_schema_version: "opencode-assistant-v2",
      observed_at: at,
    })
    expect(db.calculateRequestCosts({ calculatedAt: at })).toBe(1)
    expect(db.calculateRequestCosts({ calculatedAt: "2026-12-11T11:00:00.000Z" })).toBe(1)
    const calculations = db.getCostCalculations("request-for-price")
    expect(calculations).toHaveLength(2)
    expect(calculations[0]).toMatchObject({
      pricing_version_id: "synthetic-price-v1",
      currency: "USD",
      status: "calculated",
    })
    expect(calculations[0]?.calculated_cost).toBeCloseTo(0.00014, 12)
    expect(JSON.parse(String(calculations[0]?.line_items_json)).lineItems[0]).toMatchObject({
      category: "uncached_input",
      quantity: 70,
    })
    expect(db.getInferenceRequest("request-for-price")?.runtime_reported_cost).toBe(0.0002)
  })
})

test("quota limits are explicit scoped metadata and observations are idempotent", () => {
  setup((db) => {
    const limitId = db.addQuotaLimit({
      scopeType: "shared_pool",
      scopeKey: "team-shared-pool",
      providerId: "provider-a",
      modelId: null,
      category: "tokens",
      limitAmount: 100_000,
      unit: "tokens/day",
      periodSeconds: 86_400,
      resetTimezone: "Asia/Kolkata",
      source: "manual admin quota sheet",
      confidence: "manual",
      verifiedAt: at,
    })
    const observation = {
      observationId: "quota-observation-01",
      scopeKey: "team-shared-pool",
      category: "tokens" as const,
      usedAmount: 20_000,
      remainingAmount: 80_000,
      resetAt: "2026-12-12T00:00:00.000Z",
      source: "manual observation",
      confidence: "manual" as const,
      observedAt: at,
    }
    db.recordQuotaObservation(observation)
    db.recordQuotaObservation(observation)
    expect(db.listQuotaStatus()).toEqual([expect.objectContaining({
      quota_limit_id: limitId,
      scope_type: "shared_pool",
      limit_amount: 100_000,
      observed_used_amount: 20_000,
      observed_remaining_amount: 80_000,
      observation_confidence: "manual",
    })])
    expect(() => db.addQuotaLimit({
      scopeType: "api_key_alias",
      scopeKey: "PRIVATE API KEY VALUE",
      providerId: "provider-a",
      modelId: null,
      category: "requests",
      limitAmount: 1,
      unit: "requests/minute",
      periodSeconds: 60,
      resetTimezone: null,
      source: "manual",
      confidence: "manual",
      verifiedAt: at,
    })).toThrow("non-secret alias")
  })
})
