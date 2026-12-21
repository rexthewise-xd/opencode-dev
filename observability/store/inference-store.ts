import type { Database } from "bun:sqlite"
import type { InferenceRequestRecord, SessionRelationship } from "../domain/types"
import { secureDatabaseFiles } from "./database-files"
import { DiscoveryStore } from "./discovery-store"
import { requiredIdentifier, optionalLabel, utcTimestamp, validateRequest } from "./primitives"

export class InferenceStore {
  constructor(private readonly db: Database, private readonly databasePath: string, private readonly discovery: DiscoveryStore) {}

  upsertSessionRelationship(input: SessionRelationship): void {
    const sessionId = requiredIdentifier(input.sessionId, "session_id")
    const serviceInstanceId = requiredIdentifier(input.serviceInstanceId, "service_instance_id")
    const parentSessionId = optionalLabel(input.parentSessionId, "parent_session_id")
    if (sessionId === parentSessionId) throw new TypeError("a session cannot be its own parent")
    const observedAt = utcTimestamp(input.observedAt, "observed_at")
    const source = requiredIdentifier(input.source, "source")
    const upsert = this.db.prepare(`
      INSERT INTO sessions (session_id, service_instance_id, parent_session_id, source, first_seen_at, last_seen_at)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(session_id) DO UPDATE SET
        parent_session_id = COALESCE(excluded.parent_session_id, sessions.parent_session_id),
        source = excluded.source,
        first_seen_at = MIN(sessions.first_seen_at, excluded.first_seen_at),
        last_seen_at = MAX(sessions.last_seen_at, excluded.last_seen_at)
    `)
    const transaction = this.db.transaction(() => {
      upsert.run(sessionId, serviceInstanceId, parentSessionId, source, observedAt, observedAt)
      if (parentSessionId !== null) {
        this.db.prepare(`
          UPDATE inference_requests
          SET parent_session_id = COALESCE(parent_session_id, ?)
          WHERE session_id = ?
        `).run(parentSessionId, sessionId)
      }
    })
    transaction()
    secureDatabaseFiles(this.databasePath)
  }

  upsertAssistantMessageSnapshot(record: InferenceRequestRecord): void {
    this.upsertInferenceRequest(record)
  }

