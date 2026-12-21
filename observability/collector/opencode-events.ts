import { createHash, randomUUID } from "node:crypto"
import { appendFile, chmod, mkdir, writeFile } from "node:fs/promises"
import { basename, dirname, join } from "node:path"
import type { DiscoveredEntity } from "../discovery/entities"

export type UsageStatus = "completed" | "error" | "incomplete"
export type UsageCompleteness = "complete" | "partial" | "missing"
export type ProviderErrorCategory =
  | "rate_limit"
  | "daily_quota"
  | "weekly_allowance"
  | "credit_exhaustion"
  | "billing_restriction"
  | "authentication"
  | "provider_outage"
  | "unknown"

export interface InferenceRequestEvent {
  type: "inference_request"
  request_id: string
  service_instance_id: string
  session_id: string
  message_id: string
  agent_name_snapshot: string | null
  raw_provider_id: string | null
  raw_model_id: string | null
  started_at: string | null
  completed_at: string | null
  duration_ms: number | null
  status: UsageStatus
  input_tokens_reported: number | null
  output_tokens_reported: number | null
  cache_read_input_tokens: number | null
  cache_write_input_tokens: number | null
  reasoning_tokens_reported: number | null
  runtime_reported_cost: number | null
  runtime_reported_currency: null
  usage_source: "opencode_assistant_message" | "opencode_step_ended" | "opencode_step_failed"
  usage_completeness: UsageCompleteness
  error_type: string | null
  provider_status_code: number | null
  error_category: ProviderErrorCategory | null
  rate_limit_headers: Record<string, string>
  raw_usage_schema_version: "opencode-assistant-v2" | "opencode-step-event-v2"
  observed_at: string
}

export interface SessionRelationshipEvent {
  type: "session_relationship"
  service_instance_id: string
  session_id: string
  parent_session_id: string | null
  observed_at: string
  source: "opencode_session_event"
}

export interface UsageMetadataMissingEvent {
  type: "usage_metadata_missing"
  service_instance_id: string
  session_id: string
  observed_at: string
  error_type: string | null
  provider_status_code: number | null
  error_category: ProviderErrorCategory | null
  source: "opencode_session_error"
}

export interface ToolExecutionEvent {
  type: "tool_execution"
  event_id: string
  service_instance_id: string
  session_id: string
  agent_name_snapshot: string
  tool_name_snapshot: string
  status: "success" | "error"
  duration_ms: number
  input_bytes: number
  output_bytes: number
  at: string
}

export interface DiscoverySnapshotEvent {
  type: "discovery_snapshot"
  observed_at: string
  complete: boolean
  entities: DiscoveredEntity[]
}

export type OpenCodeUsageSpoolEvent = InferenceRequestEvent
  | SessionRelationshipEvent
  | UsageMetadataMissingEvent
  | ToolExecutionEvent
  | DiscoverySnapshotEvent

type Loose = Record<string, unknown>

export function stableId(value: string): string {
  return createHash("sha256").update(value).digest("hex")
}

export function serviceInstanceId(): string {
  return stableId(`${process.pid}:${Date.now()}:${randomUUID()}`)
}

function object(value: unknown): Loose | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Loose
    : null
}

function boundedString(value: unknown, max = 256): string | null {
  if (typeof value !== "string") return null
  const sanitized = value.replace(/[\u0000-\u001f\u007f]/g, "").slice(0, max)
  return sanitized || null
}

function identifier(value: unknown): string | null {
  const raw = boundedString(value, 256)
  if (!raw) return null
  return /^[A-Za-z0-9_.:/@+-]+$/.test(raw) ? raw : `sha256:${stableId(raw)}`
}

function errorClass(value: unknown): string | null {
  const raw = boundedString(value, 96)
  return raw && /^[A-Za-z0-9_.:-]{1,96}$/.test(raw) ? raw : null
}

