import { expect, test } from "bun:test"
import { chmodSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { UsageDatabase } from "../store/database"

test("raw retention prunes detail after aggregating historical usage", () => {
  const root = mkdtempSync(join(tmpdir(), "usage-retention-test-"))
  chmodSync(root, 0o700)
  const db = new UsageDatabase(join(root, "usage.sqlite3"))
  try {
    db.ingestEvent({
      type: "inference_request", request_id: "old-request", service_instance_id: "svc", session_id: "old-session",
      message_id: "old-message", agent_name_snapshot: "retired-agent", raw_provider_id: "old-provider", raw_model_id: "old-model",
      started_at: "2024-01-02T10:00:00.000Z", completed_at: "2024-01-02T10:00:01.000Z", duration_ms: 1000,
      status: "completed", input_tokens_reported: 70, output_tokens_reported: 20, cache_read_input_tokens: 5,
      cache_write_input_tokens: 0, reasoning_tokens_reported: 0, runtime_reported_cost: null,
      runtime_reported_currency: null, error_type: null, usage_source: "opencode_assistant_message",
      usage_completeness: "complete", raw_usage_schema_version: "opencode-assistant-v2", observed_at: "2024-01-02T10:00:01.000Z",
    })
    db.analytics.rebuildDailyAggregates()
    expect(db.maintenance.pruneRawData({ now: new Date("2026-12-11T00:00:00.000Z"), inferenceDays: 395 })).toMatchObject({ inferenceRequests: 1 })
    expect(db.countInferenceRequests()).toBe(0)
    expect(db.analytics.series({ from: "2024-01-02", until: "2024-01-03", granularity: "day" })).toEqual([
      expect.objectContaining({ bucket: "2024-01-02", requests: 1, input_tokens: 70, output_tokens: 20 }),
    ])
  } finally {
    db.close()
    rmSync(root, { recursive: true, force: true })
  }
})
