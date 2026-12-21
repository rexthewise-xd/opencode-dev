import { createHash, randomUUID } from "node:crypto"
import type { Database } from "bun:sqlite"
import type { DiscoverySnapshotEvent } from "../collector/opencode-events"
import { discoverRuntimeEntities, type DiscoveredEntity } from "../discovery/entities"
import type { InferenceRequestRecord } from "../domain/types"
import { optionalLabel, requiredIdentifier, utcTimestamp } from "./primitives"
import { secureDatabaseFiles } from "./database-files"

export class DiscoveryStore {
  constructor(private readonly db: Database, private readonly databasePath: string) {}

  upsertDiscoveredEntity(entity: DiscoveredEntity): string {
    const current = this.db.prepare(`
      SELECT internal_id, source FROM discovered_entities
      WHERE kind = ? AND source_key = ? AND retired_at IS NULL
    `).get(entity.kind, entity.sourceKey) as { internal_id: string; source: string } | null
    const internalId = current?.internal_id ?? randomUUID()
    this.db.prepare(`
      INSERT INTO discovered_entities (
        internal_id, kind, source, source_key, identity_evidence, raw_id, display_name,
        provider_id, model_id, configured_provider_id, configured_model_id, agent_mode,
        provider_source, availability, context_window, capabilities_json, config_fingerprint,
        first_seen_at, last_seen_at, retired_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)
      ON CONFLICT(internal_id) DO UPDATE SET
        source = CASE WHEN discovered_entities.source = 'configured' THEN 'configured' ELSE excluded.source END,
        identity_evidence = excluded.identity_evidence,
        raw_id = excluded.raw_id,
        display_name = CASE WHEN excluded.source = 'configured' OR discovered_entities.source = 'runtime' THEN excluded.display_name ELSE discovered_entities.display_name END,
        provider_id = COALESCE(excluded.provider_id, discovered_entities.provider_id),
        model_id = COALESCE(excluded.model_id, discovered_entities.model_id),
        configured_provider_id = COALESCE(excluded.configured_provider_id, discovered_entities.configured_provider_id),
        configured_model_id = COALESCE(excluded.configured_model_id, discovered_entities.configured_model_id),
        agent_mode = COALESCE(excluded.agent_mode, discovered_entities.agent_mode),
        provider_source = COALESCE(excluded.provider_source, discovered_entities.provider_source),
        availability = CASE WHEN excluded.source = 'configured' THEN excluded.availability ELSE discovered_entities.availability END,
        context_window = COALESCE(excluded.context_window, discovered_entities.context_window),
        capabilities_json = COALESCE(excluded.capabilities_json, discovered_entities.capabilities_json),
        config_fingerprint = COALESCE(excluded.config_fingerprint, discovered_entities.config_fingerprint),
        first_seen_at = MIN(discovered_entities.first_seen_at, excluded.first_seen_at),
        last_seen_at = MAX(discovered_entities.last_seen_at, excluded.last_seen_at)
    `).run(
      internalId, entity.kind, entity.source, entity.sourceKey, entity.identityEvidence, entity.rawId,
      entity.displayName, entity.providerId, entity.modelId, entity.configuredProviderId,
      entity.configuredModelId, entity.agentMode, entity.providerSource, entity.availability,
      entity.contextWindow, entity.capabilities ? JSON.stringify(entity.capabilities) : null,
      entity.configFingerprint, entity.observedAt, entity.observedAt,
    )

    if (entity.kind === "agent" && entity.source === "configured" && entity.configFingerprint) {
      const configVersionId = createHash("sha256")
        .update("opencode-dev-agent-config-v1\0").update(internalId).update("\0").update(entity.configFingerprint).digest("hex")
      this.db.prepare(`
        INSERT INTO agent_config_versions (
          config_version_id, agent_id, config_fingerprint, display_name,
          configured_provider_id, configured_model_id, agent_mode, observed_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(agent_id, config_fingerprint) DO NOTHING
      `).run(configVersionId, internalId, entity.configFingerprint, entity.displayName,
        entity.configuredProviderId, entity.configuredModelId, entity.agentMode, entity.observedAt)
    }
    return internalId
  }

  persistDiscoverySnapshot(snapshot: DiscoverySnapshotEvent): void {
    const transaction = this.db.transaction(() => {
      const seen = new Set<string>()
      for (const entity of snapshot.entities) seen.add(this.upsertDiscoveredEntity(entity))
      this.db.prepare(`
        INSERT INTO discovery_runs (discovery_run_id, observed_at, complete, entity_count)
        VALUES (?, ?, ?, ?)
      `).run(randomUUID(), snapshot.observed_at, snapshot.complete ? 1 : 0, snapshot.entities.length)
      if (snapshot.complete) {
        const current = this.db.prepare(`
          SELECT internal_id FROM discovered_entities WHERE source = 'configured' AND retired_at IS NULL
        `).all() as Array<{ internal_id: string }>
        const retire = this.db.prepare(`UPDATE discovered_entities SET retired_at = ? WHERE internal_id = ? AND retired_at IS NULL`)
        for (const row of current) if (!seen.has(row.internal_id)) retire.run(snapshot.observed_at, row.internal_id)
      }
    })
    transaction.immediate()
    secureDatabaseFiles(this.databasePath)
  }