function providerErrorMetadata(value: unknown): {
  statusCode: number | null
  category: ProviderErrorCategory | null
  rateLimitHeaders: Record<string, string>
} {
  const error = object(value)
  const data = object(error?.data)
  const status = data?.statusCode
  const statusCode = typeof status === "number" && Number.isSafeInteger(status) && status >= 100 && status <= 599
    ? status
    : null
  const category: ProviderErrorCategory | null = statusCode === 429 ? "rate_limit"
    : statusCode === 402 ? "billing_restriction"
    : statusCode === 401 || statusCode === 403 ? "authentication"
    : statusCode !== null && statusCode >= 500 ? "provider_outage"
    : error?.name === "ProviderAuthError" ? "authentication"
    : error ? "unknown"
    : null
  const responseHeaders = object(data?.responseHeaders)
  const headers: Record<string, string> = {}
  const permitted = /^(?:x-ratelimit-(?:limit|remaining|reset)-(?:requests|tokens)|ratelimit-(?:limit|remaining|reset)|retry-after)$/i
  for (const [rawName, rawValue] of Object.entries(responseHeaders ?? {})) {
    const name = rawName.toLowerCase()
    if (!permitted.test(name) || typeof rawValue !== "string") continue
    const normalized = rawValue.trim().slice(0, 64)
    if (!/^[0-9:.,TZ+\-]+$/.test(normalized)) continue
    headers[name] = normalized
  }
  return { statusCode, category, rateLimitHeaders: headers }
}

function tokenCount(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? value
    : null
}

function timestamp(value: unknown): string | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return null
  const parsed = new Date(value)
  return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString()
}

function timestampMs(value: string | null): number | null {
  if (value === null) return null
  const parsed = Date.parse(value)
  return Number.isFinite(parsed) ? parsed : null
}

function messageRequest(event: Loose, serviceID: string, observedAt: string): InferenceRequestEvent | null {
  if (event.type !== "message.updated") return null
  const properties = object(event.properties)
  const info = object(properties?.info)
  if (info?.role !== "assistant") return null

  const sessionRaw = boundedString(info.sessionID)
  const messageRaw = boundedString(info.id)
  if (!sessionRaw || !messageRaw) return null

  const time = object(info.time)
  const tokens = object(info.tokens)
  const cache = object(tokens?.cache)
  const reportedInput = tokenCount(tokens?.input)
  const reportedOutput = tokenCount(tokens?.output)
  const reportedCacheRead = tokenCount(cache?.read)
  const reportedCacheWrite = tokenCount(cache?.write)
  const reportedReasoning = tokenCount(tokens?.reasoning)
  const startedAt = timestamp(time?.created)
  const completedAt = timestamp(time?.completed)
  const startedMs = timestampMs(startedAt)
  const completedMs = timestampMs(completedAt)
  const rawCost = info.cost
  const cost = typeof rawCost === "number" && Number.isFinite(rawCost) && rawCost >= 0
    ? rawCost
    : null
  const error = object(info.error)
  const errorMetadata = providerErrorMetadata(info.error)
  const status: UsageStatus = error ? "error" : completedAt ? "completed" : "incomplete"
  const errorType = errorClass(error?.name)
  const reportedTokens = [reportedInput, reportedOutput, reportedCacheRead, reportedCacheWrite, reportedReasoning]
  const hasNonZeroUsage = reportedTokens.some((value) => value !== null && value > 0) || (cost !== null && cost > 0)
  const placeholderUsage = !hasNonZeroUsage
  const input = placeholderUsage ? null : reportedInput
  const output = placeholderUsage ? null : reportedOutput
  const cacheRead = placeholderUsage ? null : reportedCacheRead
  const cacheWrite = placeholderUsage ? null : reportedCacheWrite
  const reasoning = placeholderUsage ? null : reportedReasoning
  const knownTokenFields = [input, output, cacheRead, cacheWrite, reasoning].filter((value) => value !== null).length
  const completeness: UsageCompleteness = placeholderUsage ? "missing"
    : status === "incomplete" ? "partial"
    : knownTokenFields === 5 ? "complete"
    : knownTokenFields > 0 ? "partial"
    : "missing"
  const rawRequestID = `${sessionRaw}\u0000${messageRaw}`

  return {
    type: "inference_request",
    request_id: stableId(rawRequestID),
    service_instance_id: serviceID,
    session_id: stableId(sessionRaw),
    message_id: stableId(messageRaw),
    agent_name_snapshot: boundedString(info.agent),
    raw_provider_id: identifier(info.providerID),
    raw_model_id: identifier(info.modelID),
    started_at: startedAt,
    completed_at: completedAt,
    duration_ms: startedMs === null || completedMs === null ? null : Math.max(0, completedMs - startedMs),
    status,
    input_tokens_reported: input,
    output_tokens_reported: output,
    cache_read_input_tokens: cacheRead,
    cache_write_input_tokens: cacheWrite,
    reasoning_tokens_reported: reasoning,
    runtime_reported_cost: placeholderUsage ? null : cost,
    runtime_reported_currency: null,
    usage_source: "opencode_assistant_message",
    usage_completeness: completeness,
    error_type: errorType,
    provider_status_code: errorMetadata.statusCode,
    error_category: errorMetadata.category,
    rate_limit_headers: errorMetadata.rateLimitHeaders,
    raw_usage_schema_version: "opencode-assistant-v2",
    observed_at: observedAt,
  }
}