  upsertInferenceRequest(input: InferenceRequestRecord): void {
    const record = validateRequest(input)
    if (record.sessionId === record.parentSessionId) throw new TypeError("a session cannot be its own parent")

    const sessionFirstSeen = record.startedAt ?? record.observedAt
    const sessionLastSeen = record.completedAt ?? record.observedAt
    const upsertSession = this.db.prepare(`
      INSERT INTO sessions (session_id, service_instance_id, parent_session_id, source, first_seen_at, last_seen_at)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(session_id) DO UPDATE SET
        parent_session_id = COALESCE(excluded.parent_session_id, sessions.parent_session_id),
        source = excluded.source,
        first_seen_at = MIN(sessions.first_seen_at, excluded.first_seen_at),
        last_seen_at = MAX(sessions.last_seen_at, excluded.last_seen_at)
    `)
    const upsertRequest = this.db.prepare(`
      INSERT INTO inference_requests (
        request_id, service_instance_id, session_id, parent_session_id, message_id,
        agent_id, provider_entity_id, model_entity_id, config_version_id,
        agent_name_snapshot, provider_id, model_id, started_at, completed_at, duration_ms,
        status, input_tokens_reported, output_tokens_reported, cache_read_input_tokens,
        cache_write_input_tokens, reasoning_tokens_reported, runtime_reported_cost,
        runtime_reported_currency, runtime_cost_provenance, error_type, provider_status_code,
        error_category, usage_source,
        usage_completeness, raw_usage_schema_version, observed_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(request_id) DO UPDATE SET
        parent_session_id = COALESCE(inference_requests.parent_session_id, excluded.parent_session_id),
        agent_id = COALESCE(inference_requests.agent_id, excluded.agent_id),
        provider_entity_id = COALESCE(inference_requests.provider_entity_id, excluded.provider_entity_id),
        model_entity_id = COALESCE(inference_requests.model_entity_id, excluded.model_entity_id),
        config_version_id = COALESCE(inference_requests.config_version_id, excluded.config_version_id),
        agent_name_snapshot = COALESCE(inference_requests.agent_name_snapshot, excluded.agent_name_snapshot),
        provider_id = COALESCE(inference_requests.provider_id, excluded.provider_id),
        model_id = COALESCE(inference_requests.model_id, excluded.model_id),
        started_at = COALESCE(inference_requests.started_at, excluded.started_at),
        completed_at = CASE
          WHEN excluded.observed_at >= inference_requests.observed_at AND excluded.completed_at IS NOT NULL THEN excluded.completed_at
          ELSE inference_requests.completed_at
        END,
        duration_ms = CASE
          WHEN excluded.observed_at >= inference_requests.observed_at THEN excluded.duration_ms
          ELSE inference_requests.duration_ms
        END,
        status = CASE
          WHEN excluded.status = 'completed' THEN 'completed'
          WHEN inference_requests.status = 'completed' THEN 'completed'
          WHEN excluded.status = 'error' THEN 'error'
          ELSE inference_requests.status
        END,
        input_tokens_reported = CASE
          WHEN excluded.observed_at >= inference_requests.observed_at OR (excluded.status = 'completed' AND inference_requests.status <> 'completed') THEN excluded.input_tokens_reported
          ELSE inference_requests.input_tokens_reported
        END,
        output_tokens_reported = CASE
          WHEN excluded.observed_at >= inference_requests.observed_at OR (excluded.status = 'completed' AND inference_requests.status <> 'completed') THEN excluded.output_tokens_reported
          ELSE inference_requests.output_tokens_reported
        END,
        cache_read_input_tokens = CASE
          WHEN excluded.observed_at >= inference_requests.observed_at OR (excluded.status = 'completed' AND inference_requests.status <> 'completed') THEN excluded.cache_read_input_tokens
          ELSE inference_requests.cache_read_input_tokens
        END,
        cache_write_input_tokens = CASE
          WHEN excluded.observed_at >= inference_requests.observed_at OR (excluded.status = 'completed' AND inference_requests.status <> 'completed') THEN excluded.cache_write_input_tokens
          ELSE inference_requests.cache_write_input_tokens
        END,
        reasoning_tokens_reported = CASE
          WHEN excluded.observed_at >= inference_requests.observed_at OR (excluded.status = 'completed' AND inference_requests.status <> 'completed') THEN excluded.reasoning_tokens_reported
          ELSE inference_requests.reasoning_tokens_reported
        END,
        runtime_reported_cost = CASE
          WHEN excluded.observed_at >= inference_requests.observed_at OR (excluded.status = 'completed' AND inference_requests.status <> 'completed') THEN excluded.runtime_reported_cost
          ELSE inference_requests.runtime_reported_cost
        END,
        runtime_reported_currency = COALESCE(inference_requests.runtime_reported_currency, excluded.runtime_reported_currency),
        runtime_cost_provenance = COALESCE(inference_requests.runtime_cost_provenance, excluded.runtime_cost_provenance),
        error_type = CASE
          WHEN excluded.observed_at >= inference_requests.observed_at OR (excluded.status = 'completed' AND inference_requests.status <> 'completed') THEN excluded.error_type
          ELSE inference_requests.error_type
        END,
        provider_status_code = COALESCE(excluded.provider_status_code, inference_requests.provider_status_code),
        error_category = COALESCE(excluded.error_category, inference_requests.error_category),
        usage_source = inference_requests.usage_source,
        usage_completeness = CASE
          WHEN excluded.observed_at >= inference_requests.observed_at OR (excluded.status = 'completed' AND inference_requests.status <> 'completed') THEN excluded.usage_completeness
          ELSE inference_requests.usage_completeness
        END,
        raw_usage_schema_version = COALESCE(inference_requests.raw_usage_schema_version, excluded.raw_usage_schema_version),
        observed_at = MAX(inference_requests.observed_at, excluded.observed_at)
      WHERE inference_requests.session_id = excluded.session_id
        AND inference_requests.message_id = excluded.message_id
    `)
    const transaction = this.db.transaction(() => {
      const entities = this.discovery.resolveRequestEntities(record)
      upsertSession.run(record.sessionId, record.serviceInstanceId, record.parentSessionId, record.usageSource, sessionFirstSeen, sessionLastSeen)
      const result = upsertRequest.run(
        record.requestId,
        record.serviceInstanceId,
        record.sessionId,
        record.parentSessionId,
        record.messageId,
        entities.agentId,
        entities.providerId,
        entities.modelId,
        entities.configVersionId,
        record.agentNameSnapshot,
        record.rawProviderId,
        record.rawModelId,
        record.startedAt,
        record.completedAt,
        record.durationMs,
        record.status,
        record.inputTokensReported,
        record.outputTokensReported,
        record.cacheReadInputTokens,
        record.cacheWriteInputTokens,
        record.reasoningTokensReported,
        record.runtimeReportedCost,
        record.runtimeReportedCurrency,
        record.runtimeCostProvenance,
        record.errorType,
        record.providerStatusCode,
        record.errorCategory,
        record.usageSource,
        record.usageCompleteness,
        record.rawUsageSchemaVersion,
        record.observedAt,
      )
      if (result.changes === 0) throw new Error("request_id is already assigned to a different session message")
      if (record.status === "error" && record.errorCategory !== null) {
        this.db.prepare(`
          INSERT INTO provider_errors (
            request_id, provider_id, model_id, status_code, category, retryable,
            rate_limit_headers_json, observed_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(request_id) DO UPDATE SET
            provider_id = COALESCE(excluded.provider_id, provider_errors.provider_id),
            model_id = COALESCE(excluded.model_id, provider_errors.model_id),
            status_code = COALESCE(excluded.status_code, provider_errors.status_code),
            category = excluded.category,
            retryable = COALESCE(excluded.retryable, provider_errors.retryable),
            rate_limit_headers_json = CASE
              WHEN excluded.rate_limit_headers_json = '{}' THEN provider_errors.rate_limit_headers_json
              ELSE excluded.rate_limit_headers_json
            END,
            observed_at = MAX(provider_errors.observed_at, excluded.observed_at)
        `).run(
          record.requestId,
          record.rawProviderId,
          record.rawModelId,
          record.providerStatusCode,
          record.errorCategory,
          record.providerStatusCode !== null && (record.providerStatusCode === 429 || record.providerStatusCode >= 500) ? 1 : null,
          JSON.stringify(record.rateLimitHeaders),
          record.observedAt,
        )
      }
      this.db.prepare(`
        UPDATE inference_requests
        SET parent_session_id = (SELECT parent_session_id FROM sessions WHERE session_id = ?)
        WHERE session_id = ? AND parent_session_id IS NULL
      `).run(record.sessionId, record.sessionId)
    })
    transaction()
    secureDatabaseFiles(this.databasePath)
  }

}
