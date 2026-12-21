/**
 * Matched orchestration benchmark design and paired analysis (Gate 3 / Phase 6).
 *
 * Pure domain logic over the attribution report from `benchmark-attribution.ts`.
 * The fixture, not each stochastic trial, is the independent task sample: the
 * analysis clusters by fixture, corrects exploratory multiple comparisons, and
 * refuses category-level significance claims from 3 or 5 fixtures.
 *
 * Arms:
 * - SA-Direct is a diagnostic lower bound and is excluded from the primary
 *   parity comparison.
 * - Primary: SA-Verified vs FA vs DA with identical verification and
 *   remediation/retry caps.
 */

export type Arm = "SA-Direct" | "SA-Verified" | "FA" | "DA"
export const PRIMARY_ARMS: Arm[] = ["SA-Verified", "FA", "DA"]
export const ALL_ARMS: Arm[] = ["SA-Direct", "SA-Verified", "FA", "DA"]

export interface ArmOutcome {
  fixture_id: string
  category: string
  arm: Arm
  trial: number
  verified_success: boolean
  /** Expected USD cost for this arm/trial, null when unmeasured. */
  cost_usd: number | null
  latency_ms: number | null
  /** Provider cache condition at execution time. */
  cache: "cold" | "warm" | "unknown"
  /** Executed in the same interleaved window as its paired arms. */
  window_id: string
  runtime_version: string
  model_tier: string
  tool_profile: string
}

export interface ParityDeclaration {
  runtime_version: string
  model_tier: string
  tool_profile: string
  code_mode: "disabled" | "enabled"
  subagent_exposure: "disabled" | "enabled"
  verification: string
  remediation_cap: number
  retry_cap: number
}

export interface PreRegistration {
  primary_endpoints: ["completion_rate", "expected_usd_per_verified_success"]
  screening_fixtures: number
  confirmation_fixtures: number
  trials_per_fixture_arm: number
  categories: string[]
  alpha: number
  correction: "holm"
  parity: ParityDeclaration
  registered_at: string
  content_hash: string
}

export const MIN_SCREENING_FIXTURES = 21 // 3 per category across seven categories
export const MIN_CONFIRMATION_FIXTURES = 35 // 5 per category
const CATEGORY_SIGNIFICANCE_MIN_FIXTURES = 20 // 3 or 5 are never enough for per-category claims

export function preRegister(input: Omit<PreRegistration, "content_hash" | "primary_endpoints">): PreRegistration {
  const categories = [...new Set(input.categories)]
  if (categories.length !== 7) throw new Error("Phase 6 pre-registration requires seven categories")
  if (input.screening_fixtures < MIN_SCREENING_FIXTURES) throw new Error("screening needs at least " + MIN_SCREENING_FIXTURES + " fixtures")
  if (input.confirmation_fixtures < MIN_CONFIRMATION_FIXTURES) throw new Error("confirmation needs at least " + MIN_CONFIRMATION_FIXTURES + " fixtures")
  if (input.trials_per_fixture_arm < 1) throw new Error("at least one trial per fixture/arm is required")
  if (!(input.alpha > 0 && input.alpha < 0.5)) throw new Error("alpha must be between 0 and 0.5")
  const parity = input.parity
  if (parity.remediation_cap < 0 || parity.retry_cap < 0) throw new Error("remediation and retry caps must be non-negative")
  const body = {
    ...input,
    primary_endpoints: ["completion_rate", "expected_usd_per_verified_success"] as PreRegistration["primary_endpoints"],
  }
  return { ...body, content_hash: hashJson(body) }
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize)
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.keys(value as object).sort().map((key) => [key, canonicalize((value as any)[key])]))
  }
  return value
}

/** Stable content hash: nested key order cannot change it, so it proves no post-hoc edits. */
export function hashJson(value: unknown): string {
  const text = JSON.stringify(canonicalize(value))
  let hash = 0
  for (let index = 0; index < text.length; index++) hash = (Math.imul(31, hash) + text.charCodeAt(index)) | 0
  return "h" + (hash >>> 0).toString(16).padStart(8, "0")
}