export interface StepRequestContext {
  agentName: string | null
  providerId: string | null
  modelId: string | null
  startedAt: string | null
}

const STEP_STARTED_TYPES = new Set(["session.step.started", "session.next.step.started"])
const STEP_ENDED_TYPES = new Set(["session.step.ended", "session.next.step.ended"])
const STEP_FAILED_TYPES = new Set(["session.step.failed", "session.next.step.failed"])

function eventData(event: Loose): Loose | null {
  return object(event.data) ?? object(event.properties)
}

export function openCodeStepContext(value: unknown, fallback?: StepRequestContext): StepRequestContext | null {
  const event = object(value)
  if (!event || !STEP_STARTED_TYPES.has(String(event.type))) return null
  const data = eventData(event)
  if (!data) return null
  const model = object(data.model)
  return {
    agentName: boundedString(data.agent) ?? fallback?.agentName ?? null,
    providerId: boundedString(model?.providerID) ?? fallback?.providerId ?? null,
    modelId: boundedString(model?.id) ?? boundedString(model?.modelID) ?? fallback?.modelId ?? null,
    startedAt: timestamp(data.timestamp) ?? timestamp(event.created) ?? fallback?.startedAt ?? null,
  }
}

function stepRequest(event: Loose, serviceID: string, context: StepRequestContext | undefined, observedAt: string): InferenceRequestEvent | null {
  const isEnded = STEP_ENDED_TYPES.has(String(event.type))
  const isFailed = STEP_FAILED_TYPES.has(String(event.type))
  if (!isEnded && !isFailed) return null
  const data = eventData(event)
  const sessionRaw = boundedString(data?.sessionID)
  const messageRaw = boundedString(data?.assistantMessageID)
  if (!data || !sessionRaw || !messageRaw) return null
  const tokens = isEnded ? object(data.tokens) : null
  const cache = object(tokens?.cache)
  const input = tokenCount(tokens?.input)
  const output = tokenCount(tokens?.output)
  const cacheRead = tokenCount(cache?.read)
  const cacheWrite = tokenCount(cache?.write)
  const reasoning = tokenCount(tokens?.reasoning)
  const completedAt = timestamp(data.timestamp) ?? timestamp(event.created)
  const startedAt = context?.startedAt ?? null
  const startedMs = timestampMs(startedAt)
  const completedMs = timestampMs(completedAt)
  const cost = isEnded && typeof data.cost === "number" && Number.isFinite(data.cost) && data.cost >= 0 ? data.cost : null
  const known = [input, output, cacheRead, cacheWrite, reasoning].filter((value) => value !== null).length
  const error = object(data.error)
  const errorMetadata = providerErrorMetadata(data.error)
  return {
    type: "inference_request",
    request_id: stableId(`${sessionRaw}\u0000${messageRaw}`),
    service_instance_id: serviceID,
    session_id: stableId(sessionRaw),
    message_id: stableId(messageRaw),
    agent_name_snapshot: context?.agentName ?? null,
    raw_provider_id: context?.providerId ? identifier(context.providerId) : null,
    raw_model_id: context?.modelId ? identifier(context.modelId) : null,
    started_at: startedAt,
    completed_at: completedAt,
    duration_ms: startedMs === null || completedMs === null ? null : Math.max(0, completedMs - startedMs),
    status: isFailed ? "error" : "completed",
    input_tokens_reported: input,
    output_tokens_reported: output,
    cache_read_input_tokens: cacheRead,
    cache_write_input_tokens: cacheWrite,
    reasoning_tokens_reported: reasoning,
    runtime_reported_cost: cost,
    runtime_reported_currency: null,
    usage_source: isFailed ? "opencode_step_failed" : "opencode_step_ended",
    usage_completeness: isFailed ? "missing" : known === 5 ? "complete" : known > 0 ? "partial" : "missing",
    error_type: isFailed ? errorClass(error?.name) : null,
    provider_status_code: isFailed ? errorMetadata.statusCode : null,
    error_category: isFailed ? errorMetadata.category : null,
    rate_limit_headers: {},
    raw_usage_schema_version: "opencode-step-event-v2",
    observed_at: observedAt,
  }
}

