import { createHash } from "node:crypto"
import type {
  DiscoverySnapshotEvent,
  InferenceRequestEvent,
  SessionRelationshipEvent,
  UsageMetadataMissingEvent,
} from "../collector/opencode-events"
import { discoverRuntimeEntities, type DiscoveredEntity } from "../discovery/entities"
import type { InferenceRequestRecord } from "../domain/types"
import {
  completeness,
  isRecord,
  optionalAmount,
  optionalCount,
  optionalDuration,
  optionalErrorCategory,
  optionalErrorType,
  optionalLabel,
  optionalStatusCode,
  optionalTimestamp,
  requiredIdentifier,
  status,
  utcTimestamp,
  validateRateLimitHeaders,
} from "./primitives"

export function inferenceEventToRecord(event: InferenceRequestEvent): InferenceRequestRecord {
  return {
    requestId: event.request_id,
    serviceInstanceId: event.service_instance_id,
    sessionId: event.session_id,
    parentSessionId: null,
    messageId: event.message_id,
    agentEntityId: null,
    providerEntityId: null,
    modelEntityId: null,
    configVersionId: null,
    agentNameSnapshot: event.agent_name_snapshot,
    rawProviderId: event.raw_provider_id,
    rawModelId: event.raw_model_id,
    startedAt: event.started_at,
    completedAt: event.completed_at,
    durationMs: event.duration_ms,
    status: event.status,
    inputTokensReported: event.input_tokens_reported,
    outputTokensReported: event.output_tokens_reported,
    cacheReadInputTokens: event.cache_read_input_tokens,
    cacheWriteInputTokens: event.cache_write_input_tokens,
    reasoningTokensReported: event.reasoning_tokens_reported,
    runtimeReportedCost: event.runtime_reported_cost,
    runtimeReportedCurrency: event.runtime_reported_currency,
    runtimeCostProvenance: event.runtime_reported_cost === null ? null : "opencode_runtime",
    errorType: event.error_type,
    providerStatusCode: event.provider_status_code,
    errorCategory: event.error_category,
    rateLimitHeaders: event.rate_limit_headers,
    usageSource: event.usage_source,
    usageCompleteness: event.usage_completeness,
    rawUsageSchemaVersion: event.raw_usage_schema_version,
    observedAt: event.observed_at,
  }
}

export function parseInferenceEvent(value: Record<string, unknown>): InferenceRequestEvent {
  return {
    type: "inference_request",
    request_id: value.request_id as string,
    service_instance_id: value.service_instance_id as string,
    session_id: value.session_id as string,
    message_id: value.message_id as string,
    agent_name_snapshot: optionalLabel(value.agent_name_snapshot, "agent_name_snapshot"),
    raw_provider_id: optionalLabel(value.raw_provider_id, "raw_provider_id"),
    raw_model_id: optionalLabel(value.raw_model_id, "raw_model_id"),
    started_at: optionalTimestamp(value.started_at, "started_at"),
    completed_at: optionalTimestamp(value.completed_at, "completed_at"),
    duration_ms: optionalDuration(value.duration_ms),
    status: status(value.status),
    input_tokens_reported: optionalCount(value.input_tokens_reported, "input_tokens_reported"),
    output_tokens_reported: optionalCount(value.output_tokens_reported, "output_tokens_reported"),
    cache_read_input_tokens: optionalCount(value.cache_read_input_tokens, "cache_read_input_tokens"),
    cache_write_input_tokens: optionalCount(value.cache_write_input_tokens, "cache_write_input_tokens"),
    reasoning_tokens_reported: optionalCount(value.reasoning_tokens_reported, "reasoning_tokens_reported"),
    runtime_reported_cost: optionalAmount(value.runtime_reported_cost, "runtime_reported_cost"),
    runtime_reported_currency: value.runtime_reported_currency === null ? null : (() => { throw new TypeError("runtime_reported_currency is unsupported") })(),
    error_type: optionalErrorType(value.error_type),
    provider_status_code: optionalStatusCode(value.provider_status_code ?? null),
    error_category: optionalErrorCategory(value.error_category ?? null),
    rate_limit_headers: validateRateLimitHeaders(value.rate_limit_headers ?? {}),
    usage_source: value.usage_source === "opencode_assistant_message" || value.usage_source === "opencode_step_ended" || value.usage_source === "opencode_step_failed" ? value.usage_source : (() => { throw new TypeError("usage_source is unsupported") })(),
    usage_completeness: completeness(value.usage_completeness),
    raw_usage_schema_version: value.raw_usage_schema_version === "opencode-assistant-v2" || value.raw_usage_schema_version === "opencode-step-event-v2" ? value.raw_usage_schema_version : (() => { throw new TypeError("raw_usage_schema_version is unsupported") })(),
    observed_at: value.observed_at as string,
  }
}

