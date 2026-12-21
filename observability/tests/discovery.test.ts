import { describe, expect, test } from "bun:test"
import {
  discoverConfiguredAgents,
  discoverConfiguredProviders,
  discoverRuntimeEntities,
  reconcileIdentities,
} from "../discovery/entities"

describe("dynamic OpenCode discovery", () => {
  test("supports an empty configured agent catalogue", () => {
    expect(discoverConfiguredAgents([])).toEqual([])
  })

  test("discovers arbitrary agents and only retains allowlisted metadata", () => {
    const agents = discoverConfiguredAgents([
      {
        name: "new-agent",
        mode: "subagent",
        model: { providerID: "custom-provider", modelID: "model-x" },
        prompt: "sensitive system prompt",
        options: { apiKey: "must-not-persist" },
      },
    ], { observedAt: "2026-12-11T00:00:00.000Z" })

    expect(agents).toHaveLength(1)
    expect(agents[0]).toMatchObject({
      kind: "agent",
      source: "configured",
      rawId: "new-agent",
      displayName: "new-agent",
      configuredProviderId: "custom-provider",
      configuredModelId: "model-x",
      identityEvidence: "display_name_only",
    })
    expect(JSON.stringify(agents)).not.toContain("sensitive system prompt")
    expect(JSON.stringify(agents)).not.toContain("must-not-persist")
  })

  test("scales to a changing, non-enumerated agent roster", () => {
    const source = Array.from({ length: 32 }, (_, index) => ({
      name: `future-agent-${index}`,
      mode: index % 2 === 0 ? "primary" : "subagent",
    }))

    const agents = discoverConfiguredAgents(source)

    expect(agents).toHaveLength(32)
    expect(new Set(agents.map((agent) => agent.rawId)).size).toBe(32)
  })

  test("allows stable configuration identity to preserve a renamed agent", () => {
    const first = discoverConfiguredAgents([{ name: "before", mode: "primary" }], {
      sourceKeys: new Map([["before", "agents/entry-id-7"]]),
      observedAt: "2026-12-10T00:00:00.000Z",
    })
    const firstIdentity = reconcileIdentities(first, [], {
      observedAt: "2026-12-10T00:00:00.000Z",
      createId: () => "agent-uuid-1",
    }).current[0]
    const renamed = discoverConfiguredAgents([{ name: "after", mode: "primary" }], {
      sourceKeys: new Map([["after", "agents/entry-id-7"]]),
      observedAt: "2026-12-11T00:00:00.000Z",
    })
    const next = reconcileIdentities(renamed, [{
      internalId: firstIdentity.internalId,
      kind: "agent",
      source: "configured",
      sourceKey: firstIdentity.sourceKey,
      retiredAt: null,
    }], { createId: () => "unexpected-new-id" })

    expect(next.current[0]?.internalId).toBe("agent-uuid-1")
    expect(next.current[0]?.displayName).toBe("after")
  })

  test("does not merge a name-only rename or revive a retired same-name agent", () => {
    const before = discoverConfiguredAgents([{ name: "same-name", mode: "primary" }])
    const first = reconcileIdentities(before, [], { createId: () => "old-id" }).current[0]
    const removed = reconcileIdentities([], [{
      internalId: first.internalId,
      kind: first.kind,
      source: "configured",
      sourceKey: first.sourceKey,
      retiredAt: null,
    }], { retireSources: new Set(["configured"]), observedAt: "2026-12-11T00:00:00.000Z" })
    const recreated = reconcileIdentities(before, removed.retired, { createId: () => "new-id" })

    expect(removed.retired[0]?.retiredAt).toBe("2026-12-11T00:00:00.000Z")
    expect(recreated.current[0]?.internalId).toBe("new-id")
    expect(recreated.current[0]?.internalId).not.toBe(first.internalId)
  })

  test("discovers arbitrary providers and models without persisting provider secrets", () => {
    const discovered = discoverConfiguredProviders([
      {
        id: "reseller/tenant-a",
        name: "Private Route",
        source: "custom",
        key: "secret-key",
        env: ["PROVIDER_SECRET"],
        options: { apiKey: "secret-option", baseURL: "https://private.example" },
        models: {
          "model-raw": {
            id: "model-raw",
            name: "Dynamic Model",
            options: { apiKey: "nested-secret" },
            headers: { Authorization: "Bearer hidden" },
            capabilities: {
              reasoning: true,
              toolcall: false,
              input: { text: true, image: false },
              output: { text: true },
            },
            limit: { context: 32000, output: 4000 },
          },
        },
      },
    ], { connectedProviderIds: new Set(["reseller/tenant-a"]) })
    const serialized = JSON.stringify(discovered)

    expect(discovered.map((item) => item.kind)).toEqual(["provider", "model"])
    expect(discovered[0]).toMatchObject({ providerId: "reseller/tenant-a", availability: "available" })
    expect(discovered[1]).toMatchObject({
      providerId: "reseller/tenant-a",
      modelId: "model-raw",
      contextWindow: 32000,
      capabilities: { reasoning: true, toolCall: false, inputText: true, inputImage: false },
    })
    expect(serialized).not.toContain("secret-key")
    expect(serialized).not.toContain("PROVIDER_SECRET")
    expect(serialized).not.toContain("secret-option")
    expect(serialized).not.toContain("private.example")
    expect(serialized).not.toContain("Bearer hidden")
    expect(serialized).not.toContain("nested-secret")
  })

  test("retains runtime-only agents, providers, and models", () => {
    const runtime = discoverRuntimeEntities({
      agentName: "retired-but-still-observed",
      providerId: "provider-not-currently-configured",
      modelId: "model-only-seen-at-runtime",
    }, "2026-12-11T00:00:00.000Z")

    expect(runtime.map((item) => item.kind)).toEqual(["agent", "provider", "model"])
    expect(runtime.every((item) => item.source === "runtime")).toBe(true)

    const unattributedModel = discoverRuntimeEntities({ modelId: "model-with-unknown-provider" })
    expect(unattributedModel[0]).toMatchObject({
      kind: "model",
      providerId: null,
      modelId: "model-with-unknown-provider",
      identityEvidence: "runtime_observation",
    })
  })

  test("configured catalogue sweeps do not retire runtime-only observations", () => {
    const configured = discoverConfiguredProviders([{ id: "provider-a", models: {} }])[0]
    const runtime = discoverRuntimeEntities({ agentName: "runtime-only-agent" })[0]
    const existing = [
      { internalId: "configured-id", kind: configured.kind, source: "configured" as const, sourceKey: configured.sourceKey, retiredAt: null },
      { internalId: "runtime-id", kind: runtime.kind, source: "runtime" as const, sourceKey: runtime.sourceKey, retiredAt: null },
    ]
    const configSweep = reconcileIdentities([], existing, { retireSources: new Set(["configured"]) })

    expect(configSweep.retired.map((entity) => entity.internalId)).toEqual(["configured-id"])
  })
})
