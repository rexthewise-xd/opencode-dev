import { expect, test } from "bun:test"
import { chmodSync, mkdtempSync, rmSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { UsageDatabase } from "../store/database"

const now = "2026-12-11T10:00:00.000Z"

function inferenceEvent(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    type: "inference_request",
    request_id: "request-hash-01",
    service_instance_id: "service-instance-01",
    session_id: "session-hash-01",
    message_id: "message-hash-01",
    agent_name_snapshot: "agent-snapshot",
    raw_provider_id: "provider-raw-id",
    raw_model_id: "model-raw-id",
    started_at: "2026-12-11T09:59:58.000Z",
    completed_at: now,
    duration_ms: 2_000,
    status: "completed",
    input_tokens_reported: 20,
    output_tokens_reported: 5,
    cache_read_input_tokens: 7,
    cache_write_input_tokens: 0,
    reasoning_tokens_reported: 1,
    runtime_reported_cost: 0.002,
    runtime_reported_currency: null,
    error_type: null,
    usage_source: "opencode_assistant_message",
    usage_completeness: "complete",
    raw_usage_schema_version: "opencode-assistant-v2",
    observed_at: now,
    ...overrides,
  }
}

function sessionEvent(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    type: "session_relationship",
    service_instance_id: "service-instance-01",
    session_id: "session-hash-01",
    parent_session_id: null,
    observed_at: now,
    source: "opencode_session_event",
    ...overrides,
  }
}

async function withTempDir<T>(run: (directory: string) => Promise<T> | T): Promise<T> {
  const directory = mkdtempSync(join(tmpdir(), "usage-store-test-"))
  chmodSync(directory, 0o700)
  try {
    return await run(directory)
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}

test("database migrations are transactional, idempotent, and enable WAL and foreign keys", async () => {
  await withTempDir((directory) => {
    const path = join(directory, "usage.sqlite3")
    const first = new UsageDatabase(path)
    expect(first.getMigrationVersions()).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9])
    expect(first.journalMode()).toBe("wal")
    expect(first.foreignKeysEnabled()).toBe(true)
    first.close()

    const reopened = new UsageDatabase(path)
    expect(reopened.getMigrationVersions()).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9])
    expect(reopened.integrityCheck()).toEqual(["ok"])
    expect(reopened.foreignKeyCheck()).toEqual([])
    reopened.close()
  })
})

test("inference event ingestion is idempotent and null usage remains unknown", async () => {
  await withTempDir((directory) => {
    const db = new UsageDatabase(join(directory, "usage.sqlite3"))
    expect(db.ingestEvent(inferenceEvent({
      request_id: "missing-request",
      session_id: "missing-session",
      message_id: "missing-message",
      input_tokens_reported: null,
      output_tokens_reported: null,
      cache_read_input_tokens: null,
      cache_write_input_tokens: null,
      reasoning_tokens_reported: null,
      runtime_reported_cost: null,
      usage_completeness: "missing",
      prompt: "this must never be persisted",
    }))).toBe(true)
    expect(db.ingestEvent(inferenceEvent({
      request_id: "missing-request",
      session_id: "missing-session",
      message_id: "missing-message",
      input_tokens_reported: null,
      output_tokens_reported: null,
      cache_read_input_tokens: null,
      cache_write_input_tokens: null,
      reasoning_tokens_reported: null,
      runtime_reported_cost: null,
      usage_completeness: "missing",
    }))).toBe(true)

    expect(db.countInferenceRequests()).toBe(1)
    const row = db.getInferenceRequest("missing-request")
    expect(row).not.toBeNull()
    expect(row?.input_tokens_reported).toBeNull()
    expect(row?.output_tokens_reported).toBeNull()
    expect(row?.cache_read_input_tokens).toBeNull()
    expect(row?.cache_write_input_tokens).toBeNull()
    expect(row?.reasoning_tokens_reported).toBeNull()
    expect(row?.runtime_reported_cost).toBeNull()
    expect(row?.usage_completeness).toBe("missing")
    expect(JSON.stringify(row)).not.toContain("this must never be persisted")
    db.close()
  })
})

