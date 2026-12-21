/**
 * Cold-start model eligibility and deterministic selection (Gate 2 / Phase 4A).
 *
 * Pure domain logic: no filesystem, network or runtime access. Every route
 * decision is deterministic, explainable and grounded in provenance; unknown
 * limits remain UNKNOWN and a required-but-unverified capability is refused
 * rather than filled with generic defaults.
 *
 * Governance constraints (training, ZDR, data region) and user policy are
 * hard filters: an ineligible route is rejected even when it is the only
 * route available. Existing profile model defaults are never overridden by
 * this module; they are inputs to it.
 */

export type ModelVariant = "summary" | "title" | "compaction" | "chat" | "coding" | "reasoning" | "embedding"
export type ModelAvailability = "available" | "degraded" | "unavailable" | "unknown"
export type Provenance = "verified_catalog" | "uncatalogued_fallback" | "user_pinned"
export type Eligibility = "eligible" | "ineligible" | "unknown"

export interface ModelLimit {
  context_tokens?: number | "unknown"
  output_tokens?: number | "unknown"
}

export interface ModelCapability {
  tool_call: boolean
  input_text: boolean
  output_text: boolean
}

export interface ModelRegistration {
  /** Stable route id used for selection and attestation. */
  model_id: string
  provider: string
  variant: ModelVariant
  /** Where this entry came from. Uncatalogued fallback metadata is NOT verified capability. */
  provenance: Provenance
  advertised: ModelLimit
  /** Limits last independently verified by smoke test + provider ground truth; unknown until then. */
  effective: ModelLimit
  capabilities: ModelCapability
  availability: ModelAvailability
  /** Last time limits/capabilities were independently verified. Stale = do not trust for routing. */
  verified_at: string | null
  /** Maximum age (seconds) after which effective limits are treated as unknown. */
  ttl_seconds: number
  /** Hard governance constraints. Reject the route if any is unsatisfied. */
  governance: {
    training: "allow" | "deny"
    zero_data_retention: "require" | "allow" | "deny"
    data_region: string[] | null
  }
  /** Cost estimate per 1M tokens in USD; null means unknown cost, never zero. */
  cost_usd_per_1m_tokens: number | null
}

export interface SelectionRequest {
  model_id?: string | null
  variant: ModelVariant
  min_context_tokens?: number | null
  min_output_tokens?: number | null
  require_tools?: boolean | null
  allow_training?: boolean | null
  require_zero_data_retention?: boolean | null
  require_region?: string | null
  /** When true, prefer cheapest qualifying route; otherwise prefer largest effective capacity. */
  cost_prefer?: boolean | null
}

export interface SelectionResult {
  selected: ModelRegistration | null
  reason: string
  considered: Array<{ model_id: string; provider: string; verdict: Eligibility; blockers: string[] }>
}

export interface ModelRegistry {
  version: 1
  models: ModelRegistration[]
  hidden_small_model: ModelRegistration | null
}

function isStale(registration: ModelRegistration, now = new Date().toISOString()): boolean {
  if (!registration.verified_at) return true
  const ageMs = Date.now() - Date.parse(registration.verified_at)
  return ageMs > registration.ttl_seconds * 1000 || Number.isNaN(ageMs)
}

function eligible(registration: ModelRegistration, request: SelectionRequest, blockers: string[]): boolean {
  if (registration.provenance === "uncatalogued_fallback") blockers.push("uncatalogued_fallback_metadata_not_verified_capability")
  if (registration.availability !== "available") blockers.push("availability_not_available")
  if (isStale(registration)) blockers.push("limits_stale_since_" + (registration.verified_at ?? "never"))
  // Governance hard filters (never waived). allow_training=false means the route
  // must explicitly deny training; silence is not consent.
  if (request.allow_training === false && registration.governance.training !== "deny") blockers.push("training_denied_by_policy")
  if (request.require_zero_data_retention === true && registration.governance.zero_data_retention !== "require")
    blockers.push("zero_data_retention_required_but_not_provided")
  if (request.require_region) {
    // data_region === null means unrestricted; an empty array serves no region.
    if (registration.governance.data_region !== null && !registration.governance.data_region.includes(request.require_region))
      blockers.push("data_region_not_served")
  }
  // Capacity filters against verified effective limits only.
  if (request.min_context_tokens != null && (registration.effective.context_tokens ?? "unknown") !== "unknown") {
    if (Number(registration.effective.context_tokens) < request.min_context_tokens) blockers.push("effective_context_tokens_insufficient")
  }
  if (request.min_output_tokens != null && (registration.effective.output_tokens ?? "unknown") !== "unknown") {
    if (Number(registration.effective.output_tokens) < request.min_output_tokens) blockers.push("effective_output_tokens_insufficient")
  }
  if (request.require_tools === true && !registration.capabilities.tool_call) blockers.push("tool_call_not_verified")
  return blockers.length === 0
}