  resolveRequestEntities(record: InferenceRequestRecord): {
    agentId: string | null
    providerId: string | null
    modelId: string | null
    configVersionId: string | null
  } {
    let agentId: string | null = null
    let configVersionId: string | null = null
    if (record.agentNameSnapshot) {
      const reconciled = this.db.prepare(`
        SELECT map.current_entity_id AS internal_id
        FROM agent_identity_map map
        JOIN discovered_entities historical ON historical.internal_id = map.historical_entity_id
        WHERE historical.kind = 'agent' AND lower(historical.raw_id) = lower(?)
        ORDER BY historical.last_seen_at DESC LIMIT 1
      `).get(record.agentNameSnapshot) as { internal_id: string } | null
      const configured = this.db.prepare(`
        SELECT internal_id FROM discovered_entities
        WHERE kind = 'agent' AND source = 'configured' AND lower(raw_id) = lower(?) AND retired_at IS NULL
        ORDER BY last_seen_at DESC LIMIT 1
      `).get(record.agentNameSnapshot) as { internal_id: string } | null
      if (reconciled) agentId = reconciled.internal_id
      else if (configured) agentId = configured.internal_id
      else {
        const runtimeAgent = discoverRuntimeEntities({ agentName: record.agentNameSnapshot }, record.observedAt)[0]
        if (runtimeAgent) agentId = this.upsertDiscoveredEntity(runtimeAgent)
      }
      if (agentId) {
        const configVersion = record.startedAt
          ? this.db.prepare(`SELECT config_version_id FROM agent_config_versions WHERE agent_id = ? AND observed_at <= ? ORDER BY observed_at DESC LIMIT 1`).get(agentId, record.startedAt)
          : this.db.prepare(`SELECT config_version_id FROM agent_config_versions WHERE agent_id = ? ORDER BY observed_at DESC LIMIT 1`).get(agentId)
        configVersionId = (configVersion as { config_version_id: string } | null)?.config_version_id ?? null
      }
    }

    const runtime = discoverRuntimeEntities({ providerId: record.rawProviderId, modelId: record.rawModelId }, record.observedAt)
    let providerId: string | null = null
    let modelId: string | null = null
    for (const entity of runtime) {
      const id = this.upsertDiscoveredEntity(entity)
      if (entity.kind === "provider") providerId = id
      if (entity.kind === "model") modelId = id
    }
    return { agentId, providerId, modelId, configVersionId }
  }

  listDiscoveredEntities(kind?: "agent" | "provider" | "model"): Array<Record<string, unknown>> {
    const rows = kind
      ? this.db.prepare("SELECT * FROM discovered_entities WHERE kind = ? ORDER BY display_name, first_seen_at").all(kind)
      : this.db.prepare("SELECT * FROM discovered_entities ORDER BY kind, display_name, first_seen_at").all()
    return rows as Array<Record<string, unknown>>
  }

  countAgentConfigVersions(agentId: string): number {
    const row = this.db.prepare("SELECT COUNT(*) AS count FROM agent_config_versions WHERE agent_id = ?").get(agentId) as { count: number }
    return row.count
  }

  listAgentIdentityMap(): Array<Record<string, unknown>> {
    return this.db.prepare(`
      SELECT map.historical_entity_id, map.current_entity_id, map.reconciled_at, map.reason,
        old.display_name AS historical_name, current.display_name AS current_name
      FROM agent_identity_map map
      JOIN discovered_entities old ON old.internal_id = map.historical_entity_id
      JOIN discovered_entities current ON current.internal_id = map.current_entity_id
      ORDER BY map.reconciled_at DESC
    `).all() as Array<Record<string, unknown>>
  }

  reconcileEntityIdentity(historicalEntityId: string, currentEntityId: string, reason: string, at = new Date().toISOString()): void {
    const oldId = requiredIdentifier(historicalEntityId, "historical_entity_id")
    const newId = requiredIdentifier(currentEntityId, "current_entity_id")
    const boundedReason = optionalLabel(reason, "reason")
    if (!boundedReason) throw new TypeError("reason is required")
    const timestamp = utcTimestamp(at, "reconciled_at")
    const oldEntity = this.db.prepare("SELECT kind FROM discovered_entities WHERE internal_id = ?").get(oldId) as { kind: string } | null
    const newEntity = this.db.prepare("SELECT kind FROM discovered_entities WHERE internal_id = ? AND retired_at IS NULL").get(newId) as { kind: string } | null
    if (!oldEntity || !newEntity || oldEntity.kind !== "agent" || newEntity.kind !== "agent" || oldId === newId) {
      throw new TypeError("identity reconciliation requires distinct historical and current agents")
    }
    if (!/^[A-Za-z0-9_.:-]{1,96}$/.test(boundedReason)) throw new TypeError("reason must be a short metadata label")
    this.db.prepare(`
      INSERT INTO agent_identity_map (historical_entity_id, current_entity_id, reconciled_at, reason)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(historical_entity_id) DO UPDATE SET current_entity_id = excluded.current_entity_id,
        reconciled_at = excluded.reconciled_at, reason = excluded.reason
    `).run(oldId, newId, timestamp, boundedReason)
  }
}
