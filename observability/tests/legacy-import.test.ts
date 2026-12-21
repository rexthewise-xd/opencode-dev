import { expect, test } from "bun:test"
import { chmodSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { UsageDatabase } from "../store/database"
import { importLegacyTelemetry } from "../collector/legacy-import"

test("legacy JSONL import is allowlisted, rotated, and idempotent with spool replay", async () => {
  const root = mkdtempSync(join(tmpdir(), "legacy-usage-import-"))
  chmodSync(root, 0o700)
  const logs = join(root, "telemetry")
  mkdirSync(logs, { mode: 0o700 })
  const database = new UsageDatabase(join(root, "usage.sqlite3"))
  const legacy = {
    type: "tool_call",
    at: "2026-12-11T11:00:00.000Z",
    session: "0123456789ab",
    agent: "dynamic-agent",
    tool: "read_file",
    status: "success",
    duration_ms: 21,
    input_bytes: 12,
    output_bytes: 32,
    prompt: "PRIVATE PROMPT CONTENT",
    output: "PRIVATE TOOL OUTPUT",
  }
  const stableEventId = "a".repeat(64)
  const newerSpool = {
    type: "tool_execution",
    event_id: stableEventId,
    service_instance_id: "b".repeat(64),
    session_id: "c".repeat(64),
    agent_name_snapshot: "dynamic-agent",
    tool_name_snapshot: "write_file",
    status: "error",
    duration_ms: 30,
    input_bytes: 4,
    output_bytes: 0,
    at: "2026-12-11T11:01:00.000Z",
    args: "PRIVATE TOOL INPUT",
  }
  try {
    writeFileSync(join(logs, "tool-calls.jsonl"), [
      JSON.stringify({ ...newerSpool, type: "tool_call", session: "fedcba987654", agent: "dynamic-agent", tool: "write_file" }),
      JSON.stringify(legacy),
      "not valid json",
    ].join("\n") + "\n", { mode: 0o600 })
    writeFileSync(join(logs, "tool-calls.jsonl.1"), JSON.stringify({
      type: "session_summary",
      at: "2026-12-11T11:02:00.000Z",
      session: "0123456789ab",
      calls: 1,
      failures: 0,
      duration_ms: 21,
      input_bytes: 12,
      output_bytes: 32,
      tool_counts: { read_file: 1 },
      summary: "PRIVATE TASK SUMMARY",
    }) + "\n", { mode: 0o600 })

    const first = await importLegacyTelemetry(database, logs)
    expect(first).toMatchObject({ files: 2, accepted: 3, rejected: 1 })
    expect(database.countToolExecutions()).toBe(2)
    expect(database.countSessionToolSummaries()).toBe(1)
    const second = await importLegacyTelemetry(database, logs)
    expect(second.accepted).toBe(3)
    expect(database.countToolExecutions()).toBe(2)
    expect(database.countSessionToolSummaries()).toBe(1)

    database.ingestEvent(newerSpool)
    expect(database.countToolExecutions()).toBe(2)
  } finally {
    database.close()
    rmSync(root, { recursive: true, force: true })
  }
})