function rank(candidates: ModelRegistration[], request: SelectionRequest, hiddenSmallModel: ModelRegistration | null): ModelRegistration[] {
  const maintenance = request.variant === "summary" || request.variant === "title" || request.variant === "compaction"
  return candidates.slice().sort((a, b) => {
    // The pinned hidden small model is preferred for maintenance calls.
    if (maintenance && hiddenSmallModel) {
      const aSmall = a.model_id === hiddenSmallModel.model_id && a.provider === hiddenSmallModel.provider
      const bSmall = b.model_id === hiddenSmallModel.model_id && b.provider === hiddenSmallModel.provider
      if (aSmall !== bSmall) return aSmall ? -1 : 1
    }
    if (request.cost_prefer) {
      const ca = a.cost_usd_per_1m_tokens ?? Infinity
      const cb = b.cost_usd_per_1m_tokens ?? Infinity
      if (ca !== cb) return ca < cb ? -1 : 1
    } else {
      const la = Number(a.effective.context_tokens ?? 0)
      const lb = Number(b.effective.context_tokens ?? 0)
      if (la !== lb) return lb - la
    }
    return a.model_id < b.model_id ? -1 : a.model_id > b.model_id ? 1 : 0
  })
}

export function emptyModelRegistry(hiddenSmallModel: ModelRegistration | null = null): ModelRegistry {
  return { version: 1, models: [], hidden_small_model: hiddenSmallModel }
}

export function registerModel(registry: ModelRegistry, registration: ModelRegistration): ModelRegistry {
  if (!/^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(registration.model_id)) throw new Error("invalid model id '" + registration.model_id + "'")
  if (registry.models.some((entry) => entry.model_id === registration.model_id && entry.provider === registration.provider))
    throw new Error("model already registered: " + registration.model_id + "@" + registration.provider)
  registry.models.push({ ...registration })
  return registry
}

export function selectModel(registry: ModelRegistry, request: SelectionRequest): SelectionResult {
  const considered: Array<{ model_id: string; provider: string; verdict: Eligibility; blockers: string[] }> = []
  const candidates: ModelRegistration[] = []

  for (const registration of registry.models) {
    const blockers: string[] = []
    // A route is only a candidate for the variant it is registered for; a
    // coding route never answers a summary request, and vice versa.
    if (registration.variant !== request.variant) {
      considered.push({ model_id: registration.model_id, provider: registration.provider, verdict: "unknown", blockers: ["variant_mismatch_" + registration.variant] })
      continue
    }
    const ok = eligible(registration, request, blockers)
    considered.push({ model_id: registration.model_id, provider: registration.provider, verdict: ok ? "eligible" : "ineligible", blockers })
    if (ok) candidates.push(registration)
  }

  if (request.variant === "summary" || request.variant === "title" || request.variant === "compaction") {
    const small = registry.hidden_small_model
    if (small) {
      const blockers: string[] = []
      const ok = eligible(small, request, blockers)
      considered.push({ model_id: small.model_id, provider: small.provider, verdict: ok ? "eligible" : "ineligible", blockers })
      if (ok) candidates.push(small)
    }
  } else if (registry.hidden_small_model) {
    // The hidden small model is never eligible for non-maintenance variants.
    considered.push({ model_id: registry.hidden_small_model.model_id, provider: registry.hidden_small_model.provider, verdict: "unknown", blockers: ["variant_mismatch_maintenance_only"] })
  }

  const selected = rank(candidates, request, registry.hidden_small_model)[0] ?? null
  const reason = selected
    ? "selected " + selected.model_id + "@" + selected.provider + " (" + selected.provenance + ")"
    : "no eligible route for variant " + request.variant
  return { selected, reason, considered }
}

/** Assert the actual model used by an inference matches the selected route. */
export function assertActualModel(actualModelId: string, actualProvider: string, selected: SelectionResult): void {
  if (!selected.selected) throw new Error("no route was selected; actual model " + actualModelId + " must not be used")
  if (selected.selected.model_id !== actualModelId || selected.selected.provider !== actualProvider) {
    throw new Error("MODEL_SUBSTITUTION: selected " + selected.selected.model_id + "@" + selected.selected.provider
      + " but actual model was " + actualModelId + "@" + actualProvider)
  }
}

export function explainLimit(limit: ModelLimit | undefined): string {
  if (!limit) return "undeclared"
  const context = limit.context_tokens ?? "unknown"
  const output = limit.output_tokens ?? "unknown"
  return "context=" + context + ", output=" + output
}
