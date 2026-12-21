import { expect, test } from "bun:test"
import {
  addToolMetric,
  boundedName,
  createSessionMetrics,
  payloadBytes,
  summarizeSessionMetrics,
} from "../../lib/telemetry-core"
import telemetry from "../../plugins/harness-telemetry"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

test("telemetry helpers bound names and payload sizes", () => {
  expect(boundedName("mcp__filesystem__read file")).toBe("mcp__filesystem__read_file")
  expect(boundedName("x".repeat(200))).toHaveLength(96)
  expect(payloadBytes({ command: "private command" })).toBeGreaterThan(0)
  expect(payloadBytes("x".repeat(200), 20)).toBe(20)
})

test("session aggregation records counts and byte totals without payload values", () => {
  const metrics = createSessionMetrics()
  addToolMetric(metrics, "shell", "success", 25, 100, 200)
  addToolMetric(metrics, "shell", "error", 50, 300, 0)
  addToolMetric(metrics, "read", "success", 5, 10, 20)
  expect(summarizeSessionMetrics(metrics)).toEqual({
    calls: 3,
    failures: 1,
    duration_ms: 80,
    input_bytes: 410,
    output_bytes: 220,
    tool_counts: { read: 1, shell: 2 },
  })
})

test("telemetry plugin writes metadata only and never persists tool arguments or output", async () => {
  const directory = await mkdtemp(join(tmpdir(), "opencode-telemetry-"))
  const hooks: Record<string, (event: any) => Promise<void>> = {}
  const ctx = {
    tool: { hook: async (name: string, callback: (event: any) => Promise<void>) => { hooks[name] = callback } },
    event: { subscribe: async function* () {} },
  }
  try {
    await telemetry.setup(ctx as any, { directory })
    await hooks["execute.before"]({
      tool: "shell",
      sessionID: "session-secret-id",
      callID: "call-1",
      agent: "coder",
      input: { command: "do not persist this private command" },
    })
    await hooks["execute.after"]({
      tool: "shell",
      sessionID: "session-secret-id",
      callID: "call-1",
      status: "success",
      output: "do not persist this private output",
    })
    const content = await readFile(join(directory, "tool-calls.jsonl"), "utf8")
    expect(content).not.toContain("private command")
    expect(content).not.toContain("private output")
    expect(content).not.toContain("session-secret-id")
    const record = JSON.parse(content.trim())
    expect(record).toMatchObject({
      type: "tool_call",
      agent: "coder",
      tool: "shell",
      status: "success",
      input_bytes: expect.any(Number),
      output_bytes: expect.any(Number),
    })
    expect(record.session).toHaveLength(12)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test("session completion emits one bounded aggregate record", async () => {
  const directory = await mkdtemp(join(tmpdir(), "opencode-telemetry-summary-"))
  const hooks: Record<string, (event: any) => Promise<void>> = {}
  const ctx = {
    tool: { hook: async (name: string, callback: (event: any) => Promise<void>) => { hooks[name] = callback } },
    event: {
      subscribe: async function* () {
        await new Promise((resolve) => setTimeout(resolve, 100))
        yield { type: "session.execution.succeeded", data: { sessionID: "summary-session" } }
      },
    },
  }
  try {
    await telemetry.setup(ctx as any, { directory })
    await hooks["execute.before"]({ tool: "read", sessionID: "summary-session", callID: "call-summary", agent: "explorer", input: { path: "Cargo.toml" } })
    await hooks["execute.after"]({ tool: "read", sessionID: "summary-session", callID: "call-summary", status: "success", output: "package = \"demo\""})
    await new Promise((resolve) => setTimeout(resolve, 150))
    const records = (await readFile(join(directory, "tool-calls.jsonl"), "utf8")).trim().split("\n").map((line) => JSON.parse(line))
    expect(records.map((record) => record.type)).toEqual(["tool_call", "session_summary"])
    expect(records[1]).toMatchObject({ calls: 1, failures: 0, tool_counts: { read: 1 } })
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})
