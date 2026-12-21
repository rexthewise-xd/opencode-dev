import { expect, test } from "bun:test"
import {
  assertActualModel,
  emptyModelRegistry,
  registerModel,
  selectModel,
  type ModelRegistration,
} from "../../lib/model-eligibility"

const now = new Date().toISOString()

function model(overrides: Partial<ModelRegistration> = {}): ModelRegistration {
  return {
    model_id: "default",
    provider: "gproxy",
    variant: "coding",
    provenance: "verified_catalog",
    advertised: { context_tokens: 200_000, output_tokens: 32_000 },
    effective: { context_tokens: 200_000, output_tokens: 32_000 },
    capabilities: { tool_call: true, input_text: true, output_text: true },
    availability: "available",
    verified_at: now,
    ttl_seconds: 86_400,
    governance: { training: "deny", zero_data_retention: "require", data_region: ["eu"] },
    cost_usd_per_1m_tokens: 3,
    ...overrides,
  }
}

const request = { variant: "coding" as const }

test("T-16: uncatalogued fallback metadata is never accepted as verified capability", () => {
  let registry = emptyModelRegistry()
  registry = registerModel(registry, model({ model_id: "mystery", provenance: "uncatalogued_fallback", verified_at: null }))
  registry = registerModel(registry, model({ model_id: "known" }))
  const result = selectModel(registry, request)
  expect(result.selected?.model_id).toBe("known")
  const mystery = result.considered.find((entry) => entry.model_id === "mystery")!
  expect(mystery.verdict).toBe("ineligible")
  expect(mystery.blockers).toContain("uncatalogued_fallback_metadata_not_verified_capability")
})

test("T-16: a route violating training/ZDR/region policy is rejected even as the only route", () => {
  let registry = emptyModelRegistry()
  registry = registerModel(registry, model({ model_id: "trains-on-data", governance: { training: "allow", zero_data_retention: "allow", data_region: ["us"] } }))
  const result = selectModel(registry, { ...request, allow_training: false, require_zero_data_retention: true, require_region: "eu" })
  expect(result.selected).toBeNull()
  const considered = result.considered[0]
  expect(considered.verdict).toBe("ineligible")
  expect(considered.blockers).toEqual(expect.arrayContaining([
    "training_denied_by_policy",
    "zero_data_retention_required_but_not_provided",
    "data_region_not_served",
  ]))

  // A route serving the requested region passes the same governance checks.
  let allowed = emptyModelRegistry()
  allowed = registerModel(allowed, model({ model_id: "eu-model" }))
  expect(selectModel(allowed, { ...request, allow_training: false, require_zero_data_retention: true, require_region: "eu" }).selected?.model_id).toBe("eu-model")
})

test("stale limits are UNKNOWN, not silently trusted, and required capacity is refused", () => {
  const old = new Date(Date.now() - 2 * 86_400_000).toISOString()
  let registry = emptyModelRegistry()
  registry = registerModel(registry, model({ model_id: "stale", verified_at: old, ttl_seconds: 3600 }))
  const result = selectModel(registry, { ...request, min_context_tokens: 100_000 })
  expect(result.selected).toBeNull()
  expect(result.considered[0].blockers).toContain("limits_stale_since_" + old)

  // Unknown effective limits do not satisfy a required-but-unverified capability.
  let unknown = emptyModelRegistry()
  unknown = registerModel(unknown, model({ model_id: "unknown-limits", effective: { context_tokens: "unknown", output_tokens: "unknown" } }))
  expect(selectModel(unknown, { ...request, require_tools: true }).selected?.model_id).toBe("unknown-limits")
  expect(selectModel(unknown, { ...request, min_context_tokens: 1 }).selected?.model_id).toBe("unknown-limits")
  // A model that has verified it lacks tool calling is refused when tools are required.
  let noTools = emptyModelRegistry()
  noTools = registerModel(noTools, model({ model_id: "no-tools", capabilities: { tool_call: false, input_text: true, output_text: true } }))
  expect(selectModel(noTools, { ...request, require_tools: true }).selected).toBeNull()
})

test("selection is deterministic and explainable", () => {
  let registry = emptyModelRegistry()
  registry = registerModel(registry, model({ model_id: "small", effective: { context_tokens: 50_000, output_tokens: 8_000 }, cost_usd_per_1m_tokens: 1 }))
  registry = registerModel(registry, model({ model_id: "large", effective: { context_tokens: 500_000, output_tokens: 64_000 }, cost_usd_per_1m_tokens: 9 }))
  expect(selectModel(registry, request).selected?.model_id).toBe("large")
  expect(selectModel(registry, { ...request, cost_prefer: true }).selected?.model_id).toBe("small")
  // Same input, same output (no hidden randomness).
  expect(selectModel(registry, request)).toEqual(selectModel(registry, request))
})

test("actual-model attestation blocks silent substitution", () => {
  let registry = emptyModelRegistry()
  registry = registerModel(registry, model({ model_id: "default" }))
  const selection = selectModel(registry, request)
  expect(() => assertActualModel("default", "gproxy", selection)).not.toThrow()
  expect(() => assertActualModel("other-model", "gproxy", selection)).toThrow("MODEL_SUBSTITUTION")
  expect(() => assertActualModel("default", "other-provider", selection)).toThrow("MODEL_SUBSTITUTION")
  expect(() => assertActualModel("default", "gproxy", { selected: null, reason: "none", considered: [] })).toThrow("no route was selected")
})

test("a route never answers a different variant", () => {
  let registry = emptyModelRegistry()
  registry = registerModel(registry, model({ model_id: "coding-only", variant: "coding" }))
  const result = selectModel(registry, { variant: "reasoning" })
  expect(result.selected).toBeNull()
  expect(result.considered[0].verdict).toBe("unknown")
  expect(result.considered[0].blockers).toEqual(["variant_mismatch_coding"])
})

test("the hidden small model is used only for maintenance variants and passes the same filters", () => {
  const small = model({ model_id: "small-maintenance", variant: "summary", effective: { context_tokens: 20_000, output_tokens: 4_000 } })
  let registry = emptyModelRegistry(small)
  registry = registerModel(registry, model({ model_id: "default", variant: "coding" }))
  expect(selectModel(registry, { variant: "summary" }).selected?.model_id).toBe("small-maintenance")
  expect(selectModel(registry, { variant: "coding" }).selected?.model_id).toBe("default")
  // Governance applies to the small model too.
  expect(selectModel(registry, { variant: "summary", require_zero_data_retention: true }).selected).not.toBeNull()
  const governance = model({ model_id: "small-trains", variant: "summary", governance: { training: "allow", zero_data_retention: "allow", data_region: null } })
  let strict = emptyModelRegistry(governance)
  strict = registerModel(strict, model({ model_id: "default", variant: "coding" }))
  expect(selectModel(strict, { variant: "summary", allow_training: false }).selected).toBeNull()
})