test("duplicate service observations reconcile missing fields without double counting", async () => {
  await withTempDir((directory) => {
    const db = new UsageDatabase(join(directory, "usage.sqlite3"))
    db.ingestEvent(inferenceEvent({
      input_tokens_reported: null,
      output_tokens_reported: null,
      cache_read_input_tokens: null,
      cache_write_input_tokens: null,
      reasoning_tokens_reported: null,
      runtime_reported_cost: null,
      usage_completeness: "missing",
    }))
    db.ingestEvent(inferenceEvent({
      service_instance_id: "another-service-instance",
      input_tokens_reported: 0,
      output_tokens_reported: 4,
      usage_completeness: "partial",
      observed_at: "2026-12-11T10:01:00.000Z",
    }))

    expect(db.countInferenceRequests()).toBe(1)
    const row = db.getInferenceRequest("request-hash-01")
    expect(row?.input_tokens_reported).toBe(0)
    expect(row?.output_tokens_reported).toBe(4)
    expect(row?.usage_completeness).toBe("partial")
    expect(row?.service_instance_id).toBe("service-instance-01")
    expect(row?.observed_at).toBe("2026-12-11T10:01:00.000Z")
    db.close()
  })
})

test("session relationship events can arrive later and link parent sessions", async () => {
  await withTempDir((directory) => {
    const db = new UsageDatabase(join(directory, "usage.sqlite3"))
    db.ingestEvent(inferenceEvent())
    db.ingestEvent(sessionEvent({ parent_session_id: "parent-session-hash" }))

    db.ingestEvent(sessionEvent({
      session_id: "session-before-request",
      parent_session_id: "parent-before-request",
    }))
    db.ingestEvent(inferenceEvent({
      request_id: "request-after-session",
      session_id: "session-before-request",
      message_id: "message-after-session",
    }))

    expect(db.getSessionRelationship("session-hash-01")?.parent_session_id).toBe("parent-session-hash")
    expect(db.getInferenceRequest("request-hash-01")?.parent_session_id).toBe("parent-session-hash")
    expect(db.getInferenceRequest("request-after-session")?.parent_session_id).toBe("parent-before-request")
    expect(db.integrityCheck()).toEqual(["ok"])
    expect(db.foreignKeyCheck()).toEqual([])
    db.close()
  })
})

test("missing-usage system events are sanitized, idempotent and excluded from request counts", async () => {
  await withTempDir((directory) => {
    const db = new UsageDatabase(join(directory, "usage.sqlite3"))
    const event = {
      type: "usage_metadata_missing",
      service_instance_id: "service-instance-01",
      session_id: "session-hash-01",
      observed_at: now,
      error_type: "ProviderAuthError",
      source: "opencode_session_error",
      error: "this raw error text must not be stored",
    }
    expect(db.ingestEvent(event)).toBe(true)
    expect(db.ingestEvent(event)).toBe(true)
    expect(db.countSystemEvents()).toBe(1)
    expect(db.countInferenceRequests()).toBe(0)
    db.close()
  })
})

test("provider rate-limit errors retain only classified status and allowlisted headers", async () => {
  await withTempDir((directory) => {
    const db = new UsageDatabase(join(directory, "usage.sqlite3"))
    db.ingestEvent(inferenceEvent({
      request_id: "rate-limited-request",
      session_id: "rate-limited-session",
      message_id: "rate-limited-message",
      status: "error",
      provider_status_code: 429,
      error_category: "rate_limit",
      rate_limit_headers: {
        "x-ratelimit-remaining-tokens": "5",
        "retry-after": "30",
      },
      authorization: "PRIVATE HEADER",
      response_body: "PRIVATE PROVIDER ERROR",
    }))
    expect(db.countProviderErrors()).toBe(1)
    const error = db.getProviderError("rate-limited-request")
    expect(error?.status_code).toBe(429)
    expect(error?.category).toBe("rate_limit")
    expect(error?.rate_limit_headers_json).toBe(JSON.stringify({
      "x-ratelimit-remaining-tokens": "5",
      "retry-after": "30",
    }))
    expect(JSON.stringify(error)).not.toContain("PRIVATE")
    db.close()
  })
})

