export type InferenceStatus = "completed" | "error" | "incomplete"

export type UsageCompleteness = "complete" | "partial" | "missing" | "unknown"

/**
 * Sanitized representation of one OpenCode v2 assistant-message inference
 * request. Identifiers must already be opaque local IDs; never pass prompts,
 * tool payloads, headers, provider credentials, or full config objects here.
 */
export interface InferenceRequestRecord {
  requestId: string
  serviceInstanceId: string
  sessionId: string
  parentSessionId: string | null
  messageId: string
  agentEntityId: string | null
  providerEntityId: string | null
  modelEntityId: string | null
  configVersionId: string | null
  agentNameSnapshot: string | null
  rawProviderId: string | null
  rawModelId: string | null
  startedAt: string | null
  completedAt: string | null
  durationMs: number | null
  status: InferenceStatus
  inputTokensReported: number | null
  outputTokensReported: number | null
  cacheReadInputTokens: number | null
  cacheWriteInputTokens: number | null
  reasoningTokensReported: number | null
  runtimeReportedCost: number | null
  runtimeReportedCurrency: string | null
  runtimeCostProvenance: string | null
  errorType: string | null
  providerStatusCode: number | null
  errorCategory: "rate_limit" | "daily_quota" | "weekly_allowance" | "credit_exhaustion" | "billing_restriction" | "authentication" | "provider_outage" | "unknown" | null
  rateLimitHeaders: Record<string, string>
  usageSource: string
  usageCompleteness: UsageCompleteness
  rawUsageSchemaVersion: string | null
  observedAt: string
}

export interface SessionRelationship {
  serviceInstanceId: string
  sessionId: string
  parentSessionId: string | null
  observedAt: string
  source: string
}

/** Historical name retained for callers that refer to request usage as steps. */
export type InferenceStepRecord = InferenceRequestRecord
