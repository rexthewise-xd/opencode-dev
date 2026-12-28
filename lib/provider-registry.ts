/**
 * Declarative provider/model metadata registry (Phase 5 item 0).
 *
 * `providers.json` beside `opencode.json` is the single authoritative,
 * user-editable source for provider facts: base URL/package, per-model limits,
 * capabilities, retries, cache-TTL policy, governance and USD pricing.
 *
 * Boundaries (Section 3.8):
 * - Phase 4A eligibility and Phase 5 pricing both read this file.
 * - Discovery/auto-pull may only PROPOSE values with provenance and
 *   `verified_at`; it can never silently overwrite a user-declared value.
 * - Telemetry imports it read-only as an evidence cache and never writes
 *   configuration back.
 * - A model absent from the registry (and from a verified pull) stays unknown:
 *   NULL cost, UNKNOWN eligibility, never a guess.
 */
import { readFile, stat } from "node:fs/promises"
import { join } from "node:path"
import type { ModelCapability, ModelRegistration, ModelRegistry, ModelVariant, Provenance } from "./model-eligibility"

const MAX_BYTES = 1024 * 1024
const VARIANTS = new Set<ModelVariant>(["summary", "title", "compaction", "chat", "coding", "reasoning", "embedding"])
const TRAINING = new Set(["allow", "deny"])
const ZDR = new Set(["require", "allow", "deny"])

export interface ProviderModelEntry {
  model_id: string
  model_name?: string
  variant: ModelVariant
  limits?: { context_tokens?: number; output_tokens?: number }
  capabilities?: Partial<ModelCapability>
  max_retries?: number
  cache_ttl?: "5m" | "1h" | "unknown"
  governance?: { training?: "allow" | "deny"; zero_data_retention?: "require" | "allow" | "deny"; data_region?: string[] | null }
  pricing?: {
    currency: "USD"
    input_usd_per_million: number | null
    output_usd_per_million: number | null
    cache_read_usd_per_million: number | null
    cache_write_usd_per_million: number | null
    reasoning_usd_per_million: number | null
    fixed_request_fee_usd: number | null
    tiers?: Array<{ min_prompt_tokens: number; max_prompt_tokens: number | null; rate_multiplier: number }>
    effective_from?: string
    source?: string
    verified_at?: string | null
  }
  /** Provenance of this entry: user-declared by default; pulls are proposals. */
  provenance?: Provenance
  verified_at?: string | null
}

export interface ProviderEntry {
  provider_id: string
  base_url?: string
  package?: string
  models: ProviderModelEntry[]
}

export interface ProvidersRegistry {
  version: 1
  providers: ProviderEntry[]
}

export function providersFilePath(workspaceRoot: string): string {
  return join(workspaceRoot, "providers.json")
}

function assertString(value: unknown, label: string, max = 300): string {
  if (typeof value !== "string" || !value.trim() || value.length > max) throw new Error(label + " must be a non-empty string of at most " + max + " characters")
  return value
}

function assertCost(value: unknown, label: string): number | null {
  if (value === null || value === undefined) return null
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) throw new Error(label + " must be a non-negative USD number or null (unknown)")
  return value
}

function assertOptionalLimit(value: unknown, label: string): number | undefined {
  if (value === undefined) return undefined
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) throw new Error(label + " must be a positive integer when present")
  return value
}