function sessionRelationship(event: Loose, serviceID: string, observedAt: string): SessionRelationshipEvent | null {
  if (event.type !== "session.created" && event.type !== "session.updated" && event.type !== "session.deleted") return null
  const data = eventData(event)
  const info = object(data?.info) ?? object(data?.session) ?? data
  if (!info || !Object.prototype.hasOwnProperty.call(info, "parentID")) return null

  const sessionRaw = boundedString(info.id) ?? boundedString(data?.sessionID)
  if (!sessionRaw) return null
  const parentRaw = boundedString(info.parentID)

  return {
    type: "session_relationship",
    service_instance_id: serviceID,
    session_id: stableId(sessionRaw),
    parent_session_id: parentRaw ? stableId(parentRaw) : null,
    observed_at: observedAt,
    source: "opencode_session_event",
  }
}

function missingUsageObservation(event: Loose, serviceID: string, observedAt: string): UsageMetadataMissingEvent | null {
  if (event.type !== "session.error") return null
  const data = eventData(event)
  const sessionRaw = boundedString(data?.sessionID)
  if (!sessionRaw) return null
  const error = object(data?.error)
  const errorMetadata = providerErrorMetadata(data?.error)
  return {
    type: "usage_metadata_missing",
    service_instance_id: serviceID,
    session_id: stableId(sessionRaw),
    observed_at: observedAt,
    error_type: errorClass(error?.name),
    provider_status_code: errorMetadata.statusCode,
    error_category: errorMetadata.category,
    source: "opencode_session_error",
  }
}

export function normalizeOpenCodeEvent(
  value: unknown,
  serviceID: string,
  observedAt = new Date().toISOString(),
  requestContext?: StepRequestContext,
): OpenCodeUsageSpoolEvent | null {
  const event = object(value)
  if (!event) return null
  return stepRequest(event, serviceID, requestContext, observedAt)
    ?? messageRequest(event, serviceID, observedAt)
    ?? sessionRelationship(event, serviceID, observedAt)
    ?? missingUsageObservation(event, serviceID, observedAt)
}

export interface SpoolHealth {
  queuedWrites: number
  failedWrites: number
  lastFailureAt: string | null
  lastFailureCode: string | null
}

export interface JsonlSpoolOptions {
  maxQueuedWrites?: number
  onFailure?: (health: SpoolHealth) => void
}

export class JsonlSpool {
  private queue: Promise<void> = Promise.resolve()
  private healthValue: SpoolHealth = {
    queuedWrites: 0,
    failedWrites: 0,
    lastFailureAt: null,
    lastFailureCode: null,
  }
  private warned = false
  private readonly maxQueuedWrites: number

  constructor(private readonly file: string, private readonly options: JsonlSpoolOptions = {}) {
    this.maxQueuedWrites = Math.max(1, options.maxQueuedWrites ?? 512)
  }

  get health(): SpoolHealth {
    return { ...this.healthValue }
  }

  async append(record: OpenCodeUsageSpoolEvent): Promise<void> {
    if (this.healthValue.queuedWrites >= this.maxQueuedWrites) await this.queue
    const line = `${JSON.stringify(record)}\n`
    this.healthValue.queuedWrites += 1
    const operation = this.queue.then(async () => {
      await mkdir(dirname(this.file), { recursive: true, mode: 0o700 })
      await chmod(dirname(this.file), 0o700).catch(() => {})
      await appendFile(this.file, line, { encoding: "utf8", mode: 0o600 })
      await chmod(this.file, 0o600).catch(() => {})
    })
    this.queue = operation.catch(async (error) => {
      this.healthValue.failedWrites += 1
      this.healthValue.lastFailureAt = new Date().toISOString()
      this.healthValue.lastFailureCode = typeof object(error)?.code === "string"
        ? String(object(error)?.code).slice(0, 32)
        : "unknown"
      await this.persistHealth().catch(() => {})
      try { this.options.onFailure?.(this.health) } catch { /* health reporting must not break collection */ }
      if (!this.warned) {
        this.warned = true
        console.warn(`[harness-telemetry] inference spool write failed (${basename(this.file)}); count=${this.healthValue.failedWrites}`)
      }
    }).finally(() => {
      this.healthValue.queuedWrites = Math.max(0, this.healthValue.queuedWrites - 1)
    })
    await operation.catch(() => {})
  }

  async flush(): Promise<void> {
    await this.queue
  }

  private async persistHealth(): Promise<void> {
    const file = `${this.file}.health.json`
    const temp = `${file}.tmp`
    const body = `${JSON.stringify(this.healthValue)}\n`
    await writeFile(temp, body, { encoding: "utf8", mode: 0o600 })
    await chmod(temp, 0o600).catch(() => {})
    await rename(temp, file)
    await chmod(file, 0o600).catch(() => {})
  }
}
