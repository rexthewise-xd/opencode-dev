import { expect, test } from "bun:test"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { JsonlSpool } from "../collector/opencode-events"
import { collectOpenCodeConfiguration, openCodeSessionLocation } from "../collector/opencode-discovery"
import { ingestSpoolOnce } from "../collector/spool-ingester"
import { UsageDatabase } from "../store/database"

test("session-created discovery accepts typed data and legacy properties event locations", () => {
  const directory = "/tmp/opencode-project-location"
  expect(openCodeSessionLocation({
    type: "session.created",
    location: { directory },
    data: { sessionID: "session-a", info: { directory } },
  })).toEqual({ directory })
  expect(openCodeSessionLocation({
    type: "session.created",
    properties: { sessionID: "session-b", info: { directory } },
  })).toEqual({ directory })
  expect(openCodeSessionLocation({
    type: "session.updated",
    properties: { info: { directory } },
  })).toBeUndefined()
})

test("resolved runtime discovery writes only dynamic allowlisted configuration metadata", async () => {
  const root = await mkdtemp(join(tmpdir(), "opencode-config-discovery-"))
  const spool = new JsonlSpool(join(root, "spool", "events.jsonl"))
  const observedAt = "2026-12-11T12:00:00.000Z"
  try {
    const result = await collectOpenCodeConfiguration({
      directory: root,
      client: {
        app: { agents: async (options: unknown) => {
          expect(options).toEqual({ query: { directory: root } })
          return { data: [{
          name: "future-agent",
          mode: "subagent",
          prompt: "PRIVATE SYSTEM PROMPT",
          options: { secret: "PRIVATE OPTION" },
          model: { providerID: "custom-provider", modelID: "model-y" },
          }] }
        } },
        provider: { list: async (options: unknown) => {
          expect(options).toEqual({ query: { directory: root } })
          return { data: {
          all: [{
            id: "custom-provider",
            name: "Custom Provider",
            source: "custom",
            key: "PRIVATE KEY",
            env: ["PRIVATE_ENV_NAME"],
            options: { baseURL: "https://private.example", apiKey: "PRIVATE OPTION" },
            models: {
              "model-y": {
                id: "model-y",
                name: "Dynamic Model",
                limit: { context: 20000 },
                capabilities: { reasoning: true, toolcall: true, input: { text: true } },
              },
            },
          }],
          connected: ["custom-provider"],
          } }
        } },
      },
    }, spool, observedAt, { directory: root })
    await spool.flush()

    expect(result.complete).toBe(true)
    expect(result.entities.map((entity) => entity.kind)).toEqual(["agent", "provider", "model"])
    const content = await readFile(join(root, "spool", "events.jsonl"), "utf8")
    expect(content).toContain("future-agent")
    expect(content).toContain("model-y")
    expect(content).not.toContain("PRIVATE SYSTEM PROMPT")
    expect(content).not.toContain("PRIVATE KEY")
    expect(content).not.toContain("PRIVATE OPTION")
    expect(content).not.toContain("PRIVATE_ENV_NAME")
    expect(content).not.toContain("private.example")
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("partial OpenCode API availability emits an incomplete, non-retiring discovery snapshot", async () => {
  const root = await mkdtemp(join(tmpdir(), "opencode-config-partial-"))
  const spool = new JsonlSpool(join(root, "spool", "events.jsonl"))
  try {
    const result = await collectOpenCodeConfiguration({
      client: {
        app: { agents: async () => ({ data: [{ name: "agent-a" }] }) },
        provider: { list: async () => { throw new Error("provider unavailable") } },
      },
    }, spool)
    expect(result.complete).toBe(false)
    expect(result.entities.map((entity) => entity.displayName)).toEqual(["agent-a"])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("default-directory discovery persists entities without retiring another scope", async () => {
  const root = await mkdtemp(join(tmpdir(), "opencode-config-unscoped-"))
  const spool = new JsonlSpool(join(root, "spool", "inference-events.jsonl"))
  try {
    const result = await collectOpenCodeConfiguration({
      directory: root,
      client: {
        app: { agents: async () => ({ data: [{ name: "default-context-agent" }] }) },
        provider: { list: async () => ({ data: { all: [{ id: "default-provider", models: {} }], connected: [] } }) },
      },
    }, spool)
    await spool.flush()

    expect(result.complete).toBe(false)
    expect(result.entities.map((entity) => entity.displayName)).toEqual(["default-context-agent", "default-provider"])
    const database = new UsageDatabase(join(root, "usage.sqlite3"))
    try {
      await ingestSpoolOnce(database, join(root, "spool"))
      expect(database.listDiscoveredEntities("agent")).toHaveLength(1)
      expect(database.listDiscoveredEntities("agent")[0]?.retired_at).toBeNull()
    } finally {
      database.close()
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("v2 app.agents discovers an unbounded live-style inventory without a fixed roster", async () => {
  const root = await mkdtemp(join(tmpdir(), "opencode-config-many-agents-"))
  const spool = new JsonlSpool(join(root, "spool", "events.jsonl"))
  try {
    const inventory = Array.from({ length: 11 }, (_, index) => ({
      name: `runtime-agent-${index + 1}`,
      model: { providerID: "free-route", modelID: `model-${index + 1}` },
    }))
    const result = await collectOpenCodeConfiguration({
      directory: root,
      client: {
        app: { agents: async (options: unknown) => {
          expect(options).toEqual({ query: { directory: root } })
          return { data: inventory }
        } },
        provider: { list: async (options: unknown) => {
          expect(options).toEqual({ query: { directory: root } })
          return { data: { all: [{ id: "free-route", models: {} }], connected: ["free-route"] } }
        } },
      },
    }, spool, new Date().toISOString(), { directory: root })
    expect(result.complete).toBe(true)
    expect(result.entities.filter((entity) => entity.kind === "agent")).toHaveLength(11)
    expect(result.entities.filter((entity) => entity.kind === "provider")).toHaveLength(1)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("invalid generated SDK fallback responses do not block supported runtime inventory facades", async () => {
  const root = await mkdtemp(join(tmpdir(), "opencode-config-runtime-fallback-"))
  const spool = new JsonlSpool(join(root, "spool", "events.jsonl"))
  try {
    const result = await collectOpenCodeConfiguration({
      directory: root,
      client: {
        app: { agents: async () => "<html>application shell</html>" },
        provider: { list: async () => "<html>application shell</html>" },
      },
      agent: { list: async () => ({ data: [{ name: "runtime-discovered-agent" }] }) },
      provider: { list: async () => ({ data: { all: [{ id: "runtime-provider", models: {} }], connected: [] } }) },
      model: { list: async () => ({ data: [{ id: "runtime-model", providerID: "runtime-provider" }] }) },
    }, spool, new Date().toISOString(), { directory: root })

    expect(result.complete).toBe(true)
    expect(result.entities.map((entity) => entity.kind)).toEqual(["agent", "provider", "model"])
    expect(result.entities[0]?.displayName).toBe("runtime-discovered-agent")
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("current v2 SDK wrappers discover agents, providers, and a separate dynamic model catalogue", async () => {
  const root = await mkdtemp(join(tmpdir(), "opencode-v2-sdk-catalogue-"))
  const spool = new JsonlSpool(join(root, "spool", "inference-events.jsonl"))
  const inventory = Array.from({ length: 11 }, (_, index) => ({
    name: `sdk-agent-${index + 1}`,
    mode: "all",
    model: { providerID: "dynamic-provider", id: `assigned-model-${index + 1}` },
    system: "PRIVATE SYSTEM CONTENT",
  }))
  const providers = Array.from({ length: 12 }, (_, index) => ({
    id: index === 0 ? "dynamic-provider" : `provider-${index + 1}`,
    name: `Provider ${index + 1}`,
    api: { type: "aisdk", url: "https://private.example" },
    request: { headers: { Authorization: "PRIVATE CREDENTIAL" } },
  }))
  const models = Array.from({ length: 293 }, (_, index) => ({
    id: `model-${index + 1}`,
    providerID: providers[index % providers.length]!.id,
    name: `Model ${index + 1}`,
    capabilities: { tools: true, input: ["text", "image"], output: ["text"] },
    limit: { context: 20000 },
    request: { headers: { Authorization: "PRIVATE CREDENTIAL" } },
  }))
  try {
    const result = await collectOpenCodeConfiguration({
      client: {
        v2: {
          agent: { list: async (query: unknown) => {
            expect(query).toEqual({ location: { directory: root, workspace: undefined } })
            return { data: { location: { directory: root }, data: inventory } }
          } },
          provider: { list: async () => ({ data: { location: { directory: root }, data: providers } }) },
          model: { list: async () => ({ data: { location: { directory: root }, data: models } }) },
        },
      },
    }, spool, "2026-12-12T00:00:00.000Z", { directory: root })
    await spool.flush()

    expect(result.complete).toBe(true)
    expect(result.entities.filter((entity) => entity.kind === "agent")).toHaveLength(11)
    expect(result.entities.filter((entity) => entity.kind === "provider")).toHaveLength(12)
    expect(result.entities.filter((entity) => entity.kind === "model")).toHaveLength(293)
    expect(result.entities.find((entity) => entity.kind === "agent")?.configuredModelId).toBe("assigned-model-1")
    expect(result.entities.find((entity) => entity.kind === "model")?.capabilities).toMatchObject({ toolCall: true, inputText: true, inputImage: true, outputText: true })
    const content = await readFile(join(root, "spool", "inference-events.jsonl"), "utf8")
    expect(Buffer.byteLength(content)).toBeGreaterThan(64 * 1024)
    expect(content).not.toContain("PRIVATE SYSTEM CONTENT")
    expect(content).not.toContain("PRIVATE CREDENTIAL")
    expect(content).not.toContain("private.example")
    const database = new UsageDatabase(join(root, "usage.sqlite3"))
    try {
      const ingested = await ingestSpoolOnce(database, join(root, "spool"))
      expect(ingested).toMatchObject({ files: 1, accepted: 1, rejected: 0 })
      expect(database.listDiscoveredEntities("agent")).toHaveLength(11)
      expect(database.listDiscoveredEntities("provider")).toHaveLength(12)
      expect(database.listDiscoveredEntities("model")).toHaveLength(293)
    } finally {
      database.close()
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
