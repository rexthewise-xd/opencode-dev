import { expect, test } from "bun:test"
import { chmodSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { UsageDatabase } from "../store/database"

const now = "2026-12-11T12:00:00.000Z"
const taskFingerprint = "a".repeat(64)
const toolsetFingerprint = "b".repeat(64)

async function withDb<T>(run: (db: UsageDatabase) => Promise<T> | T): Promise<T> {
  const root = mkdtempSync(join(tmpdir(), "insights-test-"))
  chmodSync(root, 0o700)
  const db = new UsageDatabase(join(root, "usage.sqlite3"))
  try { return await run(db) } finally { db.close(); rmSync(root, { recursive: true, force: true }) }
}

function inference(requestId: string, providerId: string, modelId: string) {
  return {
    type: "inference_request", request_id: requestId, service_instance_id: "svc", session_id: `session-${requestId}`,
    message_id: `message-${requestId}`, agent_name_snapshot: "planner", raw_provider_id: providerId,
    raw_model_id: modelId, started_at: "2026-12-11T10:00:00.000Z", completed_at: "2026-12-11T10:00:01.000Z",
    duration_ms: 1000, status: "completed", input_tokens_reported: 100, output_tokens_reported: 20,
    cache_read_input_tokens: 0, cache_write_input_tokens: 0, reasoning_tokens_reported: 0,
    runtime_reported_cost: null, runtime_reported_currency: null, error_type: null,
    usage_source: "opencode_assistant_message", usage_completeness: "complete",
    raw_usage_schema_version: "opencode-assistant-v2", observed_at: now,
  }
}

function benchmark(db: UsageDatabase, providerId: string, modelId: string, cost: number, run: number) {
  return db.insights.addBenchmarkResult({
    taskDefinitionKey: "repository-edit-v1", taskFingerprint, toolsetFingerprint,
    providerId, modelId, durationMs: 300, inputTokens: 100, outputTokens: 25,
    calculatedCost: cost, currency: "USD", costSource: "synthetic-fixture", outcome: "success", testPassed: true,
    accepted: true, reviewerScore: 4.8, failureClass: null, source: "synthetic-fixture",
    recordedAt: `2026-12-11T10:0${run}:00.000Z`,
  })
}

test("forecast settings preserve null budgets and disclose scenario assumptions", async () => {
  await withDb((db) => {
    db.insights.saveForecastSettings({
      monthlyTokenBudget: 100_000, monthlyFinancialBudget: null, budgetCurrency: "USD",
      activityChangePercent: 15, assumedInputShare: 0.6, assumedCacheHitRatio: 0.4,
    }, now)
    db.ingestEvent(inference("forecast-1", "provider-a", "model-a"))
    db.analytics.rebuildDailyAggregates({ aggregatedAt: now })
    const result = db.insights.forecast(new Date(now))
    expect(result.assumptions).toMatchObject({ activityChangePercent: 15, assumedInputShare: 0.6, assumedCacheHitRatio: 0.4 })
    expect(result.projected).toMatchObject({ tokenBudget: 100_000, tokens: { base: expect.any(Number) } })
    expect(result.projected.calculatedCosts).toEqual([
      expect.objectContaining({ currency: null, unknown_cost_requests: 1, projected_calculated_cost: null }),
    ])
  })
})

test("recommendations require same task and toolset evidence, known costs, quality, and real workload", async () => {
  await withDb((db) => {
    db.ingestEvent(inference("real-current-use", "provider-current", "model-current"))
    db.analytics.rebuildDailyAggregates({ aggregatedAt: now })
    for (let index = 0; index < 3; index += 1) {
      benchmark(db, "provider-current", "model-current", 0.01, index)
      benchmark(db, "provider-cheaper", "model-cheaper", 0.004, index)
    }
    expect(db.insights.generateRecommendations({
      taskDefinitionKey: "repository-edit-v1", currentProviderId: "provider-current", currentModelId: "model-current", now,
    })).toBe(1)
    expect(db.insights.recommendations()[0]).toMatchObject({
      current_model_id: "model-current", alternative_model_id: "model-cheaper", monthly_requests: 1,
      monthly_savings: 0.006, confidence: "low", status: "advisory",
    })
  })
})

test("recommendations are withheld when the toolset fingerprints differ", async () => {
  await withDb((db) => {
    db.ingestEvent(inference("real-current-use", "provider-current", "model-current"))
    for (let index = 0; index < 3; index += 1) {
      benchmark(db, "provider-current", "model-current", 0.01, index)
      db.insights.addBenchmarkResult({
        taskDefinitionKey: "repository-edit-v1", taskFingerprint, toolsetFingerprint: "c".repeat(64),
        providerId: "provider-cheaper", modelId: "model-cheaper", durationMs: 300, inputTokens: 100,
        outputTokens: 25, calculatedCost: 0.004, currency: "USD", costSource: "synthetic-fixture", outcome: "success", testPassed: true,
        accepted: true, reviewerScore: 4.8, failureClass: null, source: "synthetic-fixture", recordedAt: now,
      })
    }
    expect(db.insights.generateRecommendations({
      taskDefinitionKey: "repository-edit-v1", currentProviderId: "provider-current", currentModelId: "model-current", now,
    })).toBe(0)
  })
})