/** Validates the whole document and throws on the first malformed field. */
export function validateProvidersRegistry(value: unknown): ProvidersRegistry {
  const input = value && typeof value === "object" ? value as any : null
  if (!input) throw new Error("providers.json must be an object")
  if (input.version !== 1) throw new Error("providers.json version must be 1")
  if (!Array.isArray(input.providers) || input.providers.length === 0) throw new Error("providers.json must declare at least one provider")
  const providerIds = new Set<string>()
  const routeIds = new Set<string>()
  const providers: ProviderEntry[] = input.providers.map((provider: any, providerIndex: number) => {
    const providerID = assertString(provider?.provider_id, "providers[" + providerIndex + "].provider_id", 80)
    if (providerIds.has(providerID)) throw new Error("duplicate provider_id '" + providerID + "'")
    providerIds.add(providerID)
    if (!Array.isArray(provider.models) || provider.models.length === 0) throw new Error("provider '" + providerID + "' must declare at least one model")
    return {
      provider_id: providerID,
      base_url: provider.base_url === undefined ? undefined : assertString(provider.base_url, "provider '" + providerID + "' base_url", 500),
      package: provider.package === undefined ? undefined : assertString(provider.package, "provider '" + providerID + "' package", 300),
      models: provider.models.map((model: any, modelIndex: number) => {
        const label = "provider '" + providerID + "' models[" + modelIndex + "]"
        const modelID = assertString(model?.model_id, label + ".model_id", 120)
        const routeID = providerID + ":" + modelID
        if (routeIds.has(routeID)) throw new Error("duplicate model route '" + routeID + "'")
        routeIds.add(routeID)
        if (!VARIANTS.has(model.variant)) throw new Error(label + ".variant must be one of " + [...VARIANTS].join(", "))
        const governance = model.governance ?? {}
        if (governance.training !== undefined && !TRAINING.has(governance.training)) throw new Error(label + ".governance.training is invalid")
        if (governance.zero_data_retention !== undefined && !ZDR.has(governance.zero_data_retention)) throw new Error(label + ".governance.zero_data_retention is invalid")
        if (governance.data_region !== undefined && governance.data_region !== null && !Array.isArray(governance.data_region)) throw new Error(label + ".governance.data_region must be an array or null")
        if (model.max_retries !== undefined && (!Number.isSafeInteger(model.max_retries) || model.max_retries < 0 || model.max_retries > 10)) throw new Error(label + ".max_retries must be 0..10")
        if (model.cache_ttl !== undefined && !["5m", "1h", "unknown"].includes(model.cache_ttl)) throw new Error(label + ".cache_ttl is invalid")
        const pricing = model.pricing
        if (pricing !== undefined) {
          if (pricing.currency !== "USD") throw new Error(label + ".pricing.currency must be USD")
          for (const key of ["input_usd_per_million", "output_usd_per_million", "cache_read_usd_per_million", "cache_write_usd_per_million", "reasoning_usd_per_million", "fixed_request_fee_usd"]) {
            assertCost(pricing[key], label + ".pricing." + key)
          }
          if (pricing.tiers !== undefined) {
            if (!Array.isArray(pricing.tiers) || pricing.tiers.length === 0) throw new Error(label + ".pricing.tiers must be a non-empty array")
            let expectedMin = 0
            pricing.tiers.forEach((tier: any, index: number) => {
              if (tier.min_prompt_tokens !== expectedMin) throw new Error(label + ".pricing.tiers[" + index + "] must start at " + expectedMin + " (contiguous, ordered)")
              if (tier.max_prompt_tokens !== null && (!Number.isSafeInteger(tier.max_prompt_tokens) || tier.max_prompt_tokens <= tier.min_prompt_tokens)) throw new Error(label + ".pricing.tiers[" + index + "] has an invalid upper bound")
              if (index + 1 < pricing.tiers.length && tier.max_prompt_tokens !== pricing.tiers[index + 1].min_prompt_tokens) throw new Error(label + ".pricing.tiers[" + index + "] is not contiguous with the next tier")
              if (index === pricing.tiers.length - 1 && tier.max_prompt_tokens !== null) throw new Error(label + ".pricing.tiers: the last tier must be unbounded")
              if (typeof tier.rate_multiplier !== "number" || !(tier.rate_multiplier > 0)) throw new Error(label + ".pricing.tiers[" + index + "].rate_multiplier must be positive")
              expectedMin = tier.max_prompt_tokens ?? expectedMin
            })
          }
          if (pricing.verified_at !== undefined && pricing.verified_at !== null && Number.isNaN(Date.parse(pricing.verified_at))) throw new Error(label + ".pricing.verified_at must be an ISO timestamp")
        }
        const limits = model.limits ?? {}
        assertOptionalLimit(limits.context_tokens, label + ".limits.context_tokens")
        assertOptionalLimit(limits.output_tokens, label + ".limits.output_tokens")
        for (const flag of ["tool_call", "input_text", "output_text"] as const) {
          if (model.capabilities?.[flag] !== undefined && typeof model.capabilities[flag] !== "boolean") throw new Error(label + ".capabilities." + flag + " must be boolean")
        }
        if (model.verified_at !== undefined && model.verified_at !== null && Number.isNaN(Date.parse(model.verified_at))) throw new Error(label + ".verified_at must be an ISO timestamp")
        return {
          model_id: modelID,
          model_name: model.model_name === undefined ? undefined : assertString(model.model_name, label + ".model_name", 120),
          variant: model.variant,
          limits,
          capabilities: model.capabilities ?? {},
          max_retries: model.max_retries,
          cache_ttl: model.cache_ttl,
          governance,
          pricing,
          provenance: model.provenance ?? "user_pinned",
          verified_at: model.verified_at ?? null,
        }
      }),
    }
  })
  return { version: 1, providers }
}

