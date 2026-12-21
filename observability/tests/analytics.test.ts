import { expect, test } from "bun:test"
import { chmodSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { UsageDatabase } from "../store/database"

const now = "2026-12-11T12:00:00.000Z"

function inference(overrides: Record<string, unknown> = {}) {
  return {
    type: "inference_request",
    request_id: "request-1",
    service_instance_id: "service-1",
    session_id: "session-1",
    message_id: "message-1",
    agent_name_snapshot: "dynamic-agent",
    raw_provider_id: "provider-dynamic",
    raw_model_id: "model-dynamic",
    started_at: "2026-12-11T11:00:00.000Z",
    completed_at: now,
    duration_ms: 900,
    status: "completed",
    input_tokens_reported: 100,
    output_tokens_reported: 30,
    cache_read_input_tokens: 20,
    cache_write_input_tokens: 5,
    reasoning_tokens_reported: 10,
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

function withDb<T>(run: (db: UsageDatabase) => T): T {
  const root = mkdtempSync(join(tmpdir(), "analytics-test-"))
  chmodSync(root, 0o700)
  const db = new UsageDatabase(join(root, "usage.sqlite3"))
  try { return run(db) } finally {
    db.close()
    rmSync(root, { recursive: true, force: true })
  }
}

test("empty analytics reports no fabricated usage or cost", () => {
  withDb((db) => {
    const overview = db.analytics.overview({ from: "2026-12-11", until: "2026-12-12" })
    expect(overview.requests).toBe(0)
    expect(overview.input_tokens).toBeNull()
    expect(overview.usage_coverage).toBeNull()
    expect(overview.calculated_costs).toEqual([])
    expect(db.analytics.series({ from: "2026-12-11", until: "2026-12-12", granularity: "day" })).toEqual([])
    expect(db.analytics.entities("agent")).toEqual([])
  })
})

test("daily aggregates reconcile raw requests and keep unknown costs separate", () => {
  withDb((db) => {
    db.ingestEvent(inference())
    db.ingestEvent(inference({
      request_id: "request-2",
      session_id: "session-2",
      message_id: "message-2",
      status: "error",
      input_tokens_reported: null,
      output_tokens_reported: null,
      cache_read_input_tokens: null,
      cache_write_input_tokens: null,
      reasoning_tokens_reported: null,
      runtime_reported_cost: null,
      usage_completeness: "missing",
    }))
    db.analytics.rebuildDailyAggregates({ aggregatedAt: now })

    const overview = db.analytics.overview({ from: "2026-12-11", until: "2026-12-12" })
    expect(overview).toMatchObject({ requests: 2, completed_requests: 1, error_requests: 1, input_tokens: 100, input_known_requests: 1 })
    expect(overview.usage_coverage).toBe(0.5)
    expect(db.analytics.series({ from: "2026-12-11", until: "2026-12-12", granularity: "day" })).toEqual([
      expect.objectContaining({ bucket: "2026-12-11", requests: 2, input_tokens: 100, output_tokens: 30 }),
    ])
    expect(db.analytics.entities("agent", { from: "2026-12-11", until: "2026-12-12" })).toEqual([
      expect.objectContaining({ display_name: "dynamic-agent", requests: 2, input_tokens: 100 }),
    ])
    expect(db.analytics.requests({ limit: 1, offset: 0 })).toHaveLength(1)
    expect(db.analytics.tasks()).toHaveLength(2)
  })
})

test("parent task analytics aggregate child requests once and expose direct task totals", () => {
  withDb((db) => {
    db.ingestEvent({
      type: "session_relationship",
      service_instance_id: "service-1",
      session_id: "child-session",
      parent_session_id: "parent-session",
      observed_at: now,
      source: "opencode_session_event",
    })
    db.ingestEvent(inference({
      request_id: "parent-request",
      session_id: "parent-session",
      message_id: "parent-message",
      input_tokens_reported: 10,
      output_tokens_reported: 4,
    }))
    db.ingestEvent(inference({
      request_id: "child-request",
      session_id: "child-session",
      message_id: "child-message",
      input_tokens_reported: 20,
      output_tokens_reported: 6,
    }))
    const tasks = db.analytics.tasks()
    expect(tasks).toHaveLength(1)
    expect(tasks[0]).toMatchObject({ requests: 2, sessions: 2, input_tokens: 30, output_tokens: 10 })
  })
})

test("partial timestamp series and dynamic entity filters match underlying requests", () => {
  withDb((db) => {
    db.ingestEvent(inference({
      request_id: "within-range", session_id: "range-session-1", message_id: "range-message-1",
      started_at: "2026-12-11T10:40:00.000Z", completed_at: "2026-12-11T10:40:01.000Z",
      raw_provider_id: "route-a", raw_model_id: "model-shared",
    }))
    db.ingestEvent(inference({
      request_id: "outside-range", session_id: "range-session-2", message_id: "range-message-2",
      started_at: "2026-12-11T10:10:00.000Z", completed_at: "2026-12-11T10:10:01.000Z",
      raw_provider_id: "route-b", raw_model_id: "model-shared",
    }))
    db.ingestEvent(inference({
      request_id: "other-agent", session_id: "range-session-3", message_id: "range-message-3",
      agent_name_snapshot: "another-agent", raw_provider_id: "route-a", raw_model_id: "model-shared",
    }))
    const partial = db.analytics.series({ from: "2026-12-11T10:30:00.000Z", until: "2026-12-11T11:00:00.000Z", granularity: "day" })
    expect(partial).toEqual([expect.objectContaining({ bucket: "2026-12-11", requests: 1, input_tokens: 100 })])

    const agentId = String(db.listDiscoveredEntities("agent").find((row) => row.raw_id === "dynamic-agent")?.internal_id)
    expect(db.analytics.entities("provider", { agentId })).toEqual([
      expect.objectContaining({ raw_id: "route-a", requests: 1 }),
      expect.objectContaining({ raw_id: "route-b", requests: 1 }),
    ])
    expect(db.analytics.entities("model", { providerId: "route-a", modelId: "model-shared" })).toHaveLength(1)
    expect(db.analytics.tasks({ agentId })).toHaveLength(2)
  })
})
