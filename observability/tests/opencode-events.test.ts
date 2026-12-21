import { expect, test } from "bun:test"
import { stat, readFile, mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import telemetry from "../../plugins/harness-telemetry"
import { JsonlSpool, normalizeOpenCodeEvent, openCodeStepContext } from "../collector/opencode-events"
import { UsageDatabase } from "../store/database"

const observedAt = "2026-12-11T12:00:00.000Z"
const serviceID = "service-instance-test"

function assistantMessage(overrides: Record<string, unknown> = {}) {
  return {
    id: "message-private-id",
    sessionID: "session-private-id",
    role: "assistant",
    parentID: "parent-message-id",
    providerID: "provider/custom",
    modelID: "model:custom-1",
    agent: "a dynamically configured agent",
    time: { created: Date.parse("2026-12-11T11:59:58.000Z"), completed: Date.parse("2026-12-11T12:00:00.000Z") },
    cost: 0.0125,
    tokens: { input: 100, output: 25, reasoning: 5, cache: { read: 40, write: 3 } },
    structured: "PRIVATE STRUCTURED OUTPUT",
    path: { cwd: "/private/worktree", root: "/private" },
    ...overrides,
  }
}

test("normalizes assistant inference metadata without persisting content or filesystem paths", () => {
  const result = normalizeOpenCodeEvent({
    type: "message.updated",
    properties: { sessionID: "session-private-id", info: assistantMessage() },
    prompt: "PRIVATE PROMPT",
  }, serviceID, observedAt)

  expect(result).toMatchObject({
    type: "inference_request",
    service_instance_id: serviceID,
    agent_name_snapshot: "a dynamically configured agent",
    raw_provider_id: "provider/custom",
    raw_model_id: "model:custom-1",
    status: "completed",
    started_at: "2026-12-11T11:59:58.000Z",
    completed_at: observedAt,
    duration_ms: 2000,
    input_tokens_reported: 100,
    output_tokens_reported: 25,
    cache_read_input_tokens: 40,
    cache_write_input_tokens: 3,
    reasoning_tokens_reported: 5,
    runtime_reported_cost: 0.0125,
    runtime_reported_currency: null,
    usage_completeness: "complete",
  })
  if (!result || result.type !== "inference_request") throw new Error("expected inference record")
  expect(result.session_id).not.toBe("session-private-id")
  expect(result.message_id).not.toBe("message-private-id")
  expect(result.request_id).toHaveLength(64)
  expect(JSON.stringify(result)).not.toContain("PRIVATE")
  expect(JSON.stringify(result)).not.toContain("/private")
  expect(JSON.stringify(result)).not.toContain("parent-message-id")
})

test("normalizes the observed v2.5 session.step.ended event separately from tool events", () => {
  const result = normalizeOpenCodeEvent({
    id: "event-id",
    type: "session.step.ended",
    created: Date.parse("2026-12-12T04:11:50.000Z"),
    data: {
      sessionID: "real-session-id",
      assistantMessageID: "real-assistant-message-id",
      tokens: { input: 1636, output: 3, reasoning: 46, cache: { read: 4224, write: 0 } },
      cost: 0,
      finish: "stop",
      snapshot: "PRIVATE SNAPSHOT ID",
      files: ["PRIVATE PATH"],
    },
  }, "service-instance-test", "2026-12-12T04:11:50.000Z", {
    agentName: "observed-agent",
    providerId: "free-provider",
    modelId: "free-model",
    startedAt: "2026-12-12T04:11:49.500Z",
  })
  expect(result).toMatchObject({
    type: "inference_request",
    usage_source: "opencode_step_ended",
    raw_usage_schema_version: "opencode-step-event-v2",
    agent_name_snapshot: "observed-agent",
    raw_provider_id: "free-provider",
    raw_model_id: "free-model",
    input_tokens_reported: 1636,
    output_tokens_reported: 3,
    reasoning_tokens_reported: 46,
    cache_read_input_tokens: 4224,
    cache_write_input_tokens: 0,
    duration_ms: 500,
    runtime_reported_currency: null,
    status: "completed",
  })
  expect(JSON.stringify(result)).not.toContain("PRIVATE")
  expect(normalizeOpenCodeEvent({ type: "tool.execute", data: {} }, "service-instance-test")).toBeNull()
})

test("uses the public v2 step lifecycle fields to attribute actual model, agent, request, and token usage", () => {
  const started = {
    id: "event-start",
    type: "session.next.step.started",
    location: { directory: "/private/project" },
    data: {
      timestamp: Date.parse("2026-12-12T04:10:00.000Z"),
      sessionID: "actual-session-id",
      assistantMessageID: "actual-message-id",
      agent: "runtime-discovered-agent",
      model: { providerID: "dynamic-provider", id: "actual-model-id" },
      snapshot: "PRIVATE SNAPSHOT",
    },
  }
  const context = openCodeStepContext(started)
  const ended = {
    id: "event-ended",
    type: "session.next.step.ended",
    data: {
      timestamp: Date.parse("2026-12-12T04:10:02.500Z"),
      sessionID: "actual-session-id",
      assistantMessageID: "actual-message-id",
      finish: "stop",
      cost: 0,
      tokens: { input: 1636, output: 3, reasoning: 22, cache: { read: 4224, write: 0 } },
    },
  }
  const result = normalizeOpenCodeEvent(ended, serviceID, observedAt, context ?? undefined)
  expect(context).toEqual({
    agentName: "runtime-discovered-agent",
    providerId: "dynamic-provider",
    modelId: "actual-model-id",
    startedAt: "2026-12-12T04:10:00.000Z",
  })
  expect(result).toMatchObject({
    type: "inference_request",
    usage_source: "opencode_step_ended",
    raw_usage_schema_version: "opencode-step-event-v2",
    agent_name_snapshot: "runtime-discovered-agent",
    raw_provider_id: "dynamic-provider",
    raw_model_id: "actual-model-id",
    input_tokens_reported: 1636,
    output_tokens_reported: 3,
    reasoning_tokens_reported: 22,
    cache_read_input_tokens: 4224,
    cache_write_input_tokens: 0,
    started_at: "2026-12-12T04:10:00.000Z",
    completed_at: "2026-12-12T04:10:02.500Z",
    duration_ms: 2500,
    status: "completed",
    runtime_reported_cost: 0,
    runtime_reported_currency: null,
  })
  if (!result || result.type !== "inference_request") throw new Error("expected inference record")
  expect(result.session_id).not.toBe("actual-session-id")
  expect(result.message_id).not.toBe("actual-message-id")
  expect(JSON.stringify(result)).not.toContain("PRIVATE SNAPSHOT")
  expect(JSON.stringify(result)).not.toContain("/private")
})

test("captures failed step status without inventing usage and reads v2 session parent data", () => {
  const failed = normalizeOpenCodeEvent({
    type: "session.next.step.failed",
    data: {
      timestamp: Date.parse("2026-12-12T04:10:03.000Z"),
      sessionID: "failed-session",
      assistantMessageID: "failed-message",
      error: { name: "ProviderError", message: "PRIVATE ERROR", data: { statusCode: 429 } },
    },
  }, serviceID, observedAt, {
    agentName: "observed-agent", providerId: "observed-provider", modelId: "observed-model",
    startedAt: "2026-12-12T04:10:00.000Z",
  })
  expect(failed).toMatchObject({
    type: "inference_request",
    status: "error",
    usage_source: "opencode_step_failed",
    input_tokens_reported: null,
    output_tokens_reported: null,
    cache_read_input_tokens: null,
    cache_write_input_tokens: null,
    reasoning_tokens_reported: null,
    usage_completeness: "missing",
    duration_ms: 3000,
    provider_status_code: 429,
    error_category: "rate_limit",
  })
  expect(JSON.stringify(failed)).not.toContain("PRIVATE ERROR")

  const relationship = normalizeOpenCodeEvent({
    type: "session.created",
    location: { directory: "/private/project" },
    data: { sessionID: "child-session", info: { id: "child-session", parentID: "parent-session", title: "PRIVATE TITLE" } },
  }, serviceID, observedAt)
  expect(relationship).toMatchObject({ type: "session_relationship" })
  expect(JSON.stringify(relationship)).not.toContain("PRIVATE")
})

test("missing token fields remain null and failed messages store only error type", () => {
  const result = normalizeOpenCodeEvent({
    type: "message.updated",
    properties: {
      sessionID: "session-id",
      info: assistantMessage({
        id: "failed-message",
        time: { created: Date.parse("2026-12-11T11:59:58.000Z") },
        tokens: { input: 9, output: undefined, reasoning: 2, cache: { read: 0 } },
        cost: undefined,
        error: { name: "ProviderAuthError", message: "PRIVATE ERROR DETAIL" },
      }),
    },
  }, serviceID, observedAt)

  expect(result).toMatchObject({
    type: "inference_request",
    status: "error",
    input_tokens_reported: 9,
    output_tokens_reported: null,
    cache_read_input_tokens: 0,
    cache_write_input_tokens: null,
    reasoning_tokens_reported: 2,
    runtime_reported_cost: null,
    usage_completeness: "partial",
    error_type: "ProviderAuthError",
  })
  expect(JSON.stringify(result)).not.toContain("PRIVATE ERROR DETAIL")
})

test("incomplete messages with default zero counters remain unknown instead of zero usage", () => {
  const result = normalizeOpenCodeEvent({
    type: "message.updated",
    properties: {
      info: assistantMessage({
        id: "incomplete-message",
        time: { created: Date.parse("2026-12-11T11:59:58.000Z") },
        tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        cost: 0,
      }),
    },
  }, serviceID, observedAt)

  expect(result).toMatchObject({
    type: "inference_request",
    status: "incomplete",
    input_tokens_reported: null,
    output_tokens_reported: null,
    cache_read_input_tokens: null,
    cache_write_input_tokens: null,
    reasoning_tokens_reported: null,
    runtime_reported_cost: null,
    usage_completeness: "missing",
  })
})

test("completed messages with only default zero counters remain unknown usage", () => {
  const result = normalizeOpenCodeEvent({
    type: "message.updated",
    properties: {
      info: assistantMessage({
        id: "zero-usage-message",
        tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        cost: 0,
      }),
    },
  }, serviceID, observedAt)

  expect(result).toMatchObject({
    type: "inference_request",
    status: "completed",
    input_tokens_reported: null,
    output_tokens_reported: null,
    cache_read_input_tokens: null,
    cache_write_input_tokens: null,
    reasoning_tokens_reported: null,
    runtime_reported_cost: null,
    usage_completeness: "missing",
  })
})

test("session relationship keeps parent session identity distinct from assistant parent message", () => {
  const result = normalizeOpenCodeEvent({
    type: "session.created",
    properties: { info: { id: "child-session", parentID: "parent-session", title: "PRIVATE TASK TITLE" } },
  }, serviceID, observedAt)

  expect(result).toMatchObject({
    type: "session_relationship",
    service_instance_id: serviceID,
    source: "opencode_session_event",
    observed_at: observedAt,
  })
  if (!result || result.type !== "session_relationship") throw new Error("expected relationship record")
  expect(result.session_id).not.toBe("child-session")
  expect(result.parent_session_id).not.toBe("parent-session")
  expect(JSON.stringify(result)).not.toContain("PRIVATE TASK TITLE")
})

test("session errors create a session-level missing-usage observation without request attribution", () => {
  const result = normalizeOpenCodeEvent({
    type: "session.error",
    properties: {
      sessionID: "failed-session",
      error: { name: "ProviderAuthError", message: "PRIVATE AUTH DETAIL", headers: { authorization: "PRIVATE TOKEN" } },
    },
  }, serviceID, observedAt)

  expect(result).toMatchObject({
    type: "usage_metadata_missing",
    service_instance_id: serviceID,
    observed_at: observedAt,
    error_type: "ProviderAuthError",
    source: "opencode_session_error",
  })
  if (!result || result.type !== "usage_metadata_missing") throw new Error("expected session error observation")
  expect(result.session_id).not.toBe("failed-session")
  expect("request_id" in result).toBe(false)
  expect(JSON.stringify(result)).not.toContain("PRIVATE")
  expect(JSON.stringify(result)).not.toContain("authorization")
})

test("provider 429s and rate-limit headers are classified without persisting response content or secrets", () => {
  const result = normalizeOpenCodeEvent({
    type: "message.updated",
    properties: {
      info: assistantMessage({
        id: "rate-limited-message",
        error: {
          name: "APIError",
          data: {
            statusCode: 429,
            message: "PRIVATE PROVIDER ERROR",
            isRetryable: true,
            responseHeaders: {
              "x-ratelimit-limit-tokens": "10000",
              "x-ratelimit-remaining-tokens": "5",
              "retry-after": "30",
              authorization: "PRIVATE ACCESS TOKEN",
              "set-cookie": "PRIVATE COOKIE",
            },
            responseBody: "PRIVATE RESPONSE BODY",
          },
        },
      }),
    },
  }, serviceID, observedAt)

  expect(result).toMatchObject({
    type: "inference_request",
    status: "error",
    provider_status_code: 429,
    error_category: "rate_limit",
    rate_limit_headers: {
      "x-ratelimit-limit-tokens": "10000",
      "x-ratelimit-remaining-tokens": "5",
      "retry-after": "30",
    },
  })
  expect(JSON.stringify(result)).not.toContain("PRIVATE")
  expect(JSON.stringify(result)).not.toContain("authorization")
  expect(JSON.stringify(result)).not.toContain("set-cookie")
})

test("ignores user messages, unrelated parts, and legacy data-shaped inference events", () => {
  expect(normalizeOpenCodeEvent({
    type: "message.updated",
    properties: { info: { ...assistantMessage(), role: "user" } },
  }, serviceID, observedAt)).toBeNull()
  expect(normalizeOpenCodeEvent({
    type: "message.part.updated",
    properties: { part: { type: "step-finish", tokens: { input: 1 } } },
  }, serviceID, observedAt)).toBeNull()
  expect(normalizeOpenCodeEvent({
    type: "message.updated",
    data: { info: assistantMessage() },
  }, serviceID, observedAt)).toBeNull()
})

test("spool appends sanitized records with restrictive directory and file modes", async () => {
  const root = await mkdtemp(join(tmpdir(), "opencode-usage-spool-"))
  const directory = join(root, "private", "spool")
  const file = join(directory, "inference-events.jsonl")
  const spool = new JsonlSpool(file)
  try {
    const record = normalizeOpenCodeEvent({
      type: "message.updated",
      properties: { info: assistantMessage() },
    }, serviceID, observedAt)
    if (!record) throw new Error("expected inference record")
    await spool.append(record)
    await spool.flush()

    const content = await readFile(file, "utf8")
    const directoryMode = (await stat(directory)).mode & 0o777
    const fileMode = (await stat(file)).mode & 0o777
    expect(directoryMode).toBe(0o700)
    expect(fileMode).toBe(0o600)
    expect(content).not.toContain("PRIVATE")
    expect(content).not.toContain("/private")
    expect(content).not.toContain("session-private-id")
    expect(JSON.parse(content.trim()).request_id).toHaveLength(64)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("plugin captures v2 message and session events into the inference spool", async () => {
  const root = await mkdtemp(join(tmpdir(), "opencode-telemetry-v2-"))
  const telemetryDirectory = join(root, "telemetry")
  const observabilityDirectory = join(root, "observability")
  const hooks: Record<string, (event: any) => Promise<void>> = {}
  const ctx = {
    tool: { hook: async (name: string, callback: (event: any) => Promise<void>) => { hooks[name] = callback } },
    directory: root,
    client: {
      app: { agents: async () => ({ data: [] }) },
      provider: { list: async () => ({ data: { all: [], connected: [] } }) },
    },
    // Native V2 contract: ctx.event.subscribe is an async iterable; the
    // legacy client.event.subscribe({ stream }) wrapper is not read by the
    // plugin's openCodeEventStream. Yield the protocol events directly.
    event: {
      subscribe: async function* () {
        yield { type: "session.created", properties: { info: { id: "child-session", parentID: "parent-session" } } }
        yield { type: "message.updated", properties: { sessionID: "child-session", info: assistantMessage() } }
      },
    },
  }
  try {
    const cleanup = await telemetry.setup(ctx as any, { directory: telemetryDirectory, observabilityDirectory })
    await cleanup?.()
    const file = join(observabilityDirectory, "spool", "inference-events.jsonl")
    const records = (await readFile(file, "utf8")).trim().split("\n").map((line) => JSON.parse(line))
    expect(records.map((record) => record.type).sort()).toEqual(["discovery_snapshot", "inference_request", "session_relationship"].sort())
    expect(records.find((record) => record.type === "inference_request")).toMatchObject({
      raw_provider_id: "provider/custom",
      raw_model_id: "model:custom-1",
      input_tokens_reported: 100,
      usage_source: "opencode_assistant_message",
    })
    expect(JSON.stringify(records)).not.toContain("PRIVATE")
    expect(JSON.stringify(records)).not.toContain("/private")
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("actual plugin context stream persists step usage and SQLite deduplicates a replayed terminal event", async () => {
  const root = await mkdtemp(join(tmpdir(), "opencode-plugin-step-stream-"))
  const telemetryDirectory = join(root, "telemetry")
  const observabilityDirectory = join(root, "observability")
  const hooks: Record<string, (event: any) => Promise<void>> = {}
  const start = Date.parse("2026-12-12T04:20:00.000Z")
  const stepStart = {
    id: "private-start-event-id",
    type: "session.step.started",
    created: start,
    location: { directory: root },
    data: {
      timestamp: start,
      sessionID: "runtime-session-id",
      assistantMessageID: "runtime-assistant-message-id",
      agent: "runtime-agent",
      model: { providerID: "runtime-provider", id: "runtime-model" },
    },
  }
  const stepEnd = {
    id: "private-end-event-id",
    type: "session.step.ended",
    created: start + 2500,
    location: { directory: root },
    data: {
      timestamp: start + 2500,
      sessionID: "runtime-session-id",
      assistantMessageID: "runtime-assistant-message-id",
      finish: "stop",
      cost: 0,
      tokens: { input: 5860, output: 3, reasoning: 34, cache: { read: 0, write: 0 } },
    },
  }
  const ctx = {
    directory: root,
    tool: { hook: async (name: string, callback: (event: any) => Promise<void>) => { hooks[name] = callback } },
    agent: { list: async () => ({ data: [] }) },
    provider: { list: async () => ({ data: { all: [], connected: [] } }) },
    model: { list: async () => ({ data: [] }) },
    event: { subscribe: async function* () {
      yield { type: "session.created", location: { directory: root }, data: { sessionID: "runtime-session-id", info: { id: "runtime-session-id" } } }
      yield stepStart
      yield stepEnd
      yield stepEnd
    } },
  }
  try {
    const cleanup = await telemetry.setup(ctx as any, { directory: telemetryDirectory, observabilityDirectory })
    await cleanup?.()
    const file = join(observabilityDirectory, "spool", "inference-events.jsonl")
    const records = (await readFile(file, "utf8")).trim().split("\n").map((line) => JSON.parse(line))
    const requests = records.filter((record) => record.type === "inference_request")
    expect(requests).toHaveLength(2)
    expect(requests[0]).toMatchObject({
      agent_name_snapshot: "runtime-agent",
      raw_provider_id: "runtime-provider",
      raw_model_id: "runtime-model",
      input_tokens_reported: 5860,
      output_tokens_reported: 3,
      reasoning_tokens_reported: 34,
      cache_read_input_tokens: 0,
      cache_write_input_tokens: 0,
      duration_ms: 2500,
      status: "completed",
    })
    expect(requests[0].request_id).toBe(requests[1].request_id)
    const db = new UsageDatabase(join(root, "usage.sqlite3"))
    try {
      for (const record of records) db.ingestEvent(record)
      expect(db.countInferenceRequests()).toBe(1)
      expect(db.getInferenceRequest(requests[0].request_id)).toMatchObject({
        provider_id: "runtime-provider",
        model_id: "runtime-model",
        agent_name_snapshot: "runtime-agent",
        input_tokens_reported: 5860,
        output_tokens_reported: 3,
        cache_read_input_tokens: 0,
        cache_write_input_tokens: 0,
        reasoning_tokens_reported: 34,
      })
    } finally {
      db.close()
    }
    expect(JSON.stringify(records)).not.toContain("private-start-event-id")
    expect(JSON.stringify(records)).not.toContain("private-end-event-id")
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("tool executions share one hashed event ID and timestamp across both telemetry sinks", async () => {
  const root = await mkdtemp(join(tmpdir(), "opencode-tool-execution-"))
  const telemetryDirectory = join(root, "telemetry")
  const observabilityDirectory = join(root, "observability")
  const hooks: Record<string, (event: any) => Promise<void>> = {}
  const ctx = {
    tool: { hook: async (name: string, callback: (event: any) => Promise<void>) => { hooks[name] = callback } },
    event: { subscribe: async function* () {} },
  }
  try {
    const cleanup = await telemetry.setup(ctx as any, { directory: telemetryDirectory, observabilityDirectory })
    await hooks["execute.before"]({
      tool: "shell",
      sessionID: "private-session-id",
      callID: "private-call-id",
      agent: "dynamic-agent",
      input: { command: "PRIVATE COMMAND" },
    })
    await hooks["execute.after"]({
      tool: "shell",
      sessionID: "private-session-id",
      callID: "private-call-id",
      status: "error",
      output: "PRIVATE TOOL OUTPUT",
    })
    await cleanup?.()

    const legacy = JSON.parse((await readFile(join(telemetryDirectory, "tool-calls.jsonl"), "utf8")).trim())
    const spoolLines = (await readFile(join(observabilityDirectory, "spool", "inference-events.jsonl"), "utf8"))
      .trim().split("\n").map((line) => JSON.parse(line))
    const execution = spoolLines.find((record) => record.type === "tool_execution")

    expect(legacy).toMatchObject({ type: "tool_call", status: "error", agent: "dynamic-agent", tool: "shell" })
    expect(execution).toMatchObject({
      type: "tool_execution",
      agent_name_snapshot: "dynamic-agent",
      tool_name_snapshot: "shell",
      status: "error",
      duration_ms: expect.any(Number),
      input_bytes: expect.any(Number),
      output_bytes: expect.any(Number),
    })
    expect(legacy.event_id).toBe(execution.event_id)
    expect(legacy.at).toBe(execution.at)
    expect(execution.session_id).not.toBe("private-session-id")
    expect(execution.event_id).toHaveLength(64)
    expect(JSON.stringify([legacy, execution])).not.toContain("PRIVATE COMMAND")
    expect(JSON.stringify([legacy, execution])).not.toContain("PRIVATE TOOL OUTPUT")
    expect(JSON.stringify([legacy, execution])).not.toContain("private-call-id")
    expect(JSON.stringify([legacy, execution])).not.toContain("private-session-id")
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
