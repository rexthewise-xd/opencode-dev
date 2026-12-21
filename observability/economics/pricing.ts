export interface TokenRatesPerMillion {
  input: number | null
  output: number | null
  cacheRead: number | null
  cacheWrite: number | null
  reasoning: number | null
}

export type ReasoningBilling = "included_in_output" | "separately_priced" | "unknown"
export type CacheTokenAccounting = "included_in_input" | "separately_billed" | "unknown"

/** A price version describes one exact provider route and model identity. */
export interface PricingVersion {
  pricingVersionId: string
  providerId: string
  modelId: string
  currency: string
  effectiveFrom: string
  effectiveUntil: string | null
  ratesPerMillion: TokenRatesPerMillion
  cacheReadTokensIncludedInInput: boolean
  cacheWriteTokensIncludedInInput: boolean
  /** Tri-state evidence; omitted values retain compatibility with older catalogue entries. */
  cacheReadAccounting?: CacheTokenAccounting
  cacheWriteAccounting?: CacheTokenAccounting
  reasoningBilling: ReasoningBilling
  /** `0` means verified no fee; `null` means the fee is unknown. */
  fixedRequestFee: number | null
  source: string
  verifiedAt: string
}

export interface RequestUsage {
  inputTokens: number | null
  outputTokens: number | null
  cacheReadInputTokens: number | null
  cacheWriteInputTokens: number | null
  reasoningTokens: number | null
}

export interface CostLineItem {
  category: "uncached_input" | "cache_read_input" | "cache_write_input" | "output" | "reasoning" | "fixed_request"
  quantity: number | null
  ratePerMillion: number | null
  amount: number | null
  currency: string
  status: "calculated" | "unknown" | "not_applicable"
}

export interface RequestCostCalculation {
  pricingVersionId: string | null
  currency: string | null
  calculatedCost: number | null
  calculatedCostStatus: "calculated" | "partial" | "unknown"
  lineItems: CostLineItem[]
  actualRuntimeReportedCost: { amount: number; currency: string | null } | null
  warnings: string[]
}

function isFiniteNonNegative(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
}

function validateOptionalCount(value: number | null, name: string): void {
  if (value !== null && (!Number.isSafeInteger(value) || value < 0)) {
    throw new TypeError(`${name} must be NULL or a non-negative safe integer`)
  }
}

function validateCurrency(value: string): void {
  if (!/^[A-Z]{3}$/.test(value)) throw new TypeError("currency must be an uppercase three-letter code")
}

export function validatePricingVersion(price: PricingVersion): void {
  if (!price.pricingVersionId.trim() || !price.providerId.trim() || !price.modelId.trim()) {
    throw new TypeError("pricing version and canonical provider/model IDs are required")
  }
  validateCurrency(price.currency)
  const from = Date.parse(price.effectiveFrom)
  const until = price.effectiveUntil === null ? null : Date.parse(price.effectiveUntil)
  const verified = Date.parse(price.verifiedAt)
  if (!Number.isFinite(from) || !Number.isFinite(verified) || (until !== null && (!Number.isFinite(until) || until <= from))) {
    throw new TypeError("pricing effective and verification timestamps must be valid ISO dates")
  }
  for (const [name, rate] of Object.entries(price.ratesPerMillion)) {
    if (rate !== null && !isFiniteNonNegative(rate)) throw new TypeError(`${name} rate must be NULL or non-negative`)
  }
  if (price.fixedRequestFee !== null && !isFiniteNonNegative(price.fixedRequestFee)) {
    throw new TypeError("fixed request fee must be NULL or non-negative")
  }
  if (typeof price.cacheReadTokensIncludedInInput !== "boolean" || typeof price.cacheWriteTokensIncludedInInput !== "boolean") {
    throw new TypeError("cache inclusion semantics must be explicit booleans")
  }
  for (const value of [price.cacheReadAccounting, price.cacheWriteAccounting]) {
    if (value !== undefined && !["included_in_input", "separately_billed", "unknown"].includes(value)) {
      throw new TypeError("cache token accounting semantics are unsupported")
    }
  }
  if (!["included_in_output", "separately_priced", "unknown"].includes(price.reasoningBilling)) {
    throw new TypeError("reasoning billing semantics are unsupported")
  }
}

/** Selects the latest exact route/model price that was effective at the request time. */
export function selectEffectivePricing(
  versions: readonly PricingVersion[],
  providerId: string,
  modelId: string,
  at: string,
): PricingVersion | null {
  const instant = Date.parse(at)
  if (!Number.isFinite(instant)) throw new TypeError("request timestamp must be a valid date")
  const active = versions.filter((price) => {
    validatePricingVersion(price)
    return price.providerId === providerId
      && price.modelId === modelId
      && Date.parse(price.effectiveFrom) <= instant
      && (price.effectiveUntil === null || instant < Date.parse(price.effectiveUntil))
  }).sort((left, right) => Date.parse(right.effectiveFrom) - Date.parse(left.effectiveFrom))
  if (active.length > 1) throw new Error("overlapping pricing versions are ambiguous at the requested time")
  return active[0] ?? null
}