export function parseSessionEvent(value: Record<string, unknown>): SessionRelationshipEvent {
  return {
    type: "session_relationship",
    service_instance_id: requiredIdentifier(value.service_instance_id, "service_instance_id"),
    session_id: requiredIdentifier(value.session_id, "session_id"),
    parent_session_id: optionalLabel(value.parent_session_id, "parent_session_id"),
    observed_at: utcTimestamp(value.observed_at, "observed_at"),
    source: value.source === "opencode_session_event" ? value.source : (() => { throw new TypeError("session event source is unsupported") })(),
  }
}

export interface ToolExecutionRow {
  eventId: string
  serviceInstanceId: string | null
  sessionId: string
  occurredAt: string
  source: "legacy_jsonl" | "opencode_v2_spool"
  agentName: string | null
  toolName: string
  status: "success" | "error"
  durationMs: number | null
  inputBytes: number | null
  outputBytes: number | null
}

export interface SessionToolSummaryRow {
  eventId: string
  sessionId: string
  observedAt: string
  calls: number | null
  failures: number | null
  durationMs: number | null
  inputBytes: number | null
  outputBytes: number | null
  toolCountsJson: string | null
}

function canonicalHash(prefix: string, fields: Record<string, unknown>): string {
  return createHash("sha256").update(prefix).update(JSON.stringify(fields)).digest("hex")
}

function boundedName(value: unknown, name: string): string {
  if (typeof value !== "string") throw new TypeError(`${name} must be a string`)
  const sanitized = value.replace(/[^a-zA-Z0-9_.:-]/g, "_").slice(0, 96)
  return sanitized || "unknown"
}

function normalizeToolCounts(value: unknown): string | null {
  if (value === null || value === undefined) return null
  if (!isRecord(value)) throw new TypeError("tool_counts must be an object")
  const counts = new Map<string, number>()
  for (const [rawName, rawCount] of Object.entries(value)) {
    const name = boundedName(rawName, "tool_counts name")
    const count = optionalCount(rawCount, `tool_counts.${name}`)
    if (count === null) throw new TypeError(`tool_counts.${name} cannot be NULL`)
    counts.set(name, (counts.get(name) ?? 0) + count)
  }
  return JSON.stringify(Object.fromEntries([...counts.entries()].sort(([left], [right]) => left.localeCompare(right))))
}

export function toolExecutionFromEvent(value: Record<string, unknown>): ToolExecutionRow {
  const isSpool = value.type === "tool_execution"
  const occurredAt = utcTimestamp(value.at, "at")
  const sessionId = requiredIdentifier(isSpool ? value.session_id : value.session, "session")
  if (!(isSpool ? /^[a-f0-9]{64}$/ : /^[a-f0-9]{12}$/).test(sessionId)) {
    throw new TypeError("tool session identifier is not an opaque telemetry hash")
  }
  const agentName = boundedName(isSpool ? value.agent_name_snapshot : value.agent, "agent")
  const toolName = boundedName(isSpool ? value.tool_name_snapshot : value.tool, "tool")
  const rawStatus = value.status
  if (rawStatus !== "success" && rawStatus !== "error") throw new TypeError("tool status is unsupported")
  const durationMs = optionalDuration(value.duration_ms)
  const inputBytes = optionalCount(value.input_bytes, "input_bytes")
  const outputBytes = optionalCount(value.output_bytes, "output_bytes")
  const service = isSpool ? requiredIdentifier(value.service_instance_id, "service_instance_id") : null
  if (service !== null && !/^[a-f0-9]{64}$/.test(service)) {
    throw new TypeError("service_instance_id is not an opaque telemetry hash")
  }
  const canonical = { occurred_at: occurredAt, session_id: sessionId, agent_name: agentName, tool_name: toolName,
    status: rawStatus, duration_ms: durationMs, input_bytes: inputBytes, output_bytes: outputBytes }
  const providedEventId = value.event_id
  const eventId = typeof providedEventId === "string" && /^[a-f0-9]{64}$/.test(providedEventId)
    ? providedEventId
    : isSpool ? (() => { throw new TypeError("tool_execution requires event_id") })()
      : canonicalHash("legacy-tool-call-v1\0", canonical)
  return { eventId, serviceInstanceId: service, sessionId, occurredAt,
    source: isSpool ? "opencode_v2_spool" : "legacy_jsonl", agentName, toolName,
    status: rawStatus, durationMs, inputBytes, outputBytes }
}

export function sessionSummaryFromEvent(value: Record<string, unknown>): SessionToolSummaryRow {
  const sessionId = requiredIdentifier(value.session, "session")
  const observedAt = utcTimestamp(value.at, "at")
  const calls = optionalCount(value.calls, "calls")
  const failures = optionalCount(value.failures, "failures")
  const durationMs = optionalDuration(value.duration_ms)
  const inputBytes = optionalCount(value.input_bytes, "input_bytes")
  const outputBytes = optionalCount(value.output_bytes, "output_bytes")
  const toolCountsJson = normalizeToolCounts(value.tool_counts)
  const canonical = { session_id: sessionId, observed_at: observedAt, calls, failures, duration_ms: durationMs,
    input_bytes: inputBytes, output_bytes: outputBytes, tool_counts_json: toolCountsJson }
  return { eventId: canonicalHash("legacy-session-summary-v1\0", canonical), sessionId, observedAt,
    calls, failures, durationMs, inputBytes, outputBytes, toolCountsJson }
}

