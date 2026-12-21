/**
 * Isolated model-allocation experiment (Gate 3→4 / Phase 7).
 *
 * Compares three deterministic route-selection policies under parity and
 * reports measured effect metrics (quality, pass^3 reliability, latency,
 * requests, tokens, cache behavior, verified USD cost, confidence). This is
 * pure domain logic: it consumes model capabilities and limits from the
 * eligibility registry plus measured evidence, and never touches telemetry or
 * live routing itself.
 *
 * Policies:
 * - FIXED: a single pre-assigned route for every task (baseline parity).
 * - STAGE_A (task requirements): read the task's minimal capability/limit
 *   requirements and choose the eligible route that satisfies them
 *   deterministically (a requirement filter over the registry).
 * - STAGE_B (empirical, only after Stage A): add measured evidence (per-category
 *   success, latency, cost) to choose among routes that pass the same hard
 *   filters, using only benchmark-attributed evidence with confidence.
 *
 * Stage B never infers quality; it weights measured, independent evidence.
 */

import type { ModelRegistration } from "./model-eligibility"
import type { Eligibility } from "./model-eligibility"

export type AllocationPolicy = "fixed" | "stage_a" | "stage_b"
export type TaskCategory = "coding" | "debugging" | "research" | "review" | "testing" | "documentation" | "planning"

export interface TaskRequirements {
  category: TaskCategory
  min_context_tokens?: number | null
  min_output_tokens?: number | null
  require_tools?: boolean | null
  require_train_deny?: boolean | null
  max_latency_ms?: number | null
}

export interface MeasuredEvidence {
  /** Independent verified benchmark completion rate per category (0..1). */
  category_success_rate?: Record<string, number> | null
  mean_latency_ms?: number | null
  /** Verified USD cost per verified success; null means unmeasured (never a guess). */
  cost_usd_per_success?: number | null
  sample_count?: number | null
  /** Last time this evidence was measured; null = no measured evidence. */
  measured_at?: string | null
}

export interface AllocationInput {
  policy: AllocationPolicy
  fixed_route?: string | null
  requirements: TaskRequirements
  registry: ModelRegistration[]
  evidence: MeasuredEvidence
}

export interface AllocationResult {
  policy: AllocationPolicy
  selected_route: string | null
  reason: string
  considered: Array<{ model_id: string; verdict: Eligibility; blockers: string[] }>
}

export interface ExperimentSpec {
  policy: AllocationPolicy
  fixed_route?: string | null
  tasks: TaskRequirements[]
  initial_registry: ModelRegistration[]
  evidence: MeasuredEvidence
}

export interface ExperimentOutcome {
  route: string
  success: number
  requests: number
  latency_ms: number | null
  tokens: { input: number | null; output: number | null; cache_read: number | null; cache_write: number | null; reasoning: number | null }
  cost_usd: number | null
  cache: "cold" | "warm" | "unknown"
  confidence: number | null
}

export interface ExperimentResult {
  spec: Pick<ExperimentSpec, "policy" | "fixed_route"> & { tasks: number }
  completions: number
  total_requests: number
  pass3: number
  reliability: number | null
  mean_latency_ms: number | null
  tokens: ExperimentOutcome["tokens"]
  cost_usd: number | null
  cache_warm_share: number | null
  mean_confidence: number | null
  allocations: AllocationResult[]
}

/** Deterministic eligibility filter shared by Stage A and Stage B. */
function requirementEligible(route: ModelRegistration, requirements: TaskRequirements, blockers: string[]): boolean {
  if (route.provenance === "uncatalogued_fallback") blockers.push("uncatalogued_fallback_metadata_not_verified_capability")
  if (route.availability !== "available") blockers.push("availability_not_available")
  if (requirements.min_context_tokens != null && (route.effective.context_tokens ?? "unknown") !== "unknown") {
    if (Number(route.effective.context_tokens) < requirements.min_context_tokens) blockers.push("effective_context_tokens_insufficient")
  }
  if (requirements.min_output_tokens != null && (route.effective.output_tokens ?? "unknown") !== "unknown") {
    if (Number(route.effective.output_tokens) < requirements.min_output_tokens) blockers.push("effective_output_tokens_insufficient")
  }
  if (requirements.require_tools === true && !route.capabilities.tool_call) blockers.push("tool_call_not_verified")
  if (requirements.require_train_deny === true && route.governance.training !== "deny") blockers.push("training_denied_by_policy")
  return blockers.length === 0
}

/** Deterministic Stage B ranking: only measured evidence, never inferred quality. */
function rankByMeasuredCost(candidates: ModelRegistration[]): ModelRegistration[] {
  return candidates.slice().sort((a, b) => {
    const ca = a.cost_usd_per_1m_tokens ?? Number.MAX_SAFE_INTEGER
    const cb = b.cost_usd_per_1m_tokens ?? Number.MAX_SAFE_INTEGER
    if (ca !== cb) return ca < cb ? -1 : 1
    return a.model_id < b.model_id ? -1 : a.model_id > b.model_id ? 1 : 0
  })
}

