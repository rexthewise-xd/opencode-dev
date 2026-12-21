import { expect, test } from "bun:test"
import { chmodSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createDashboardHandler } from "../dashboard/server"
import { UsageDatabase } from "../store/database"

async function setup<T>(run: (db: UsageDatabase, handler: ReturnType<typeof createDashboardHandler>) => Promise<T> | T): Promise<T> {
  const root = mkdtempSync(join(tmpdir(), "usage-dashboard-test-"))
  chmodSync(root, 0o700)
  const db = new UsageDatabase(join(root, "usage.sqlite3"))
  try { return await run(db, createDashboardHandler(db, 49376)) }
  finally { db.close(); rmSync(root, { recursive: true, force: true }) }
}

test("dashboard binds response policy and serves dynamic empty data", async () => {
  await setup(async (_db, handler) => {
    const response = await handler(new Request("http://127.0.0.1:49376/api/forecast"))
    expect(response.status).toBe(200)
    expect(response.headers.get("content-security-policy")).toContain("default-src 'self'")
    expect(await response.json()).toMatchObject({ settings: { assumedInputShare: 0.7 }, forecast: { projected: { tokens: { base: null } } } })
    const page = await handler(new Request("http://127.0.0.1:49376/"))
    expect(page.status).toBe(200)
    expect(page.headers.get("content-security-policy")).toContain("object-src 'none'")
    expect(await page.text()).toContain("OpenCode remains the source of truth")
  })
})

test("dashboard rejects cross-origin writes and preserves request fields as safe CSV", async () => {
  await setup(async (db, handler) => {
    const blocked = await handler(new Request("http://127.0.0.1:49376/api/forecast/settings", {
      method: "POST", headers: { origin: "http://evil.invalid", "content-type": "application/json" },
      body: JSON.stringify({ activityChangePercent: 0 }),
    }))
    expect(blocked.status).toBe(400)
    db.ingestEvent({
      type: "inference_request", request_id: "export-1", service_instance_id: "svc", session_id: "session",
      message_id: "message", agent_name_snapshot: null, raw_provider_id: "provider", raw_model_id: "=1+1",
      started_at: "2026-12-11T10:00:00.000Z", completed_at: "2026-12-11T10:00:01.000Z", duration_ms: 1000,
      status: "completed", input_tokens_reported: 4, output_tokens_reported: 2, cache_read_input_tokens: 0,
      cache_write_input_tokens: 0, reasoning_tokens_reported: 0, runtime_reported_cost: null,
      runtime_reported_currency: null, error_type: null, usage_source: "opencode_assistant_message",
      usage_completeness: "complete", raw_usage_schema_version: "opencode-assistant-v2", observed_at: "2026-12-11T10:00:01.000Z",
    })
    const exported = await handler(new Request("http://127.0.0.1:49376/api/export?format=csv"))
    expect(exported.status).toBe(200)
    expect(await exported.text()).toContain("'=1+1")
  })
})

test("large exports fail visibly at the configured row limit", async () => {
  const fake = {
    analytics: {
      requests: ({ offset }: { offset?: number }) => offset === 50_000 ? [{ request_id: "overflow" }] : Array.from({ length: 500 }, (_, index) => ({ request_id: String(index) })),
    },
  }
  const handler = createDashboardHandler(fake as never, 49376)
  const response = await handler(new Request("http://127.0.0.1:49376/api/export?format=json"))
  expect(response.status).toBe(413)
  expect(await response.json()).toMatchObject({ error: expect.stringContaining("50,000 rows") })
})
