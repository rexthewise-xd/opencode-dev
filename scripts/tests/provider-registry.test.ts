import { expect, test } from "bun:test"
import { existsSync } from "node:fs"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  proposeMetadata,
  providersFilePath,
  readProvidersRegistry,
  toModelRegistration,
  validateProvidersRegistry,
} from "../../lib/provider-registry"

function document(overrides: any = {}) {
  return {
    version: 1,
    providers: [{
      provider_id: "gproxy",
      base_url: "http://127.0.0.1:8787/v1",
      package: "@opencode/ai/providers/openai-compatible",
      models: [{
        model_id: "default",
        variant: "coding",
        limits: { context_tokens: 200_000, output_tokens: 32_000 },
        capabilities: { tool_call: true },
        pricing: { currency: "USD", input_usd_per_million: 3, output_usd_per_million: 15, cache_read_usd_per_million: 0.3, cache_write_usd_per_million: 3.75, reasoning_usd_per_million: null, fixed_request_fee_usd: 0 },
      }],
      ...overrides,
    }],
  }
}

test("a valid providers.json is accepted and read from the workspace", async () => {
  const root = await mkdtemp(join(tmpdir(), "providers-registry-"))
  try {
    await writeFile(providersFilePath(root), JSON.stringify(document()))
    const registry = await readProvidersRegistry(root)
    expect(registry?.providers[0].models[0].model_id).toBe("default")
    // Absent file is null, not an error and not a fabricated default.
    await rm(providersFilePath(root))
    expect(await readProvidersRegistry(root)).toBeNull()
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("malformed provider metadata is rejected, never defaulted", () => {
  expect(() => validateProvidersRegistry({ version: 2 })).toThrow("version must be 1")
  expect(() => validateProvidersRegistry(document({ provider_id: "" }))).toThrow("provider_id")
  expect(() => validateProvidersRegistry(document({ models: [] }))).toThrow("at least one model")
  const model = (patch: any) => document({ models: [{ model_id: "m", variant: "chat", ...patch }] })
  expect(() => validateProvidersRegistry(model({ variant: "nonsense" }))).toThrow("variant")
  expect(() => validateProvidersRegistry(model({ pricing: { currency: "USD", input_usd_per_million: -1 } }))).toThrow("non-negative")
  expect(() => validateProvidersRegistry(model({ pricing: { currency: "EUR" } }))).toThrow("currency must be USD")
  expect(() => validateProvidersRegistry(model({ limits: { context_tokens: 0 } }))).toThrow("positive integer")
  expect(() => validateProvidersRegistry(model({ governance: { training: "sometimes" } }))).toThrow("governance.training")
  expect(() => validateProvidersRegistry(model({ pricing: { currency: "USD", tiers: [
    { min_prompt_tokens: 0, max_prompt_tokens: 100, rate_multiplier: 1 },
    { min_prompt_tokens: 150, max_prompt_tokens: null, rate_multiplier: 2 },
  ] } }))).toThrow("contiguous")
  // Duplicate routes are rejected.
  const duplicate = document()
  duplicate.providers[0].models.push({ ...duplicate.providers[0].models[0] })
  expect(() => validateProvidersRegistry(duplicate)).toThrow("duplicate model route")
})

test("auto-pull values are only proposed, never applied, and conflicts are surfaced", () => {
  const registry = validateProvidersRegistry(document())
  const proposal = proposeMetadata(registry, {
    provider_id: "gproxy",
    model_id: "default",
    patch: { limits: { context_tokens: 400_000 }, pricing: { currency: "USD", input_usd_per_million: 1 } as any },
    provenance: "verified_catalog",
    verified_at: "2026-12-18T00:00:00.000Z",
  })
  expect(proposal.applied).toBe(false)
  expect(proposal.conflicts).toEqual(expect.arrayContaining(["limits", "pricing"]))
  // The committed registry is unchanged: the user-declared value still wins.
  expect(registry.providers[0].models[0].limits?.context_tokens).toBe(200_000)
  expect(proposal.proposal.provenance).toBe("verified_catalog")
  // A model with no existing entry is proposed as a new route, still unapplied.
  const fresh = proposeMetadata(registry, {
    provider_id: "gproxy",
    model_id: "new-model",
    patch: { variant: "reasoning" },
    provenance: "uncatalogued_fallback",
    verified_at: null,
  })
  expect(fresh.applied).toBe(false)
  expect(fresh.conflicts).toEqual([])
})

test("providers fixture and optional live providers.json keep unmeasured data unknown", async () => {
  const fixtureRoot = join(import.meta.dir, "fixtures", "gproxy-workspace")
  const liveRoot = "/home/rex/.config/opencode-dev"
  const checkRoot = existsSync(providersFilePath(liveRoot)) ? liveRoot : fixtureRoot
  const registry = await readProvidersRegistry(checkRoot)
  expect(registry).not.toBeNull()
  const provider = registry!.providers.find((entry) => entry.provider_id === "gproxy")!
  expect(provider.models.length).toBeGreaterThanOrEqual(3)
  for (const model of provider.models) {
    if (checkRoot === liveRoot) {
      expect(model.limits?.context_tokens).toBeUndefined()
    }
    expect(model.pricing?.source).toContain("synthetic")
    expect(model.verified_at).toBeNull()
  }
  // An unverified route is refused rather than selected with fake confidence.
  const { emptyModelRegistry, registerModel, selectModel } = await import("../../lib/model-eligibility")
  let eligibility = emptyModelRegistry()
  for (const model of provider.models) eligibility = registerModel(eligibility, toModelRegistration(provider, model))
  expect(selectModel(eligibility, { variant: "coding", require_tools: true }).selected).toBeNull()
})

test("registry entries bridge to Phase 4A with unknowns kept unknown", () => {
  const registry = validateProvidersRegistry(document({ models: [{
    model_id: "bare",
    variant: "chat",
  }] }))
  const registration = toModelRegistration(registry.providers[0], registry.providers[0].models[0])
  expect(registration.effective.context_tokens).toBe("unknown")
  expect(registration.effective.output_tokens).toBe("unknown")
  expect(registration.cost_usd_per_1m_tokens).toBeNull()
  expect(registration.capabilities.tool_call).toBe(false)
  // Declared values are carried through.
  const full = validateProvidersRegistry(document())
  const declared = toModelRegistration(full.providers[0], full.providers[0].models[0])
  expect(declared.effective.context_tokens).toBe(200_000)
  expect(declared.cost_usd_per_1m_tokens).toBe(3)
})
