import type { InferenceRequestRecord } from "../domain/types"

export const MAX_IDENTIFIER_LENGTH = 256
export const MAX_LABEL_LENGTH = 512
export const ERROR_CATEGORIES = ["rate_limit", "daily_quota", "weekly_allowance", "credit_exhaustion", "billing_restriction", "authentication", "provider_outage", "unknown"] as const
export const RATE_LIMIT_HEADER_NAMES = new Set([
  "x-ratelimit-limit-requests", "x-ratelimit-remaining-requests", "x-ratelimit-reset-requests",
  "x-ratelimit-limit-tokens", "x-ratelimit-remaining-tokens", "x-ratelimit-reset-tokens",
  "ratelimit-limit", "ratelimit-remaining", "ratelimit-reset", "retry-after",
])

export function requiredIdentifier(value: unknown, name: string): string {
  if (typeof value !== "string" || value.length === 0 || value.length > MAX_IDENTIFIER_LENGTH) {
    throw new TypeError(`${name} must be a non-empty bounded string`)
  }
  return value
}

export function optionalLabel(value: unknown, name: string): string | null {
  if (value === null) return null
  if (typeof value !== "string" || value.length === 0 || value.length > MAX_LABEL_LENGTH) {
    throw new TypeError(`${name} must be NULL or a bounded string`)
  }
  return value
}

export function optionalCount(value: unknown, name: string): number | null {
  if (value === null) return null
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new TypeError(`${name} must be NULL or a non-negative safe integer`)
  }
  return value
}

export function optionalAmount(value: unknown, name: string): number | null {
  if (value === null) return null
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new TypeError(`${name} must be NULL or a non-negative finite number`)
  }
  return value
}

export function optionalDuration(value: unknown): number | null {
  if (value === null) return null
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new TypeError("duration_ms must be NULL or a non-negative safe integer")
  }
  return value
}

export function utcTimestamp(value: unknown, name: string): string {
  if (typeof value !== "string") throw new TypeError(`${name} must be an ISO timestamp`)
  const parsed = new Date(value)
  if (!Number.isFinite(parsed.getTime())) throw new TypeError(`${name} must be an ISO timestamp`)
  return parsed.toISOString()
}

export function optionalTimestamp(value: unknown, name: string): string | null {
  return value === null ? null : utcTimestamp(value, name)
}

export function status(value: unknown): InferenceRequestRecord["status"] {
  if (value === "completed" || value === "error" || value === "incomplete") return value
  throw new TypeError("status is unsupported")
}

export function completeness(value: unknown): InferenceRequestRecord["usageCompleteness"] {
  if (value === "complete" || value === "partial" || value === "missing" || value === "unknown") return value
  throw new TypeError("usage_completeness is unsupported")
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

export function optionalErrorType(value: unknown): string | null {
  if (value === null) return null
  if (typeof value !== "string" || !/^[A-Za-z0-9_.:-]{1,96}$/.test(value)) {
    throw new TypeError("error_type must be NULL or a bounded error class")
  }
  return value
}

export function optionalStatusCode(value: unknown): number | null {
  if (value === null) return null
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 100 || value > 599) {
    throw new TypeError("provider status code must be NULL or an HTTP status")
  }
  return value
}

export function optionalErrorCategory(value: unknown): InferenceRequestRecord["errorCategory"] {
  if (value === null) return null
  if (typeof value !== "string" || !ERROR_CATEGORIES.includes(value as typeof ERROR_CATEGORIES[number])) {
    throw new TypeError("provider error category is unsupported")
  }
  return value as InferenceRequestRecord["errorCategory"]
}

export function validateRateLimitHeaders(value: unknown): Record<string, string> {
  if (!isRecord(value)) throw new TypeError("rate limit headers must be an allowlisted object")
  const result: Record<string, string> = {}
  for (const [rawName, rawValue] of Object.entries(value)) {
    const name = rawName.toLowerCase()
    if (!RATE_LIMIT_HEADER_NAMES.has(name) || typeof rawValue !== "string" || rawValue.length > 64 || !/^[0-9:.,TZ+\-]+$/.test(rawValue)) {
      throw new TypeError("rate limit header is not in the safe allowlist")
    }
    result[name] = rawValue
  }
  return result
}

export function validateRequest(record: InferenceRequestRecord): InferenceRequestRecord {
  return {
    requestId: requiredIdentifier(record.requestId, "request_id"),
    serviceInstanceId: requiredIdentifier(record.serviceInstanceId, "service_instance_id"),
    sessionId: requiredIdentifier(record.sessionId, "session_id"),
    parentSessionId: optionalLabel(record.parentSessionId, "parent_session_id"),
    messageId: requiredIdentifier(record.messageId, "message_id"),
    agentEntityId: optionalLabel(record.agentEntityId, "agent_entity_id"),
    providerEntityId: optionalLabel(record.providerEntityId, "provider_entity_id"),
    modelEntityId: optionalLabel(record.modelEntityId, "model_entity_id"),
    configVersionId: optionalLabel(record.configVersionId, "config_version_id"),
    agentNameSnapshot: optionalLabel(record.agentNameSnapshot, "agent_name_snapshot"),
    rawProviderId: optionalLabel(record.rawProviderId, "raw_provider_id"),
    rawModelId: optionalLabel(record.rawModelId, "raw_model_id"),
    startedAt: optionalTimestamp(record.startedAt, "started_at"),
    completedAt: optionalTimestamp(record.completedAt, "completed_at"),
    durationMs: optionalDuration(record.durationMs),
    status: status(record.status),
    inputTokensReported: optionalCount(record.inputTokensReported, "input_tokens_reported"),
    outputTokensReported: optionalCount(record.outputTokensReported, "output_tokens_reported"),
    cacheReadInputTokens: optionalCount(record.cacheReadInputTokens, "cache_read_input_tokens"),
    cacheWriteInputTokens: optionalCount(record.cacheWriteInputTokens, "cache_write_input_tokens"),
    reasoningTokensReported: optionalCount(record.reasoningTokensReported, "reasoning_tokens_reported"),
    runtimeReportedCost: optionalAmount(record.runtimeReportedCost, "runtime_reported_cost"),
    runtimeReportedCurrency: optionalLabel(record.runtimeReportedCurrency, "runtime_reported_currency"),
    runtimeCostProvenance: optionalLabel(record.runtimeCostProvenance, "runtime_cost_provenance"),
    errorType: optionalLabel(record.errorType, "error_type"),
    providerStatusCode: optionalStatusCode(record.providerStatusCode),
    errorCategory: optionalErrorCategory(record.errorCategory),
    rateLimitHeaders: validateRateLimitHeaders(record.rateLimitHeaders),
    usageSource: requiredIdentifier(record.usageSource, "usage_source"),
    usageCompleteness: completeness(record.usageCompleteness),
    rawUsageSchemaVersion: optionalLabel(record.rawUsageSchemaVersion, "raw_usage_schema_version"),
    observedAt: utcTimestamp(record.observedAt, "observed_at"),
  }
}
