import { expect, test } from "bun:test"
import { allocate, deriveEmpiricalPolicyRule, runExperiment, type TaskRequirements } from "../../lib/model-allocation"
import type { ModelRegistration } from "../../lib/model-eligibility"

const now = new Date().toISOString()

function route(overrides: Partial<ModelRegistration> = {}): ModelRegistration {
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
    governance: { training: "deny", zero_data_retention: "require", data_region: null },
    cost_usd_per_1m_tokens: 3,
    ...overrides,
  }
}

const requirements: TaskRequirements = { category: "coding", min_context_tokens: 100_000, require_tools: true }

test("fixed policy is parity baseline and needs a registered route", () => {
  const registry = [route(), route({ model_id: "coder", cost_usd_per_1m_tokens: 1 })]
  expect(allocate({ policy: "fixed", fixed_route: "coder", requirements, registry, evidence: {} }).selected_route).toBe("coder")
  expect(allocate({ policy: "fixed", fixed_route: "missing", requirements, registry, evidence: {} }).selected_route).toBeNull()
  expect(allocate({ policy: "fixed", requirements, registry, evidence: {} }).selected_route).toBeNull()
})

test("Stage A selects the first requirement-eligible route deterministically", () => {
  const registry = [route({ model_id: "small", effective: { context_tokens: 8_000, output_tokens: 1_000 } }), route({ model_id: "big" })]
  const first = allocate({ policy: "stage_a", requirements, registry, evidence: {} })
  expect(first.selected_route).toBe("big")
  expect(first.considered.find((entry) => entry.model_id === "small")?.blockers).toContain("effective_context_tokens_insufficient")
  expect(allocate({ policy: "stage_a", requirements, registry, evidence: {} })).toEqual(first)
  // No eligible route is refused, not defaulted.
  expect(allocate({ policy: "stage_a", requirements, registry: [route({ model_id: "small", effective: { context_tokens: 8_000, output_tokens: 1_000 } })], evidence: {} }).selected_route).toBeNull()
})

test("Stage B never ranks without measured evidence, and uses only measured cost when present", () => {
  const registry = [route({ model_id: "pricey", cost_usd_per_1m_tokens: 9 }), route({ model_id: "cheap", cost_usd_per_1m_tokens: 1 })]
  const unmeasured = allocate({ policy: "stage_b", requirements, registry, evidence: {} })
  expect(unmeasured.selected_route).toBeNull()
  expect(unmeasured.reason).toContain("no measured evidence")
  const measured = allocate({
    policy: "stage_b",
    requirements,
    registry,
    evidence: { measured_at: now, sample_count: 5, category_success_rate: { coding: 0.9 }, cost_usd_per_success: 0.1 },
  })
  expect(measured.selected_route).toBe("cheap")
})

test("the experiment is deterministic and reports unmeasured metrics as null", () => {
  const tasks: TaskRequirements[] = [
    { category: "coding" }, { category: "testing" }, { category: "review" }, { category: "planning" },
  ]
  const registry = [route(), route({ model_id: "coder", cost_usd_per_1m_tokens: 1 })]
  const spec = { policy: "fixed" as const, fixed_route: "default", tasks, initial_registry: registry, evidence: {} }
  const a = runExperiment(spec)
  const b = runExperiment(spec)
  expect(a).toEqual(b)
  // With no measured success rate every task fails to complete; metrics are not invented.
  expect(a.completions).toBe(0)
  expect(a.reliability).toBe(0)
  expect(a.mean_latency_ms).toBeNull()
  expect(a.cost_usd).not.toBeNull()

  const evidenced = runExperiment({ ...spec, evidence: { measured_at: now, sample_count: 3, category_success_rate: { coding: 1, testing: 1, review: 1, planning: 1 }, mean_latency_ms: 500 } })
  expect(evidenced.completions).toBe(4)
  expect(evidenced.reliability).toBe(1)
  expect(evidenced.mean_latency_ms).toBe(500)
})

test("policies are compared under identical tasks and registry (parity)", () => {
  const tasks: TaskRequirements[] = [{ category: "coding" }, { category: "coding" }]
  const registry = [route(), route({ model_id: "coder", cost_usd_per_1m_tokens: 1, effective: { context_tokens: 200_000, output_tokens: 32_000 } })]
  const evidence = { measured_at: now, sample_count: 2, category_success_rate: { coding: 0.5 }, mean_latency_ms: 400 }
  const fixed = runExperiment({ policy: "fixed", fixed_route: "default", tasks, initial_registry: registry, evidence })
  const stageA = runExperiment({ policy: "stage_a", tasks, initial_registry: registry, evidence })
  const stageB = runExperiment({ policy: "stage_b", tasks, initial_registry: registry, evidence })
  expect(fixed.spec.tasks).toBe(stageA.spec.tasks)
  expect(stageA.allocations.map((entry) => entry.policy)).toEqual(["stage_a", "stage_a"])
  expect(stageB.allocations[0].selected_route).toBe("coder")
})

test("empirical policy rules retain profile defaults when stale, low-confidence, or mismatched", () => {
  const candidates = [
    { model_id: "coder", sample_count: 10, verified_success_rate: 0.9, mean_cost_usd: 0.05 },
    { model_id: "default", sample_count: 10, verified_success_rate: 0.8, mean_cost_usd: 0.08 },
  ]
  const fresh = deriveEmpiricalPolicyRule({
    category: "coding",
    candidates,
    fallback_profile_default: "default",
    measured_at: now,
    now,
  })
  expect(fresh.recommended_route).toBe("coder")
  expect(fresh.confidence).toBe("medium")

  const rollback = deriveEmpiricalPolicyRule({
    category: "coding",
    candidates,
    fallback_profile_default: "default",
    measured_at: now,
    actual_model_mismatch: true,
    now,
  })
  expect(rollback.recommended_route).toBe("default")
  expect(rollback.reason).toContain("ROLLBACK_TO_PROFILE_DEFAULT")

  const stale = deriveEmpiricalPolicyRule({
    category: "coding",
    candidates,
    fallback_profile_default: "default",
    measured_at: "2020-01-01T00:00:00.000Z",
    now,
  })
  expect(stale.recommended_route).toBe("default")
  expect(stale.confidence).toBe("stale")

  const lowN = deriveEmpiricalPolicyRule({
    category: "coding",
    candidates: [{ model_id: "coder", sample_count: 2, verified_success_rate: 1, mean_cost_usd: 0.01 }],
    fallback_profile_default: "default",
    measured_at: now,
    now,
  })
  expect(lowN.recommended_route).toBe("default")
  expect(lowN.confidence).toBe("low")
})