function line(
  category: CostLineItem["category"],
  quantity: number | null,
  rate: number | null,
  currency: string,
): CostLineItem {
  if (quantity === 0 || rate === 0) {
    return { category, quantity, ratePerMillion: rate, amount: 0, currency, status: "calculated" }
  }
  if (quantity === null || rate === null) {
    return { category, quantity, ratePerMillion: rate, amount: null, currency, status: "unknown" }
  }
  return {
    category,
    quantity,
    ratePerMillion: rate,
    amount: quantity * rate / 1_000_000,
    currency,
    status: "calculated",
  }
}

function token(value: number | null, name: string): number | null {
  validateOptionalCount(value, name)
  return value
}

/** Calculates only categories whose token usage and effective rates are known. */
export function calculateRequestCost(input: {
  usage: RequestUsage
  pricing: PricingVersion | null
  actualRuntimeReportedCost?: number | null
  actualRuntimeCurrency?: string | null
}): RequestCostCalculation {
  const { usage, pricing } = input
  const actualRuntimeReportedCost = input.actualRuntimeReportedCost ?? null
  if (actualRuntimeReportedCost !== null && !isFiniteNonNegative(actualRuntimeReportedCost)) {
    throw new TypeError("runtime-reported cost must be NULL or a non-negative finite amount")
  }
  if (input.actualRuntimeCurrency !== null && input.actualRuntimeCurrency !== undefined) {
    validateCurrency(input.actualRuntimeCurrency)
  }
  const actual = actualRuntimeReportedCost === null ? null : {
    amount: actualRuntimeReportedCost,
    currency: input.actualRuntimeCurrency ?? null,
  }

  const quantities = {
    input: token(usage.inputTokens, "inputTokens"),
    output: token(usage.outputTokens, "outputTokens"),
    cacheRead: token(usage.cacheReadInputTokens, "cacheReadInputTokens"),
    cacheWrite: token(usage.cacheWriteInputTokens, "cacheWriteInputTokens"),
    reasoning: token(usage.reasoningTokens, "reasoningTokens"),
  }
  if (!pricing) {
    return {
      pricingVersionId: null,
      currency: null,
      calculatedCost: null,
      calculatedCostStatus: "unknown",
      lineItems: [],
      actualRuntimeReportedCost: actual,
      warnings: ["no effective pricing version is available"],
    }
  }
  validatePricingVersion(pricing)

  const warnings: string[] = []
  let uncachedInput = quantities.input
  const cacheReadAccounting = pricing.cacheReadAccounting
    ?? (pricing.cacheReadTokensIncludedInInput ? "included_in_input" : "separately_billed")
  const cacheWriteAccounting = pricing.cacheWriteAccounting
    ?? (pricing.cacheWriteTokensIncludedInInput ? "included_in_input" : "separately_billed")
  const includedCacheCounts: number[] = []
  let hasUnknownOverlap = false
  if (cacheReadAccounting === "included_in_input") includedCacheCounts.push(quantities.cacheRead ?? -1)
  if (cacheWriteAccounting === "included_in_input") includedCacheCounts.push(quantities.cacheWrite ?? -1)
  if (cacheReadAccounting === "unknown" && quantities.cacheRead !== 0) hasUnknownOverlap = true
  if (cacheWriteAccounting === "unknown" && quantities.cacheWrite !== 0) hasUnknownOverlap = true
  if (quantities.input !== null && (includedCacheCounts.length > 0 || hasUnknownOverlap)) {
    if (includedCacheCounts.some((count) => count < 0)) {
      uncachedInput = null
    } else if (hasUnknownOverlap) {
      uncachedInput = null
      warnings.push("cache inclusion semantics are unknown for this price route")
    } else {
      const included = includedCacheCounts.reduce((sum, count) => sum + count, 0)
      if (included > quantities.input) {
        uncachedInput = null
        warnings.push("reported cache token counts exceed reported input tokens")
      } else {
        uncachedInput = quantities.input - included
      }
    }
  }

  const lines: CostLineItem[] = [
    line("uncached_input", uncachedInput, pricing.ratesPerMillion.input, pricing.currency),
    line("cache_read_input", quantities.cacheRead, pricing.ratesPerMillion.cacheRead, pricing.currency),
    line("cache_write_input", quantities.cacheWrite, pricing.ratesPerMillion.cacheWrite, pricing.currency),
    line("output", quantities.output, pricing.ratesPerMillion.output, pricing.currency),
  ]

  if (pricing.reasoningBilling === "included_in_output") {
    lines.push({ category: "reasoning", quantity: quantities.reasoning, ratePerMillion: null, amount: 0, currency: pricing.currency, status: "not_applicable" })
  } else if (pricing.reasoningBilling === "separately_priced") {
    lines.push(line("reasoning", quantities.reasoning, pricing.ratesPerMillion.reasoning, pricing.currency))
  } else if (quantities.reasoning === 0) {
    lines.push({ category: "reasoning", quantity: 0, ratePerMillion: null, amount: 0, currency: pricing.currency, status: "not_applicable" })
  } else {
    lines.push({ category: "reasoning", quantity: quantities.reasoning, ratePerMillion: null, amount: null, currency: pricing.currency, status: "unknown" })
  }
  lines.push(pricing.fixedRequestFee === null
    ? { category: "fixed_request", quantity: 1, ratePerMillion: null, amount: null, currency: pricing.currency, status: "unknown" }
    : { category: "fixed_request", quantity: 1, ratePerMillion: null, amount: pricing.fixedRequestFee, currency: pricing.currency, status: "calculated" })

  const unknown = lines.some((item) => item.status === "unknown")
  const calculatedCost = unknown ? null : lines.reduce((sum, item) => sum + (item.amount ?? 0), 0)
  const knownLineCount = lines.filter((item) => item.status !== "unknown").length
  return {
    pricingVersionId: pricing.pricingVersionId,
    currency: pricing.currency,
    calculatedCost,
    calculatedCostStatus: unknown ? (knownLineCount > 0 ? "partial" : "unknown") : "calculated",
    lineItems: lines,
    actualRuntimeReportedCost: actual,
    warnings,
  }
}