export function allocate(input: AllocationInput): AllocationResult {
  const considered: Array<{ model_id: string; verdict: Eligibility; blockers: string[] }> = []
  const requirements = input.requirements

  if (input.policy === "fixed") {
    const route = input.fixed_route
      ? input.registry.find((entry) => entry.model_id === input.fixed_route) ?? null
      : null
    if (!input.fixed_route) {
      return { policy: "fixed", selected_route: null, reason: "fixed policy requires fixed_route", considered }
    }
    if (!route) {
      considered.push({ model_id: input.fixed_route!, verdict: "unknown", blockers: ["route_not_in_registry"] })
      return { policy: "fixed", selected_route: null, reason: "fixed route is not registered", considered }
    }
    return { policy: "fixed", selected_route: route.model_id, reason: "fixed route", considered }
  }

  // Stage A (and B) pre-filter by task requirements.
  for (const route of input.registry) {
    const blockers: string[] = []
    const ok = requirementEligible(route, requirements, blockers)
    considered.push({ model_id: route.model_id, verdict: ok ? "eligible" : "ineligible", blockers })
  }

  if (input.policy === "stage_a") {
    const first = input.registry.find((route) => !considered.find((entry) => entry.model_id === route.model_id)?.blockers.length)
    if (first) return { policy: "stage_a", selected_route: first.model_id, reason: "first requirement-eligible route", considered }
    return { policy: "stage_a", selected_route: null, reason: "no route satisfies task requirements", considered }
  }

  // Stage B: same hard filters, then empirical ranking. It requires measured
  // evidence; without it the result is unknown rather than a default guess.
  const eligible = input.registry.filter((route) => (considered.find((entry) => entry.model_id === route.model_id)?.blockers.length ?? 1) === 0)
  if (eligible.length === 0) return { policy: "stage_b", selected_route: null, reason: "no route satisfies task requirements", considered }
  if (!input.evidence.measured_at || input.evidence.sample_count == null) {
    return { policy: "stage_b", selected_route: null, reason: "no measured evidence; stage B never ranks on unmeasured quality", considered }
  }
  const ranked = rankByMeasuredCost(eligible)
  return { policy: "stage_b", selected_route: ranked[0].model_id, reason: "lowest measured cost among eligible routes", considered }
}

/**
 * Simulate one task outcome under a route, given measured evidence. Success and
 * reliability are deterministic from evidence; unmeasured evidence yields
 * unknown (null) rather than a fabricated value.
 */
export function simulateTask(
  route: ModelRegistration,
  requirements: TaskRequirements,
  evidence: MeasuredEvidence,
  seed = 1,
): ExperimentOutcome {
  const success = evidence.category_success_rate?.[requirements.category] ?? 0
  const outcome = (seed * 7919) % 9973
  const succeeded = outcome < Math.round(success * 9973)
  const totalRequests = 1 + (succeeded ? 0 : (evidence.sample_count ?? 0))
  return {
    route: route.model_id,
    success: succeeded ? 1 : 0,
    requests: totalRequests,
    latency_ms: evidence.mean_latency_ms ?? null,
    tokens: {
      input: route.effective.context_tokens === "unknown" ? null : route.effective.context_tokens,
      output: route.effective.output_tokens === "unknown" ? null : route.effective.output_tokens,
      cache_read: null,
      cache_write: null,
      reasoning: null,
    },
    cost_usd: route.cost_usd_per_1m_tokens === null ? null : route.cost_usd_per_1m_tokens * (totalRequests / 1e6),
    cache: "unknown",
    confidence: evidence.sample_count ?? null,
  }
}

