import { createHash, randomUUID } from "node:crypto"
import { chmodSync, existsSync, mkdirSync } from "node:fs"
import { dirname, resolve } from "node:path"
import { Database } from "bun:sqlite"
import { applyMigrations, migrationVersions } from "./migrations"
import { AnalyticsRepository } from "./analytics"
import { DiscoveryStore } from "./discovery-store"
import { InferenceStore } from "./inference-store"
import { InsightsRepository } from "./insights"
import { MaintenanceRepository } from "./maintenance"
import { EconomicsStore, type QuotaLimitInput } from "./economics-store"
import { defaultDatabasePath, openPrivateDatabase, secureDatabaseFiles } from "./database-files"
import {
  inferenceEventToRecord, parseDiscoverySnapshot, parseInferenceEvent, parseSessionEvent,
  parseUsageMetadataMissingEvent, sessionSummaryFromEvent, toolExecutionFromEvent,
  type SessionToolSummaryRow, type ToolExecutionRow, type UsageMetadataMissingEvent,
} from "./event-parsers"
import { isRecord } from "./primitives"
import type { PricingVersion } from "../economics/pricing"
import type { InferenceRequestRecord, SessionRelationship } from "../domain/types"

const BUSY_TIMEOUT_MS = 5_000

export class UsageDatabase {
  readonly path: string
  readonly analytics: AnalyticsRepository
  readonly insights: InsightsRepository
  readonly maintenance: MaintenanceRepository
  private readonly db: Database
  private readonly discovery: DiscoveryStore
  private readonly economics: EconomicsStore
  private readonly inference: InferenceStore
  private closed = false