export interface QuotaUsageObservation {
  scopeKey: string
  eventId: string
  amount: number
}

/** Adds usage once per event in its declared shared account/project/model scope. */
export function sumScopedQuotaUsage(observations: readonly QuotaUsageObservation[]): Map<string, number> {
  const seen = new Map<string, number>()
  const totals = new Map<string, number>()
  for (const observation of observations) {
    if (!observation.scopeKey.trim() || !observation.eventId.trim() || !isFiniteNonNegative(observation.amount)) {
      throw new TypeError("quota observations require a scope, event ID, and non-negative amount")
    }
    const key = `${observation.scopeKey}\0${observation.eventId}`
    const prior = seen.get(key)
    if (prior !== undefined) {
      if (prior !== observation.amount) throw new Error("duplicate quota event has conflicting usage")
      continue
    }
    seen.set(key, observation.amount)
    totals.set(observation.scopeKey, (totals.get(observation.scopeKey) ?? 0) + observation.amount)
  }
  return totals
}

export interface QuotaPosition {
  scopeKey: string
  remaining: number | null
  exceededBy: number | null
  projectedExhaustionAt: string | null
  projectionStatus: "projected" | "no_exhaustion_at_observed_rate" | "unknown"
}

/** Quota limits are supplied at their true shared scope; no per-model split is inferred. */
export function calculateQuotaPosition(input: {
  scopeKey: string
  explicitLimit: number | null
  observedUsage: number | null
  observedAt: string
  projectedUsagePerDay?: number | null
}): QuotaPosition {
  if (!input.scopeKey.trim()) throw new TypeError("quota scope key is required")
  const instant = Date.parse(input.observedAt)
  if (!Number.isFinite(instant)) throw new TypeError("quota observation timestamp must be valid")
  for (const [name, value] of [["limit", input.explicitLimit], ["observed usage", input.observedUsage], ["projected rate", input.projectedUsagePerDay ?? null]] as const) {
    if (value !== null && !isFiniteNonNegative(value)) throw new TypeError(`${name} must be NULL or non-negative`)
  }
  if (input.explicitLimit === null || input.observedUsage === null) {
    return { scopeKey: input.scopeKey, remaining: null, exceededBy: null, projectedExhaustionAt: null, projectionStatus: "unknown" }
  }
  const over = Math.max(0, input.observedUsage - input.explicitLimit)
  const remaining = Math.max(0, input.explicitLimit - input.observedUsage)
  const rate = input.projectedUsagePerDay ?? null
  if (rate === null) {
    return { scopeKey: input.scopeKey, remaining, exceededBy: over, projectedExhaustionAt: null, projectionStatus: "unknown" }
  }
  if (remaining === 0 || rate === 0) {
    return { scopeKey: input.scopeKey, remaining, exceededBy: over, projectedExhaustionAt: null, projectionStatus: "no_exhaustion_at_observed_rate" }
  }
  const date = new Date(instant + remaining / rate * 86_400_000).toISOString()
  return { scopeKey: input.scopeKey, remaining, exceededBy: over, projectedExhaustionAt: date, projectionStatus: "projected" }
}