test("separate processes can write concurrently and records survive reopen", async () => {
  await withTempDir(async (directory) => {
    const path = join(directory, "usage.sqlite3")
    const initial = new UsageDatabase(path)
    initial.close()
    const moduleUrl = pathToFileURL(resolve(import.meta.dir, "../store/database.ts")).href
    const script = `
      import { UsageDatabase } from ${JSON.stringify(moduleUrl)}
      const db = new UsageDatabase(process.env.OBS_DB)
      const worker = process.env.OBS_WORKER
      for (let index = 0; index < 24; index += 1) {
        const session = worker + "-session-" + index
        const message = worker + "-message-" + index
        db.ingestEvent({
          type: "inference_request", request_id: worker + "-request-" + index,
          service_instance_id: worker, session_id: session, message_id: message,
          agent_name_snapshot: null, raw_provider_id: null, raw_model_id: null,
          started_at: null, completed_at: null, duration_ms: null, status: "incomplete",
          input_tokens_reported: null, output_tokens_reported: null,
          cache_read_input_tokens: null, cache_write_input_tokens: null,
          reasoning_tokens_reported: null, runtime_reported_cost: null,
          runtime_reported_currency: null, error_type: null,
          usage_source: "opencode_assistant_message", usage_completeness: "missing",
          raw_usage_schema_version: "opencode-assistant-v2", observed_at: "2026-12-11T10:00:00.000Z"
        })
      }
      db.close()
    `
    const startWriter = (worker: string) => Bun.spawn([process.execPath, "-e", script], {
      env: { ...process.env, OBS_DB: path, OBS_WORKER: worker },
      stdout: "pipe",
      stderr: "pipe",
    })
    const writerA = startWriter("worker-a")
    const writerB = startWriter("worker-b")
    const [exitA, exitB] = await Promise.all([writerA.exited, writerB.exited])
    if (exitA !== 0 || exitB !== 0) {
      const [errorA, errorB] = await Promise.all([writerA.stderr.text(), writerB.stderr.text()])
      throw new Error(`SQLite concurrent writer failed: ${errorA}${errorB}`)
    }

    const reopened = new UsageDatabase(path)
    expect(reopened.countInferenceRequests()).toBe(48)
    expect(reopened.integrityCheck()).toEqual(["ok"])
    reopened.close()
  })
})

test("database files and backups use restrictive permissions", async () => {
  await withTempDir((directory) => {
    const path = join(directory, "usage.sqlite3")
    const backupPath = join(directory, "backup", "usage-backup.sqlite3")
    const db = new UsageDatabase(path)
    db.ingestEvent(inferenceEvent())
    expect(statSync(directory).mode & 0o777).toBe(0o700)
    expect(statSync(path).mode & 0o777).toBe(0o600)

    expect(db.backup(backupPath)).toBe(backupPath)
    expect(statSync(join(directory, "backup")).mode & 0o777).toBe(0o700)
    expect(statSync(backupPath).mode & 0o777).toBe(0o600)
    const restored = new UsageDatabase(backupPath)
    expect(restored.countInferenceRequests()).toBe(1)
    restored.close()
    db.close()
  })
})

function discoveredEntity(overrides: Record<string, unknown> = {}) {
  return {
    kind: "agent",
    source: "configured",
    sourceKey: JSON.stringify(["agent", "stable-source-file"]),
    identityEvidence: "stable_source_key",
    rawId: "agent-before",
    displayName: "agent-before",
    providerId: null,
    modelId: null,
    configuredProviderId: "provider-a",
    configuredModelId: "configured-default",
    agentMode: "subagent",
    providerSource: null,
    availability: "unknown",
    contextWindow: null,
    capabilities: null,
    configFingerprint: "a".repeat(64),
    observedAt: now,
    ...overrides,
  }
}

