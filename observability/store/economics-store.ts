import { randomUUID } from "node:crypto"
import { isDeepStrictEqual } from "node:util"
import type { Database } from "bun:sqlite"
import {
  calculateRequestCost,
  selectEffectivePricing,
  validatePricingVersion,
  type PricingVersion,
  type RequestCostCalculation,
  type CacheTokenAccounting,
} from "../economics/pricing"
import { optionalAmount, optionalLabel, optionalTimestamp, requiredIdentifier, utcTimestamp } from "./primitives"
import { secureDatabaseFiles } from "./database-files"

const MAX_LABEL_LENGTH = 512

export interface QuotaLimitInput {
  scopeType: string
  scopeKey: string
  providerId: string | null
  modelId: string | null
  category: "requests" | "tokens" | "credits"
  limitAmount: number
  unit: string
  periodSeconds: number | null
  resetTimezone: string | null
  source: string
  confidence: "verified" | "manual" | "inferred" | "unknown"
  verifiedAt: string
}

function safeCatalogueSource(value: string): string {
  const clean = value.replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, MAX_LABEL_LENGTH)
  if (!clean) throw new TypeError("pricing source is required")
  if (/^https?:\/\//i.test(clean)) {
    const parsed = new URL(clean)
    if (parsed.username || parsed.password) throw new TypeError("pricing source URL must not contain credentials")
    parsed.search = ""
    parsed.hash = ""
    return parsed.toString().slice(0, MAX_LABEL_LENGTH)
  }
  if (!/^[A-Za-z0-9_.:/ -]{1,512}$/.test(clean)) throw new TypeError("pricing source must be a short metadata label")
  return clean
}

function sourceForQuota(value: unknown): string {
  if (typeof value !== "string") throw new TypeError("quota source is required")
  return safeCatalogueSource(value)
}

export class EconomicsStore {
  constructor(private readonly db: Database, private readonly databasePath: string) {}