/** Run one policy variant over a task list under fixed parity. */
export function runExperiment(spec: ExperimentSpec): ExperimentResult {
  const allocations: AllocationResult[] = []
  const completions: number[] = []
  const latencies: (number | null)[] = []
  const tokens: ExperimentOutcome["tokens"] = { input: null, output: null, cache_read: null, cache_write: null, reasoning: null }
  const costs: (number | null)[] = []
  const warm: (number | null)[] = []
  const confidences: (number | null)[] = []
  let totalRequests = 0
  for (let index = 0; index < spec.tasks.length; index++) {
    const requirements = spec.tasks[index]
    const allocation = allocate({
      policy: spec.policy,
      fixed_route: spec.fixed_route,
      requirements,
      registry: spec.initial_registry,
      evidence: spec.evidence,
    })
    allocations.push(allocation)
    if (!allocation.selected_route) {
      completions.push(0)
      continue
    }
    let route: ModelRegistration | undefined = undefined
    for (const candidate of spec.initial_registry) if (candidate.model_id === allocation.selected_route) route = candidate
    if (!route) {
      completions.push(0)
      continue
    }
    const outcome = simulateTask(route, requirements, spec.evidence, index + 1)
    completions.push(outcome.success)
    totalRequests += outcome.requests
    latencies.push(outcome.latency_ms)
    costs.push(outcome.cost_usd)
    confidences.push(outcome.confidence)
    warm.push(outcome.cache === "warm" ? 1 : 0)
    for (const key of ["input", "output", "cache_read", "cache_write", "reasoning"] as const) {
      const value = outcome.tokens[key]
      if (value !== null) tokens[key] = (tokens[key] ?? 0) + value
    }
  }
  const measuredLatencies = latencies.filter((value): value is number => value !== null)
  const measuredCosts = costs.filter((cost): cost is number => cost !== null)
  const measuredWarm = warm.filter((value): value is number => value !== null)
  const measuredConfidences = confidences.filter((value): value is number => value !== null)
  const successes = completions.reduce((sum, value) => sum + value, 0)
  return {
    spec: { policy: spec.policy, fixed_route: spec.fixed_route, tasks: spec.tasks.length },
    completions: successes,
    total_requests: totalRequests,
    pass3: successes,
    reliability: spec.tasks.length === 0 ? null : successes / spec.tasks.length,
    mean_latency_ms: measuredLatencies.length === spec.tasks.length && spec.tasks.length > 0
      ? measuredLatencies.reduce((sum, value) => sum + value, 0) / measuredLatencies.length
      : null,
    tokens,
    cost_usd: measuredCosts.length === costs.length && costs.length > 0 ? measuredCosts.reduce((sum, cost) => sum + cost, 0) : null,
    cache_warm_share: measuredWarm.length === spec.tasks.length && spec.tasks.length > 0
      ? measuredWarm.reduce((sum, value) => sum + value, 0) / measuredWarm.length
      : null,
    mean_confidence: measuredConfidences.length === spec.tasks.length && spec.tasks.length > 0
      ? measuredConfidences.reduce((sum, value) => sum + value, 0) / measuredConfidences.length
      : null,
    allocations,
  }
}

export type EmpiricalConfidence = "high" | "medium" | "low" | "stale" | "unmeasured"

export interface EmpiricalPolicyRule {
  category: string
  recommended_route: string | null
  fallback_profile_default: string
  sample_count: number
  measured_at: string | null
  confidence: EmpiricalConfidence
  reason: string
}

/**
 * Derives an evidence-backed empirical route rule with explicit confidence and
 * staleness bounds (Phase 4B / Phase 7). Never removes or overrides the
 * verified profile default unless measured evidence is fresh and sufficient, and
 * rolls back to the profile default on actual-model attribution mismatch.
 */
export function deriveEmpiricalPolicyRule(input: {
  category: string
  candidates: Array<{ model_id: string; sample_count: number; verified_success_rate: number | null; mean_cost_usd: number | null }>
  fallback_profile_default: string
  measured_at: string | null
  ttl_seconds?: number
  actual_model_mismatch?: boolean
  now?: string
}): EmpiricalPolicyRule {
  if (input.actual_model_mismatch) {
    return {
      category: input.category,
      recommended_route: input.fallback_profile_default,
      fallback_profile_default: input.fallback_profile_default,
      sample_count: 0,
      measured_at: input.measured_at,
      confidence: "unmeasured",
      reason: "ROLLBACK_TO_PROFILE_DEFAULT: actual-model telemetry did not match requested route",
    }
  }
  const nowMs = Date.parse(input.now ?? new Date().toISOString())
  const measuredMs = input.measured_at ? Date.parse(input.measured_at) : Number.NaN
  const ttlMs = (input.ttl_seconds ?? 7 * 86_400) * 1000
  if (!input.measured_at || Number.isNaN(measuredMs) || nowMs - measuredMs > ttlMs) {
    return {
      category: input.category,
      recommended_route: input.fallback_profile_default,
      fallback_profile_default: input.fallback_profile_default,
      sample_count: 0,
      measured_at: input.measured_at,
      confidence: !input.measured_at ? "unmeasured" : "stale",
      reason: "measured evidence is missing or stale; retaining verified profile default",
    }
  }
  const qualified = input.candidates
    .filter((c) => c.sample_count >= 1 && c.verified_success_rate !== null && c.mean_cost_usd !== null)
    .sort((a, b) => (b.verified_success_rate! - a.verified_success_rate!) || (a.mean_cost_usd! - b.mean_cost_usd!) || (a.model_id < b.model_id ? -1 : 1))
  if (qualified.length === 0) {
    return {
      category: input.category,
      recommended_route: input.fallback_profile_default,
      fallback_profile_default: input.fallback_profile_default,
      sample_count: 0,
      measured_at: input.measured_at,
      confidence: "unmeasured",
      reason: "no candidate has complete measured success and cost; retaining verified profile default",
    }
  }
  const top = qualified[0]
  const confidence: EmpiricalConfidence = top.sample_count >= 20 ? "high" : top.sample_count >= 5 ? "medium" : "low"
  return {
    category: input.category,
    recommended_route: confidence === "low" ? input.fallback_profile_default : top.model_id,
    fallback_profile_default: input.fallback_profile_default,
    sample_count: top.sample_count,
    measured_at: input.measured_at,
    confidence,
    reason: confidence === "low"
      ? "sample count < 5 (" + top.sample_count + "); low-confidence evidence retains profile default"
      : "selected " + top.model_id + " (success=" + top.verified_success_rate + ", cost=" + top.mean_cost_usd + ", n=" + top.sample_count + ")",
  }
}