export function parseUsageMetadataMissingEvent(value: Record<string, unknown>): UsageMetadataMissingEvent {
  return {
    type: "usage_metadata_missing",
    service_instance_id: requiredIdentifier(value.service_instance_id, "service_instance_id"),
    session_id: requiredIdentifier(value.session_id, "session_id"),
    observed_at: utcTimestamp(value.observed_at, "observed_at"),
    error_type: optionalErrorType(value.error_type),
    provider_status_code: optionalStatusCode(value.provider_status_code ?? null),
    error_category: optionalErrorCategory(value.error_category ?? null),
    source: value.source === "opencode_session_error" ? value.source : (() => { throw new TypeError("missing-usage event source is unsupported") })(),
  }
}

const CAPABILITY_FIELDS = [
  "reasoning", "attachment", "toolCall", "inputText", "inputImage", "inputAudio", "inputVideo", "inputPdf",
  "outputText", "outputImage", "outputAudio", "outputVideo", "outputPdf",
] as const

function parseDiscoveredEntity(value: unknown, observedAt: string): DiscoveredEntity {
  if (!isRecord(value)) throw new TypeError("discovered entity must be an object")
  if (value.kind !== "agent" && value.kind !== "provider" && value.kind !== "model") throw new TypeError("entity kind is unsupported")
  if (value.source !== "configured" && value.source !== "runtime") throw new TypeError("entity source is unsupported")
  if (!["stable_source_key", "provider_model_id", "display_name_only", "runtime_observation"].includes(value.identityEvidence as string)) {
    throw new TypeError("entity identity evidence is unsupported")
  }
  const sourceKey = value.sourceKey
  if (typeof sourceKey !== "string" || !sourceKey.length || sourceKey.length > 2048) throw new TypeError("entity source key is invalid")
  const rawId = requiredIdentifier(value.rawId, "raw_id")
  const displayName = requiredIdentifier(value.displayName, "display_name")
  const optional = (field: string) => optionalLabel(value[field], field)
  const availability = value.availability
  if (availability !== "available" && availability !== "discovered" && availability !== "unknown") {
    throw new TypeError("entity availability is unsupported")
  }
  let capabilitiesJson: string | null = null
  if (value.capabilities !== null) {
    if (!isRecord(value.capabilities)) throw new TypeError("capability metadata must be an object")
    const capabilities: Record<string, boolean | null> = {}
    for (const field of CAPABILITY_FIELDS) {
      const entry = value.capabilities[field]
      if (entry !== null && typeof entry !== "boolean") throw new TypeError(`capability ${field} is unsupported`)
      capabilities[field] = entry
    }
    capabilitiesJson = JSON.stringify(capabilities)
  }
  const fingerprint = value.configFingerprint
  if (fingerprint !== null && (typeof fingerprint !== "string" || !/^[a-f0-9]{64}$/.test(fingerprint))) {
    throw new TypeError("configuration fingerprint must be NULL or a SHA-256 digest")
  }
  const contextWindow = value.contextWindow
  if (contextWindow !== null && (typeof contextWindow !== "number" || !Number.isSafeInteger(contextWindow) || contextWindow <= 0)) {
    throw new TypeError("context window must be NULL or a positive safe integer")
  }
  return { kind: value.kind, source: value.source, sourceKey,
    identityEvidence: value.identityEvidence as DiscoveredEntity["identityEvidence"], rawId, displayName,
    providerId: optional("providerId"), modelId: optional("modelId"),
    configuredProviderId: optional("configuredProviderId"), configuredModelId: optional("configuredModelId"),
    agentMode: optional("agentMode"), providerSource: optional("providerSource"), availability,
    contextWindow: contextWindow as number | null, capabilities: value.capabilities as DiscoveredEntity["capabilities"],
    configFingerprint: fingerprint as string | null, observedAt }
}

export function parseDiscoverySnapshot(value: Record<string, unknown>): DiscoverySnapshotEvent {
  const observedAt = utcTimestamp(value.observed_at, "observed_at")
  if (typeof value.complete !== "boolean") throw new TypeError("discovery completeness must be boolean")
  if (!Array.isArray(value.entities) || value.entities.length > 20_000) throw new TypeError("discovery entity list is invalid")
  return { type: "discovery_snapshot", observed_at: observedAt, complete: value.complete,
    entities: value.entities.map((entity) => parseDiscoveredEntity(entity, observedAt)) }
}

export { isRecord, optionalLabel, optionalCount, optionalAmount, optionalDuration, optionalErrorType,
  optionalStatusCode, optionalErrorCategory, optionalTimestamp, requiredIdentifier, status, completeness,
  utcTimestamp, validateRateLimitHeaders, discoverRuntimeEntities }
export type { UsageMetadataMissingEvent }