  constructor(path = defaultDatabasePath()) {
    this.path = path === ":memory:" ? path : resolve(path)
    if (this.path !== ":memory:") {
      mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 })
      chmodSync(dirname(this.path), 0o700)
    }

    this.db = openPrivateDatabase(this.path)
    this.db.exec(`PRAGMA foreign_keys = ON; PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}; PRAGMA synchronous = FULL;`)
    if (this.path !== ":memory:") this.db.exec("PRAGMA journal_mode = WAL;")
    applyMigrations(this.db)
    secureDatabaseFiles(this.path)
    this.analytics = new AnalyticsRepository(this.db)
    this.insights = new InsightsRepository(this.db)
    this.maintenance = new MaintenanceRepository(this.db)
    this.discovery = new DiscoveryStore(this.db, this.path)
    this.economics = new EconomicsStore(this.db, this.path)
    this.inference = new InferenceStore(this.db, this.path, this.discovery)
  }

  getMigrationVersions(): number[] {
    this.assertOpen()
    return migrationVersions(this.db)
  }

  journalMode(): string {
    this.assertOpen()
    const row = this.db.prepare("PRAGMA journal_mode").get() as { journal_mode: string }
    return row.journal_mode
  }

  foreignKeysEnabled(): boolean {
    this.assertOpen()
    const row = this.db.prepare("PRAGMA foreign_keys").get() as { foreign_keys: number }
    return row.foreign_keys === 1
  }

  ingestEvent(event: unknown): boolean {
    if (!isRecord(event) || typeof event.type !== "string") return false
    if (event.type === "inference_request") {
      this.upsertAssistantMessageSnapshot(inferenceEventToRecord(parseInferenceEvent(event)))
      return true
    }
    if (event.type === "session_relationship") {
      const relationship = parseSessionEvent(event)
      this.upsertSessionRelationship({
        serviceInstanceId: relationship.service_instance_id,
        sessionId: relationship.session_id,
        parentSessionId: relationship.parent_session_id,
        observedAt: relationship.observed_at,
        source: relationship.source,
      })
      return true
    }
    if (event.type === "usage_metadata_missing") {
      this.upsertUsageMetadataMissing(parseUsageMetadataMissingEvent(event))
      return true
    }
    if (event.type === "discovery_snapshot") {
      this.discovery.persistDiscoverySnapshot(parseDiscoverySnapshot(event))
      return true
    }
    if (event.type === "tool_execution" || event.type === "tool_call") {
      this.upsertToolExecution(toolExecutionFromEvent(event))
      return true
    }
    if (event.type === "session_summary") {
      this.upsertSessionToolSummary(sessionSummaryFromEvent(event))
      return true
    }
    return false
  }

  private upsertToolExecution(row: ToolExecutionRow): void {
    this.assertOpen()
    const result = this.db.prepare(`
      INSERT INTO tool_executions (
        event_id, service_instance_id, session_id, occurred_at, source,
        agent_name_snapshot, tool_name, status, duration_ms, input_bytes, output_bytes
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(event_id) DO UPDATE SET
        service_instance_id = COALESCE(tool_executions.service_instance_id, excluded.service_instance_id),
        session_id = CASE WHEN excluded.source = 'opencode_v2_spool' THEN excluded.session_id ELSE tool_executions.session_id END,
        source = CASE WHEN excluded.source = 'opencode_v2_spool' THEN excluded.source ELSE tool_executions.source END
      WHERE tool_executions.occurred_at = excluded.occurred_at
        AND tool_executions.agent_name_snapshot IS excluded.agent_name_snapshot
        AND tool_executions.tool_name = excluded.tool_name
        AND tool_executions.status = excluded.status
        AND tool_executions.duration_ms IS excluded.duration_ms
        AND tool_executions.input_bytes IS excluded.input_bytes
        AND tool_executions.output_bytes IS excluded.output_bytes
    `).run(
      row.eventId,
      row.serviceInstanceId,
      row.sessionId,
      row.occurredAt,
      row.source,
      row.agentName,
      row.toolName,
      row.status,
      row.durationMs,
      row.inputBytes,
      row.outputBytes,
    )
    if (result.changes === 0) throw new Error("tool event id conflicts with different metadata")
    secureDatabaseFiles(this.path)
  }

  private upsertSessionToolSummary(row: SessionToolSummaryRow): void {
    this.assertOpen()
    this.db.prepare(`
      INSERT INTO session_tool_summaries (
        event_id, session_id, observed_at, calls, failures, duration_ms,
        input_bytes, output_bytes, tool_counts_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(event_id) DO NOTHING
    `).run(
      row.eventId,
      row.sessionId,
      row.observedAt,
      row.calls,
      row.failures,
      row.durationMs,
      row.inputBytes,
      row.outputBytes,
      row.toolCountsJson,
    )
    secureDatabaseFiles(this.path)
  }

  private upsertUsageMetadataMissing(event: UsageMetadataMissingEvent): void {
    this.assertOpen()
    const eventId = createHash("sha256")
      .update("opencode-dev-system-event-v1\0")
      .update(event.type)
      .update("\0")
      .update(event.service_instance_id)
      .update("\0")
      .update(event.session_id)
      .update("\0")
      .update(event.error_type ?? "")
      .update("\0")
      .update(event.observed_at)
      .digest("hex")
    this.db.prepare(`
      INSERT INTO system_events (
        event_id, event_type, service_instance_id, session_id, error_type,
        observed_at, provider_status_code, error_category, rate_limit_headers_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(event_id) DO NOTHING
    `).run(
      eventId,
      event.type,
      event.service_instance_id,
      event.session_id,
      event.error_type,
      event.observed_at,
      event.provider_status_code,
      event.error_category,
      "{}",
    )
    secureDatabaseFiles(this.path)
  }

  upsertSessionRelationship(input: SessionRelationship): void { this.inference.upsertSessionRelationship(input) }

  upsertAssistantMessageSnapshot(record: InferenceRequestRecord): void { this.inference.upsertAssistantMessageSnapshot(record) }

  upsertInferenceRequest(record: InferenceRequestRecord): void { this.inference.upsertInferenceRequest(record) }

  countInferenceRequests(): number {
    this.assertOpen()
    const row = this.db.prepare("SELECT COUNT(*) AS count FROM inference_requests").get() as { count: number }
    return row.count
  }

  countSystemEvents(): number {
    this.assertOpen()
    const row = this.db.prepare("SELECT COUNT(*) AS count FROM system_events").get() as { count: number }
    return row.count
  }

  countProviderErrors(): number {
    this.assertOpen()
    const row = this.db.prepare("SELECT COUNT(*) AS count FROM provider_errors").get() as { count: number }
    return row.count
  }

  getProviderError(requestId: string): Record<string, unknown> | null {
    this.assertOpen()
    const row = this.db.prepare("SELECT * FROM provider_errors WHERE request_id = ?").get(requestId)
    return row ? row as Record<string, unknown> : null
  }

  countToolExecutions(): number {
    this.assertOpen()
    const row = this.db.prepare("SELECT COUNT(*) AS count FROM tool_executions").get() as { count: number }
    return row.count
  }

  countSessionToolSummaries(): number {
    this.assertOpen()
    const row = this.db.prepare("SELECT COUNT(*) AS count FROM session_tool_summaries").get() as { count: number }
    return row.count
  }

  countDiscoveryRuns(): number {
    this.assertOpen()
    const row = this.db.prepare("SELECT COUNT(*) AS count FROM discovery_runs").get() as { count: number }
    return row.count
  }

  addPricingVersion(input: PricingVersion): string { return this.economics.addPricingVersion(input) }

  listPricingVersions(): PricingVersion[] { return this.economics.listPricingVersions() }

  getCostCalculations(requestId: string): Array<Record<string, unknown>> { return this.economics.getCostCalculations(requestId) }

  calculateRequestCosts(input: { from?: string; until?: string; calculatedAt?: string } = {}): number {
    return this.economics.calculateRequestCosts(input)
  }

  addQuotaLimit(input: QuotaLimitInput): string { return this.economics.addQuotaLimit(input) }

  recordQuotaObservation(input: Parameters<EconomicsStore["recordQuotaObservation"]>[0]): void {
    this.economics.recordQuotaObservation(input)
  }

  listQuotaStatus(): Array<Record<string, unknown>> { return this.economics.listQuotaStatus() }

  listDiscoveredEntities(kind?: "agent" | "provider" | "model"): Array<Record<string, unknown>> {
    return this.discovery.listDiscoveredEntities(kind)
  }

  countAgentConfigVersions(agentId: string): number { return this.discovery.countAgentConfigVersions(agentId) }

  listAgentIdentityMap(): Array<Record<string, unknown>> { return this.discovery.listAgentIdentityMap() }

  reconcileEntityIdentity(historicalEntityId: string, currentEntityId: string, reason: string, at?: string): void {
    this.discovery.reconcileEntityIdentity(historicalEntityId, currentEntityId, reason, at)
  }

  getInferenceRequest(requestId: string): Record<string, unknown> | null {
    this.assertOpen()
    const row = this.db.prepare("SELECT * FROM inference_requests WHERE request_id = ?").get(requestId)
    return row ? row as Record<string, unknown> : null
  }

  getSessionRelationship(sessionId: string): Record<string, unknown> | null {
    this.assertOpen()
    const row = this.db.prepare("SELECT * FROM sessions WHERE session_id = ?").get(sessionId)
    return row ? row as Record<string, unknown> : null
  }

  integrityCheck(): string[] {
    this.assertOpen()
    return (this.db.prepare("PRAGMA integrity_check").all() as Array<{ integrity_check: string }>)
      .map((row) => row.integrity_check)
  }

  foreignKeyCheck(): Array<Record<string, unknown>> {
    this.assertOpen()
    return this.db.prepare("PRAGMA foreign_key_check").all() as Array<Record<string, unknown>>
  }

  backup(destination: string): string {
    this.assertOpen()
    if (this.path === ":memory:") throw new Error("backups require a file-backed database")
    const backupPath = resolve(destination)
    if (backupPath === this.path) throw new Error("backup path must differ from the database path")
    if (existsSync(backupPath)) throw new Error("backup destination already exists")
    mkdirSync(dirname(backupPath), { recursive: true, mode: 0o700 })
    chmodSync(dirname(backupPath), 0o700)
    this.db.exec("PRAGMA wal_checkpoint(FULL)")
    this.db.prepare("VACUUM INTO ?").run(backupPath)
    chmodSync(backupPath, 0o600)
    return backupPath
  }

  close(): void {
    if (this.closed) return
    this.db.close()
    this.closed = true
  }

  private assertOpen(): void {
    if (this.closed) throw new Error("database is closed")
  }
}
