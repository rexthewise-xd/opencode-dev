import { expect, test } from "bun:test"
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { UsageDatabase } from "../store/database"
import { activeSpoolPath, ingestSpoolOnce } from "../collector/spool-ingester"
import { normalizeOpenCodeEvent } from "../collector/opencode-events"

const observedAt = "2026-12-11T12:00:00.000Z"

function requestEvent() {
  const event = normalizeOpenCodeEvent({
    type: "message.updated",
    properties: {
      info: {
        id: "message-for-ingest",
        sessionID: "session-for-ingest",
        role: "assistant",
        agent: "dynamic-agent",
        providerID: "custom-provider",
        modelID: "model-x",
        time: { created: Date.parse("2026-12-11T11:59:59.000Z"), completed: Date.parse(observedAt) },
        tokens: { input: 3, output: 2, reasoning: 0, cache: { read: 0, write: 0 } },
        cost: 0,
      },
    },
  }, "test-instance", observedAt)
  if (!event || event.type !== "inference_request") throw new Error("expected request fixture")
  return event
}

function withTempDir(run: (root: string) => Promise<void>): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), "usage-spool-ingest-"))
  chmodSync(root, 0o700)
  return run(root).finally(() => rmSync(root, { recursive: true, force: true }))
}

test("spool ingestion seals the active file, persists records and replays idempotently", async () => {
  await withTempDir(async (root) => {
    const spool = join(root, "spool")
    mkdirSync(spool, { mode: 0o700 })
    const active = activeSpoolPath(spool)
    const database = new UsageDatabase(join(root, "usage.sqlite3"))
    writeFileSync(active, `${JSON.stringify(requestEvent())}\n`, { mode: 0o600 })

    const first = await ingestSpoolOnce(database, spool)
    expect(first).toMatchObject({ files: 1, accepted: 1, ignored: 0, rejected: 0 })
    expect(database.countInferenceRequests()).toBe(1)
    expect(readdirSync(spool).some((name) => name.endsWith(".pending.jsonl"))).toBe(false)

    writeFileSync(active, `${JSON.stringify(requestEvent())}\n`, { mode: 0o600 })
    const replay = await ingestSpoolOnce(database, spool)
    expect(replay.accepted).toBe(1)
    expect(database.countInferenceRequests()).toBe(1)
    expect(database.integrityCheck()).toEqual(["ok"])
    database.close()
  })
})

test("failed persistence returns the claimed spool batch for retry", async () => {
  await withTempDir(async (root) => {
    const spool = join(root, "spool")
    mkdirSync(spool, { mode: 0o700 })
    writeFileSync(activeSpoolPath(spool), `${JSON.stringify(requestEvent())}\n`, { mode: 0o600 })
    const unavailable = {
      ingestEvent() { throw new Error("simulated database outage") },
    } as unknown as UsageDatabase

    await expect(ingestSpoolOnce(unavailable, spool)).rejects.toThrow("SQLite rejected an event batch")
    expect(readdirSync(spool).filter((name) => name.endsWith(".pending.jsonl"))).toHaveLength(1)

    const database = new UsageDatabase(join(root, "usage.sqlite3"))
    const recovered = await ingestSpoolOnce(database, spool)
    expect(recovered.accepted).toBe(1)
    expect(database.countInferenceRequests()).toBe(1)
    database.close()
  })
})

test("invalid or oversized spool lines leave only hashed rejection metadata", async () => {
  await withTempDir(async (root) => {
    const spool = join(root, "spool")
    mkdirSync(spool, { mode: 0o700 })
    const database = new UsageDatabase(join(root, "usage.sqlite3"))
    const active = activeSpoolPath(spool)
    writeFileSync(active, `PRIVATE CORRUPT CONTENT\n${"X".repeat(1_100_000)}\n`, { mode: 0o600 })

    const result = await ingestSpoolOnce(database, spool)
    expect(result.rejected).toBe(2)
    const rejected = readFileSync(join(spool, "rejected-events.jsonl"), "utf8")
    expect(rejected).toContain("invalid_json")
    expect(rejected).toContain("line_too_large")
    expect(rejected).not.toContain("PRIVATE CORRUPT CONTENT")
    expect(rejected).not.toContain("XXXXXXXX")
    expect(database.countInferenceRequests()).toBe(0)
    database.close()
  })
})

test("an abandoned processing file is replayed after a collector restart", async () => {
  await withTempDir(async (root) => {
    const spool = join(root, "spool")
    mkdirSync(spool, { mode: 0o700 })
    const database = new UsageDatabase(join(root, "usage.sqlite3"))
    const abandoned = join(spool, "inference-events.processing-123-old.jsonl")
    writeFileSync(abandoned, `${JSON.stringify(requestEvent())}\n`, { mode: 0o600 })

    const result = await ingestSpoolOnce(database, spool)
    expect(result).toMatchObject({ files: 1, accepted: 1 })
    expect(database.countInferenceRequests()).toBe(1)
    database.close()
  })
})