test("dynamic discovery keeps config history and attributes actual runtime model separately", async () => {
  await withTempDir((directory) => {
    const db = new UsageDatabase(join(directory, "usage.sqlite3"))
    const provider = {
      ...discoveredEntity(),
      kind: "provider",
      sourceKey: JSON.stringify(["provider", "provider-a"]),
      identityEvidence: "stable_source_key",
      rawId: "provider-a",
      displayName: "Provider A",
      providerId: "provider-a",
      configuredProviderId: null,
      configuredModelId: null,
      agentMode: null,
      providerSource: "custom",
      availability: "available",
      configFingerprint: null,
    }
    const configuredModel = {
      ...provider,
      kind: "model",
      sourceKey: JSON.stringify(["model", "provider-a", "configured-default"]),
      identityEvidence: "provider_model_id",
      rawId: "configured-default",
      displayName: "Configured Default",
      modelId: "configured-default",
      providerId: "provider-a",
      availability: "available",
      configFingerprint: null,
    }
    const configuredAt = "2026-12-11T09:00:00.000Z"
    db.ingestEvent({
      type: "discovery_snapshot",
      observed_at: configuredAt,
      complete: true,
      entities: [
        discoveredEntity({ observedAt: configuredAt }),
        { ...provider, observedAt: configuredAt },
        { ...configuredModel, observedAt: configuredAt },
      ],
    })
    const agentBefore = db.listDiscoveredEntities("agent")[0]
    expect(agentBefore?.display_name).toBe("agent-before")
    const agentId = agentBefore?.internal_id as string
    expect(db.countAgentConfigVersions(agentId)).toBe(1)

    db.ingestEvent(inferenceEvent({
      request_id: "actual-model-request",
      session_id: "actual-model-session",
      message_id: "actual-model-message",
      agent_name_snapshot: "agent-before",
      raw_provider_id: "provider-a",
      raw_model_id: "actual-runtime-model",
      started_at: "2026-12-11T09:30:00.000Z",
      completed_at: "2026-12-11T09:30:02.000Z",
    }))
    const request = db.getInferenceRequest("actual-model-request")
    expect(request?.agent_id).toBe(agentId)
    expect(request?.config_version_id).toBeString()
    expect(request?.model_id).toBe("actual-runtime-model")
    expect(request?.model_entity_id).toBeString()
    const actualModel = db.listDiscoveredEntities("model").find((entity) => entity.raw_id === "actual-runtime-model")
    expect(actualModel?.source).toBe("runtime")

    db.ingestEvent({
      type: "discovery_snapshot",
      observed_at: "2026-12-11T10:00:00.000Z",
      complete: true,
      entities: [
        discoveredEntity({
          rawId: "agent-after",
          displayName: "agent-after",
          configFingerprint: "b".repeat(64),
          observedAt: "2026-12-11T10:00:00.000Z",
        }),
        { ...provider, observedAt: "2026-12-11T10:00:00.000Z" },
        { ...configuredModel, observedAt: "2026-12-11T10:00:00.000Z" },
      ],
    })
    const agentAfter = db.listDiscoveredEntities("agent").find((entity) => entity.retired_at === null)
    expect(agentAfter?.internal_id).toBe(agentId)
    expect(agentAfter?.display_name).toBe("agent-after")
    expect(db.countAgentConfigVersions(agentId)).toBe(2)
    db.close()
  })
})

test("incomplete discovery does not retire missing configured entities and retired IDs are never revived", async () => {
  await withTempDir((directory) => {
    const db = new UsageDatabase(join(directory, "usage.sqlite3"))
    db.ingestEvent({ type: "discovery_snapshot", observed_at: now, complete: true, entities: [discoveredEntity()] })
    const original = db.listDiscoveredEntities("agent")[0]
    db.ingestEvent({
      type: "discovery_snapshot",
      observed_at: "2026-12-11T11:00:00.000Z",
      complete: false,
      entities: [],
    })
    expect(db.listDiscoveredEntities("agent")[0]?.retired_at).toBeNull()
    db.ingestEvent({
      type: "discovery_snapshot",
      observed_at: "2026-12-11T12:00:00.000Z",
      complete: true,
      entities: [],
    })
    db.ingestEvent({
      type: "discovery_snapshot",
      observed_at: "2026-12-11T13:00:00.000Z",
      complete: true,
      entities: [discoveredEntity({ observedAt: "2026-12-11T13:00:00.000Z" })],
    })
    const identities = db.listDiscoveredEntities("agent")
    expect(identities).toHaveLength(2)
    expect(identities.find((entity) => entity.retired_at === null)?.internal_id).not.toBe(original?.internal_id)
    db.close()
  })
})