/** Verify an outcome set honors the declared parity; any drift invalidates the comparison. */
export function assertParity(outcomes: ArmOutcome[], parity: ParityDeclaration): string[] {
  const violations: string[] = []
  for (const outcome of outcomes) {
    if (outcome.runtime_version !== parity.runtime_version) violations.push(outcome.fixture_id + "/" + outcome.arm + ": runtime " + outcome.runtime_version + " != " + parity.runtime_version)
    if (outcome.model_tier !== parity.model_tier) violations.push(outcome.fixture_id + "/" + outcome.arm + ": model tier " + outcome.model_tier + " != " + parity.model_tier)
    if (outcome.tool_profile !== parity.tool_profile) violations.push(outcome.fixture_id + "/" + outcome.arm + ": tool profile " + outcome.tool_profile + " != " + parity.tool_profile)
  }
  return violations
}

export interface ArmEstimate {
  arm: Arm
  fixtures: number
  trials: number
  completion_rate: number
  mean_cost_usd: number | null
  expected_usd_per_verified_success: number | null
}

export function estimateArm(outcomes: ArmOutcome[], arm: Arm): ArmEstimate {
  const rows = outcomes.filter((outcome) => outcome.arm === arm)
  const fixtures = new Set(rows.map((row) => row.fixture_id))
  const successes = rows.filter((row) => row.verified_success).length
  const costs = rows.map((row) => row.cost_usd)
  const meanCost = costs.length === 0 || costs.some((cost) => cost === null) ? null : costs.reduce((sum, cost) => sum + (cost ?? 0), 0) / costs.length
  return {
    arm,
    fixtures: fixtures.size,
    trials: rows.length,
    completion_rate: rows.length === 0 ? 0 : successes / rows.length,
    mean_cost_usd: meanCost,
    expected_usd_per_verified_success: successes === 0 || meanCost === null ? null : (meanCost * rows.length) / successes,
  }
}

export interface PairedComparison {
  arm_a: Arm
  arm_b: Arm
  fixture_pairs: number
  /** Mean per-fixture difference in completion rate (a minus b). */
  completion_diff: number
  /** Mean per-fixture difference in cost per verified success, null if unmeasured. */
  cost_per_success_diff: number | null
  /** Holm-adjusted p-value for the completion-rate difference, null if not enough fixtures. */
  completion_p_adjusted: number | null
  significant: boolean
  note: string
}

/**
 * Paired comparison clustered by fixture: each fixture contributes one mean per
 * arm, so stochastic trials inflate confidence rather than sample size.
 * Uses a two-sided sign-flip permutation test over paired fixture differences
 * (exact for small n), corrected across primary comparisons with Holm.
 */
