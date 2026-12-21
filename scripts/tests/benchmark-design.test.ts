import { expect, test } from "bun:test"
import {
  assertParity,
  categoryReport,
  compareArms,
  estimateArm,
  hashJson,
  preRegister,
  signFlipP,
  type ArmOutcome,
  type ParityDeclaration,
} from "../../lib/benchmark-design"

const parity: ParityDeclaration = {
  runtime_version: "2.5.1",
  model_tier: "default",
  tool_profile: "general",
  code_mode: "disabled",
  subagent_exposure: "disabled",
  verification: "identical",
  remediation_cap: 2,
  retry_cap: 2,
}

function outcome(overrides: Partial<ArmOutcome> = {}): ArmOutcome {
  return {
    fixture_id: "f-1",
    category: "coding",
    arm: "SA-Verified",
    trial: 1,
    verified_success: true,
    cost_usd: 1,
    latency_ms: 1000,
    cache: "cold",
    window_id: "w-1",
    runtime_version: "2.5.1",
    model_tier: "default",
    tool_profile: "general",
    ...overrides,
  }
}

const categories = ["coding", "debugging", "research", "review", "testing", "documentation", "planning"]

test("the pre-registration hash is stable under nested key reordering", () => {
  const a = hashJson({ alpha: 0.05, parity: { runtime: "2.5.1", caps: { retry: 2, remediation: 1 } }, categories: ["a", "b"] })
  const b = hashJson({ categories: ["a", "b"], parity: { caps: { remediation: 1, retry: 2 }, runtime: "2.5.1" }, alpha: 0.05 })
  expect(a).toBe(b)
  expect(a).not.toBe(hashJson({ alpha: 0.06, parity: { runtime: "2.5.1", caps: { retry: 2, remediation: 1 } }, categories: ["a", "b"] }))
})

test("pre-registration requires seven categories, 21/35 fixtures and records immutable endpoints", () => {
  const registered = preRegister({
    screening_fixtures: 21,
    confirmation_fixtures: 35,
    trials_per_fixture_arm: 3,
    categories,
    alpha: 0.05,
    correction: "holm",
    parity,
    registered_at: "2026-12-18T00:00:00.000Z",
  })
  expect(registered.primary_endpoints).toEqual(["completion_rate", "expected_usd_per_verified_success"])
  expect(registered.content_hash).toMatch(/^h[0-9a-f]{8}$/)
  expect(() => preRegister({ screening_fixtures: 20, confirmation_fixtures: 35, trials_per_fixture_arm: 3, categories, alpha: 0.05, correction: "holm", parity, registered_at: "x" }))
    .toThrow("at least 21")
  expect(() => preRegister({ screening_fixtures: 21, confirmation_fixtures: 35, trials_per_fixture_arm: 3, categories: categories.slice(0, 6), alpha: 0.05, correction: "holm", parity, registered_at: "x" }))
    .toThrow("seven categories")
})

test("parity drift between arms invalidates the comparison", () => {
  const violations = assertParity([
    outcome(),
    outcome({ arm: "DA", runtime_version: "2.6.0" }),
    outcome({ arm: "FA", tool_profile: "restricted" }),
  ], parity)
  expect(violations).toHaveLength(2)
  expect(violations[0]).toContain("runtime 2.6.0")
  expect(violations[1]).toContain("tool profile restricted")
})

test("arm estimates keep unmeasured cost null and compute cost per verified success", () => {
  const rows = [
    outcome({ trial: 1, verified_success: true, cost_usd: 2 }),
    outcome({ trial: 2, verified_success: false, cost_usd: 2 }),
    outcome({ trial: 3, verified_success: true, cost_usd: null }),
  ]
  const unknown = estimateArm(rows, "SA-Verified")
  expect(unknown.completion_rate).toBeCloseTo(2 / 3, 5)
  expect(unknown.mean_cost_usd).toBeNull()
  expect(unknown.expected_usd_per_verified_success).toBeNull()

  const measured = estimateArm(rows.slice(0, 2), "SA-Verified")
  expect(measured.mean_cost_usd).toBe(2)
  // 2 USD mean * 2 trials / 1 success = 4 USD per verified success.
  expect(measured.expected_usd_per_verified_success).toBe(4)
})

test("paired analysis clusters by fixture, not by stochastic trial", () => {
  // One fixture with 3 SA trials and 3 DA trials: still one fixture pair.
  const rows = [
    ...[1, 2, 3].map((trial) => outcome({ arm: "SA-Verified", trial, verified_success: true })),
    ...[1, 2, 3].map((trial) => outcome({ arm: "DA", trial, verified_success: false })),
  ]
  const [comparison] = compareArms(rows).filter((entry) => entry.arm_a === "SA-Verified" && entry.arm_b === "DA")
  expect(comparison.fixture_pairs).toBe(1)
  expect(comparison.completion_diff).toBe(1)
  // A single fixture is descriptive only, never significant.
  expect(comparison.significant).toBe(false)
  expect(comparison.note).toContain("descriptive only")
})

test("sign-flip permutation is exact and symmetric", () => {
  expect(signFlipP([1, 1, 1, 1])).toBeCloseTo(2 / 16, 10)
  expect(signFlipP([1, -1])).toBe(1)
  expect(signFlipP([0, 0])).toBe(1)
  // All-positive differences with n=4 can only be as extreme in 2 of 16 flips.
  expect(signFlipP([1, 2, 3, 4])).toBeCloseTo(2 / 16, 10)
})

test("multiple comparisons are Holm-corrected and SA-Direct is excluded from primary pairs", () => {
  const rows: ArmOutcome[] = []
  for (let fixture = 1; fixture <= 6; fixture++) {
    for (const arm of ["SA-Verified", "FA", "DA"] as const) {
      rows.push(outcome({ fixture_id: "f-" + fixture, arm, verified_success: arm !== "DA" }))
    }
    rows.push(outcome({ fixture_id: "f-" + fixture, arm: "SA-Direct", verified_success: false }))
  }
  const comparisons = compareArms(rows)
  expect(comparisons.map((entry) => entry.arm_a + ":" + entry.arm_b)).toEqual(["SA-Verified:FA", "SA-Verified:DA", "FA:DA"])
  for (const comparison of comparisons) {
    expect(comparison.completion_p_adjusted).not.toBeNull()
    expect(comparison.fixture_pairs).toBe(6)
  }
})

test("category reports refuse significance claims from 3 or 5 fixtures", () => {
  const rows = Array.from({ length: 3 }, (_, index) => outcome({ fixture_id: "c-" + index }))
  const [report] = categoryReport(rows, ["coding"])
  expect(report.fixtureCount).toBe(3)
  expect(report.mayClaimSignificance).toBe(false)
  expect(report.note).toContain("descriptive only")
  const big = Array.from({ length: 20 }, (_, index) => outcome({ fixture_id: "b-" + index }))
  expect(categoryReport(big, ["coding"])[0].mayClaimSignificance).toBe(true)
})