  addPricingVersion(input: PricingVersion): string {
    const cacheReadAccounting: CacheTokenAccounting = input.cacheReadAccounting
      ?? (input.cacheReadTokensIncludedInInput ? "included_in_input" : "separately_billed")
    const cacheWriteAccounting: CacheTokenAccounting = input.cacheWriteAccounting
      ?? (input.cacheWriteTokensIncludedInInput ? "included_in_input" : "separately_billed")
    const price: PricingVersion = {
      ...input,
      pricingVersionId: requiredIdentifier(input.pricingVersionId, "pricing_version_id"),
      providerId: requiredIdentifier(input.providerId, "provider_id"),
      modelId: requiredIdentifier(input.modelId, "model_id"),
      effectiveFrom: utcTimestamp(input.effectiveFrom, "effective_from"),
      effectiveUntil: optionalTimestamp(input.effectiveUntil, "effective_until"),
      verifiedAt: utcTimestamp(input.verifiedAt, "verified_at"),
      source: safeCatalogueSource(input.source),
      cacheReadAccounting,
      cacheWriteAccounting,
      cacheReadTokensIncludedInInput: cacheReadAccounting === "included_in_input",
      cacheWriteTokensIncludedInInput: cacheWriteAccounting === "included_in_input",
    }
    validatePricingVersion(price)
    const existing = this.db.prepare("SELECT * FROM pricing_versions WHERE pricing_version_id = ?").get(price.pricingVersionId)
    if (existing) {
      const saved = this.pricingFromRow(existing as Record<string, unknown>)
      if (isDeepStrictEqual(saved, price)) return price.pricingVersionId
      throw new Error("pricing version ID already exists with different values")
    }
    const overlap = this.db.prepare(`
      SELECT pricing_version_id FROM pricing_versions
      WHERE provider_id = ? AND model_id = ?
        AND (effective_until IS NULL OR ? < effective_until)
        AND (? IS NULL OR ? > effective_from)
      LIMIT 1
    `).get(price.providerId, price.modelId, price.effectiveFrom, price.effectiveUntil, price.effectiveUntil)
    if (overlap) throw new Error("pricing versions for the same route/model may not overlap")
    this.db.prepare(`
      INSERT INTO pricing_versions (
        pricing_version_id, provider_id, model_id, currency, effective_from, effective_until,
        input_rate_per_million, output_rate_per_million, cache_read_rate_per_million,
        cache_write_rate_per_million, reasoning_rate_per_million,
        cache_read_included_in_input, cache_write_included_in_input, reasoning_billing,
        fixed_request_fee, source, verified_at, cache_read_accounting, cache_write_accounting
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(price.pricingVersionId, price.providerId, price.modelId, price.currency, price.effectiveFrom,
      price.effectiveUntil, price.ratesPerMillion.input, price.ratesPerMillion.output,
      price.ratesPerMillion.cacheRead, price.ratesPerMillion.cacheWrite, price.ratesPerMillion.reasoning,
      price.cacheReadTokensIncludedInInput ? 1 : 0, price.cacheWriteTokensIncludedInInput ? 1 : 0,
      price.reasoningBilling, price.fixedRequestFee, price.source, price.verifiedAt,
      price.cacheReadAccounting, price.cacheWriteAccounting)
    secureDatabaseFiles(this.databasePath)
    return price.pricingVersionId
  }

  private pricingFromRow(row: Record<string, unknown>): PricingVersion {
    return {
      pricingVersionId: String(row.pricing_version_id), providerId: String(row.provider_id),
      modelId: String(row.model_id), currency: String(row.currency), effectiveFrom: String(row.effective_from),
      effectiveUntil: row.effective_until === null ? null : String(row.effective_until),
      ratesPerMillion: { input: row.input_rate_per_million as number | null,
        output: row.output_rate_per_million as number | null, cacheRead: row.cache_read_rate_per_million as number | null,
        cacheWrite: row.cache_write_rate_per_million as number | null, reasoning: row.reasoning_rate_per_million as number | null },
      cacheReadTokensIncludedInInput: row.cache_read_included_in_input === 1,
      cacheWriteTokensIncludedInInput: row.cache_write_included_in_input === 1,
      cacheReadAccounting: String(row.cache_read_accounting) as CacheTokenAccounting,
      cacheWriteAccounting: String(row.cache_write_accounting) as CacheTokenAccounting,
      reasoningBilling: String(row.reasoning_billing) as PricingVersion["reasoningBilling"],
      fixedRequestFee: row.fixed_request_fee as number | null, source: String(row.source), verifiedAt: String(row.verified_at),
    }
  }

  listPricingVersions(): PricingVersion[] {
    return (this.db.prepare("SELECT * FROM pricing_versions ORDER BY provider_id, model_id, effective_from").all() as Array<Record<string, unknown>>)
      .map((row) => this.pricingFromRow(row))
  }

  getCostCalculations(requestId: string): Array<Record<string, unknown>> {
    return this.db.prepare("SELECT * FROM cost_calculations WHERE request_id = ? ORDER BY calculated_at, calculation_id").all(requestId) as Array<Record<string, unknown>>
  }

  calculateRequestCosts(input: { from?: string; until?: string; calculatedAt?: string } = {}): number {
    const from = input.from ? utcTimestamp(input.from, "from") : null
    const until = input.until ? utcTimestamp(input.until, "until") : null
    const calculatedAt = input.calculatedAt ? utcTimestamp(input.calculatedAt, "calculated_at") : new Date().toISOString()
    if (from && until && until <= from) throw new TypeError("cost calculation range must be positive")
    const rows = this.db.prepare(`
      SELECT * FROM inference_requests
      WHERE (? IS NULL OR COALESCE(started_at, completed_at, observed_at) >= ?)
        AND (? IS NULL OR COALESCE(started_at, completed_at, observed_at) < ?)
      ORDER BY COALESCE(started_at, completed_at, observed_at), request_id
    `).all(from, from, until, until) as Array<Record<string, unknown>>
    const versions = this.listPricingVersions()
    const insert = this.db.prepare(`
      INSERT INTO cost_calculations (
        calculation_id, request_id, pricing_version_id, calculated_cost, currency,
        status, line_items_json, calculated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `)
    const transaction = this.db.transaction(() => {
      for (const row of rows) {
        const at = String(row.started_at ?? row.completed_at ?? row.observed_at)
        const price = row.provider_id && row.model_id
          ? selectEffectivePricing(versions, String(row.provider_id), String(row.model_id), at) : null
        const result: RequestCostCalculation = calculateRequestCost({ pricing: price, usage: {
          inputTokens: row.input_tokens_reported as number | null, outputTokens: row.output_tokens_reported as number | null,
          cacheReadInputTokens: row.cache_read_input_tokens as number | null, cacheWriteInputTokens: row.cache_write_input_tokens as number | null,
          reasoningTokens: row.reasoning_tokens_reported as number | null,
        }, actualRuntimeReportedCost: row.runtime_reported_cost as number | null,
        actualRuntimeCurrency: row.runtime_reported_currency as string | null })
        insert.run(randomUUID(), row.request_id, result.pricingVersionId, result.calculatedCost,
          result.currency, result.calculatedCostStatus, JSON.stringify({ lineItems: result.lineItems, warnings: result.warnings }), calculatedAt)
      }
    })
    transaction.immediate()
    secureDatabaseFiles(this.databasePath)
    return rows.length
  }

  addQuotaLimit(input: QuotaLimitInput): string {
    const scopeTypes = ["provider_account", "organization", "project", "api_key_alias", "model", "shared_pool", "subscription"]
    if (!scopeTypes.includes(input.scopeType)) throw new TypeError("quota scope type is unsupported")
    const key = requiredIdentifier(input.scopeKey, "quota scope key")
    if (!/^[A-Za-z0-9_.:-]{1,128}$/.test(key)) throw new TypeError("quota scope key must be a non-secret alias")
    if (!Number.isFinite(input.limitAmount) || input.limitAmount < 0) throw new TypeError("quota limit must be non-negative")
    if (!["requests", "tokens", "credits"].includes(input.category)) throw new TypeError("quota category is unsupported")
    if (!/^[A-Za-z0-9_.:/-]{1,32}$/.test(input.unit)) throw new TypeError("quota unit is invalid")
    if (input.periodSeconds !== null && (!Number.isSafeInteger(input.periodSeconds) || input.periodSeconds <= 0)) throw new TypeError("quota period must be a positive integer")
    if (!["verified", "manual", "inferred", "unknown"].includes(input.confidence)) throw new TypeError("quota confidence is unsupported")
    if (input.providerId !== null) requiredIdentifier(input.providerId, "provider_id")
    if (input.modelId !== null) requiredIdentifier(input.modelId, "model_id")
    if (input.modelId !== null && input.providerId === null) throw new TypeError("model-scoped quotas require a provider route")
    let timezone: string | null = null
    if (input.resetTimezone !== null) {
      try { new Intl.DateTimeFormat("en", { timeZone: input.resetTimezone }) } catch { throw new TypeError("quota reset timezone is invalid") }
      timezone = input.resetTimezone
    }
    const verifiedAt = utcTimestamp(input.verifiedAt, "verified_at")
    const source = sourceForQuota(input.source)
    const id = randomUUID()
    const transaction = this.db.transaction(() => {
      this.db.prepare(`UPDATE quota_limits SET active = 0
        WHERE scope_key = ? AND category = ? AND provider_id IS ? AND model_id IS ? AND active = 1`)
        .run(key, input.category, input.providerId, input.modelId)
      this.db.prepare(`INSERT INTO quota_limits (
        quota_limit_id, scope_type, scope_key, provider_id, model_id, category, limit_amount,
        unit, period_seconds, reset_timezone, source, confidence, verified_at, active
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`)
        .run(id, input.scopeType, key, input.providerId, input.modelId, input.category, input.limitAmount,
          input.unit, input.periodSeconds, timezone, source, input.confidence, verifiedAt)
    })
    transaction.immediate()
    secureDatabaseFiles(this.databasePath)
    return id
  }

  recordQuotaObservation(input: {
    observationId: string; scopeKey: string; category: "requests" | "tokens" | "credits";
    usedAmount: number | null; remainingAmount: number | null; resetAt: string | null;
    source: string; confidence: "verified" | "manual" | "inferred" | "unknown"; observedAt: string
  }): void {
    const id = requiredIdentifier(input.observationId, "observation_id")
    const scopeKey = requiredIdentifier(input.scopeKey, "scope_key")
    if (!/^[A-Za-z0-9_.:-]{1,128}$/.test(scopeKey)) throw new TypeError("quota scope key must be a non-secret alias")
    if (!["requests", "tokens", "credits"].includes(input.category)) throw new TypeError("quota category is unsupported")
    if (!["verified", "manual", "inferred", "unknown"].includes(input.confidence)) throw new TypeError("quota confidence is unsupported")
    this.db.prepare(`INSERT INTO quota_observations (
      observation_id, scope_key, category, used_amount, remaining_amount, reset_at, source, confidence, observed_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(observation_id) DO NOTHING`).run(
      id, scopeKey, input.category, input.usedAmount === null ? null : optionalAmount(input.usedAmount, "used_amount"),
      input.remainingAmount === null ? null : optionalAmount(input.remainingAmount, "remaining_amount"),
      optionalTimestamp(input.resetAt, "reset_at"), sourceForQuota(input.source), input.confidence, utcTimestamp(input.observedAt, "observed_at"))
    secureDatabaseFiles(this.databasePath)
  }

  listQuotaStatus(): Array<Record<string, unknown>> {
    return this.db.prepare(`
      SELECT q.*, o.used_amount AS observed_used_amount, o.remaining_amount AS observed_remaining_amount,
        o.reset_at AS observed_reset_at, o.source AS observation_source, o.confidence AS observation_confidence,
        o.observed_at AS observation_at
      FROM quota_limits q LEFT JOIN quota_observations o ON o.observation_id = (
        SELECT observation_id FROM quota_observations WHERE scope_key = q.scope_key AND category = q.category
        ORDER BY observed_at DESC LIMIT 1
      ) WHERE q.active = 1 ORDER BY q.scope_type, q.scope_key, q.category
    `).all() as Array<Record<string, unknown>>
  }
}