export function compareArms(outcomes: ArmOutcome[], input: { alpha: number } = { alpha: 0.05 }): PairedComparison[] {
  const comparisons: PairedComparison[] = []
  const pairs: Array<[Arm, Arm]> = [
    ["SA-Verified", "FA"],
    ["SA-Verified", "DA"],
    ["FA", "DA"],
  ]
  const raw: Array<{ pair: [Arm, Arm]; diff: number; p: number; fixtures: number; costDiff: number | null }> = []
  for (const [armA, armB] of pairs) {
    const perFixture = new Map<string, { a: boolean[]; b: boolean[]; aCost: number[]; bCost: number[] }>()
    for (const outcome of outcomes) {
      if (outcome.arm !== armA && outcome.arm !== armB) continue
      const entry = perFixture.get(outcome.fixture_id) ?? { a: [], b: [], aCost: [], bCost: [] }
      if (outcome.arm === armA) {
        entry.a.push(outcome.verified_success)
        if (outcome.cost_usd !== null) entry.aCost.push(outcome.cost_usd)
      } else {
        entry.b.push(outcome.verified_success)
        if (outcome.cost_usd !== null) entry.bCost.push(outcome.cost_usd)
      }
      perFixture.set(outcome.fixture_id, entry)
    }
    const diffs: number[] = []
    const costDiffs: number[] = []
    for (const entry of perFixture.values()) {
      if (entry.a.length === 0 || entry.b.length === 0) continue
      diffs.push(rate(entry.a) - rate(entry.b))
      if (entry.aCost.length && entry.bCost.length) {
        const aCost = entry.aCost.reduce((s, c) => s + c, 0) / Math.max(1, entry.a.filter(Boolean).length)
        const bCost = entry.bCost.reduce((s, c) => s + c, 0) / Math.max(1, entry.b.filter(Boolean).length)
        costDiffs.push(aCost - bCost)
      }
    }
    const diff = diffs.length ? diffs.reduce((s, d) => s + d, 0) / diffs.length : 0
    const p = signFlipP(diffs)
    raw.push({ pair: [armA, armB], diff, p, fixtures: diffs.length, costDiff: costDiffs.length === diffs.length && diffs.length ? costDiffs.reduce((s, d) => s + d, 0) / costDiffs.length : null })
  }
  // Holm correction over the primary comparisons.
  const sorted = raw.map((entry, index) => ({ entry, index })).sort((x, y) => x.entry.p - y.entry.p)
  const adjusted = new Map<number, number>()
  let running = 0
  sorted.forEach(({ entry, index }, rank) => {
    running = Math.max(running, Math.min(1, (raw.length - rank) * entry.p))
    adjusted.set(index, running)
  })
  raw.forEach((entry, index) => {
    const pAdjusted = adjusted.get(index) ?? null
    const significant = pAdjusted !== null && pAdjusted < input.alpha && entry.fixtures >= 3
    comparisons.push({
      arm_a: entry.pair[0],
      arm_b: entry.pair[1],
      fixture_pairs: entry.fixtures,
      completion_diff: entry.diff,
      cost_per_success_diff: entry.costDiff,
      completion_p_adjusted: pAdjusted,
      significant,
      note: entry.fixtures < 3
        ? "fewer than three paired fixtures: descriptive only"
        : "clustered by fixture; sign-flip permutation with Holm correction",
    })
  })
  return comparisons
}

function rate(values: boolean[]): number {
  return values.filter(Boolean).length / values.length
}

/** Exact two-sided sign-flip permutation p-value for paired differences. */
export function signFlipP(diffs: number[]): number {
  const nonzero = diffs.filter((diff) => diff !== 0)
  if (nonzero.length === 0) return 1
  const observed = Math.abs(nonzero.reduce((sum, diff) => sum + diff, 0) / nonzero.length)
  const count = 1 << nonzero.length
  let extreme = 0
  const epsilon = 1e-9
  for (let mask = 0; mask < count; mask++) {
    let sum = 0
    for (let index = 0; index < nonzero.length; index++) sum += (mask & (1 << index)) ? nonzero[index] : -nonzero[index]
    if (Math.abs(sum / nonzero.length) >= observed - epsilon) extreme += 1
  }
  return extreme / count
}

export interface CategoryReport {
  category: string
  fixtureCount: number
  estimates: ArmEstimate[]
  mayClaimSignificance: boolean
  note: string
}

/** Per-category descriptive results; significance is never claimed from 3 or 5 fixtures. */
export function categoryReport(outcomes: ArmOutcome[], categories: string[]): CategoryReport[] {
  return categories.map((category) => {
    const rows = outcomes.filter((outcome) => outcome.category === category)
    const fixtureCount = new Set(rows.map((row) => row.fixture_id)).size
    return {
      category,
      fixtureCount,
      estimates: PRIMARY_ARMS.map((arm) => estimateArm(rows, arm)),
      mayClaimSignificance: fixtureCount >= CATEGORY_SIGNIFICANCE_MIN_FIXTURES,
      note: fixtureCount >= CATEGORY_SIGNIFICANCE_MIN_FIXTURES
        ? "sufficient distinct fixtures for inferential claims"
        : "descriptive only: " + fixtureCount + " distinct fixtures cannot support category-level significance",
    }
  })
}