export async function readProvidersRegistry(workspaceRoot: string): Promise<ProvidersRegistry | null> {
  const file = providersFilePath(workspaceRoot)
  try {
    const info = await stat(file)
    if (info.size > MAX_BYTES) throw new Error("providers.json exceeds " + MAX_BYTES + " bytes")
    return validateProvidersRegistry(JSON.parse(await readFile(file, "utf8")))
  } catch (error: any) {
    if (error?.code === "ENOENT") return null
    if (error instanceof SyntaxError) throw new Error("providers.json is malformed JSON")
    throw error
  }
}

/**
 * Proposal from discovery/auto-pull. It is returned, never applied: the caller
 * must show it to the user, and only an explicit user action writes it.
 * User-declared entries always win over a proposal.
 */
export function proposeMetadata(
  registry: ProvidersRegistry,
  proposal: { provider_id: string; model_id: string; patch: Partial<ProviderModelEntry>; provenance: Provenance; verified_at: string | null },
): { applied: false; proposal: ProviderModelEntry; conflicts: string[] } {
  const provider = registry.providers.find((entry) => entry.provider_id === proposal.provider_id)
  const existing = provider?.models.find((entry) => entry.model_id === proposal.model_id)
  const conflicts = existing
    ? Object.keys(proposal.patch).filter((key) => key in existing && (existing as any)[key] !== undefined)
    : []
  return {
    applied: false,
    proposal: {
      model_id: proposal.model_id,
      variant: existing?.variant ?? "chat",
      ...(existing ?? {}),
      ...proposal.patch,
      provenance: proposal.provenance,
      verified_at: proposal.verified_at,
    } as ProviderModelEntry,
    conflicts,
  }
}

/** Convert one registry model into a Phase 4A registration. Unknown limits stay unknown. */
export function toModelRegistration(provider: ProviderEntry, model: ProviderModelEntry): ModelRegistration {
  const limits = model.limits ?? {}
  return {
    model_id: model.model_id,
    provider: provider.provider_id,
    variant: model.variant,
    provenance: model.provenance ?? "user_pinned",
    advertised: { context_tokens: limits.context_tokens ?? "unknown", output_tokens: limits.output_tokens ?? "unknown" },
    effective: { context_tokens: limits.context_tokens ?? "unknown", output_tokens: limits.output_tokens ?? "unknown" },
    capabilities: { tool_call: model.capabilities?.tool_call ?? false, input_text: model.capabilities?.input_text ?? true, output_text: model.capabilities?.output_text ?? true },
    availability: "available",
    verified_at: model.verified_at ?? null,
    ttl_seconds: 86_400,
    governance: {
      training: model.governance?.training ?? "deny",
      zero_data_retention: model.governance?.zero_data_retention ?? "allow",
      data_region: model.governance?.data_region ?? null,
    },
    cost_usd_per_1m_tokens: model.pricing?.input_usd_per_million ?? null,
  }
}

/** Build a Phase 4A ModelRegistry from a validated providers.json document. */
export function buildModelRegistry(
  registry: ProvidersRegistry,
  hiddenSmallModel: ModelRegistration | null = null,
): ModelRegistry {
  const models: ModelRegistration[] = []
  for (const provider of registry.providers) {
    for (const model of provider.models) {
      models.push(toModelRegistration(provider, model))
    }
  }
  return { version: 1, models, hidden_small_model: hiddenSmallModel }
}
