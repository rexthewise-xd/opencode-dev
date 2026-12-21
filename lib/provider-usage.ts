/**
 * Provider usage normalization matrix and golden fixtures (Gate 3 / T-15).
 *
 * Reconciles provider-native prompt/output totals against the disjoint buckets
 * this project stores (uncached input, cache read, cache write, visible output,
 * reasoning). Unknown values stay NULL; a mismatch is reported, never clamped
 * to make the totals agree.
 */
import { readFile } from "node:fs/promises"

export interface ProviderNativeUsage {
  /** Provider's prompt/input total as reported, before bucket splitting. */
  prompt_total: number | null
  /** Provider's completion/output total as reported. */
  output_total: number | null
  cache_read: number | null
  cache_write: number | null
  /** Visible output only, when the provider separates it from reasoning. */
  visible_output: number | null
  reasoning: number | null
}

export interface DisjointBuckets {
  uncached_input: number | null
  cache_read: number | null
  cache_write: number | null
  visible_output: number | null
  reasoning: number | null
}

export type ReconciliationStatus = "reconciled" | "unknown" | "mismatch"

export interface ReconciliationResult {
  status: ReconciliationStatus
  buckets: DisjointBuckets
  prompt_delta: number | null
  output_delta: number | null
  issues: string[]
}

/**
 * Splits a provider prompt total into disjoint buckets. Cache buckets included
 * in the prompt total are subtracted; cache buckets reported outside it are kept
 * separate and flagged. Never invents a bucket the provider did not report.
 */
export function normalizeProviderUsage(
  native: ProviderNativeUsage,
  options: { cacheIncludedInPrompt: boolean; reasoningIncludedInOutput: boolean },
): { buckets: DisjointBuckets; issues: string[] } {
  const issues: string[] = []
  let uncached: number | null = null
  if (native.prompt_total !== null) {
    const read = native.cache_read ?? 0
    const write = native.cache_write ?? 0
    if (options.cacheIncludedInPrompt) {
      uncached = native.prompt_total - read - write
    } else {
      uncached = native.prompt_total
      if ((native.cache_read ?? 0) + (native.cache_write ?? 0) > 0) {
        issues.push("cache buckets were reported outside the prompt total; they are stored separately, not added to uncached input")
      }
    }
    if (uncached < 0) {
      issues.push("cache buckets exceed the prompt total; uncached input is unknown rather than negative")
      uncached = null
    }
  }
  let visible = native.visible_output
  if (visible === null && native.output_total !== null) {
    if (!options.reasoningIncludedInOutput) {
      issues.push("output total does not separate reasoning; visible output is unknown")
    } else {
      visible = native.reasoning === null ? native.output_total : native.output_total - (native.reasoning ?? 0)
      if (visible < 0) {
        issues.push("reasoning exceeds the output total")
        visible = null
      }
    }
  }
  return {
    buckets: {
      uncached_input: uncached,
      cache_read: native.cache_read,
      cache_write: native.cache_write,
      visible_output: visible,
      reasoning: native.reasoning,
    },
    issues,
  }
}

export function reconcileUsage(
  native: ProviderNativeUsage,
  buckets: DisjointBuckets,
  options: { cacheIncludedInPrompt: boolean; reasoningIncludedInOutput: boolean },
): ReconciliationResult {
  const issues: string[] = []
  // What the provider's prompt total is supposed to cover depends on its
  // accounting: with cache inside the prompt it is all three buckets; with cache
  // outside it is the uncached input alone.
  const comparedTotal = options.cacheIncludedInPrompt
    ? [buckets.uncached_input, buckets.cache_read, buckets.cache_write].some((value) => value === null)
      ? null
      : (buckets.uncached_input ?? 0) + (buckets.cache_read ?? 0) + (buckets.cache_write ?? 0)
    : buckets.uncached_input
  let promptDelta: number | null = null
  if (native.prompt_total !== null && comparedTotal !== null) {
    promptDelta = comparedTotal - native.prompt_total
    if (promptDelta !== 0) issues.push("prompt buckets do not sum to the provider prompt total (delta " + promptDelta + ")")
  }
  const outputTotal = buckets.visible_output !== null && buckets.reasoning !== null
    ? buckets.visible_output + buckets.reasoning
    : null
  let outputDelta: number | null = null
  if (native.output_total !== null && outputTotal !== null) {
    outputDelta = outputTotal - native.output_total
    if (outputDelta !== 0) issues.push("output buckets do not sum to the provider output total (delta " + outputDelta + ")")
  }
  const unknown = buckets.uncached_input === null || buckets.visible_output === null
  const status: ReconciliationStatus = issues.some((issue) => issue.includes("do not sum"))
    ? "mismatch"
    : unknown ? "unknown" : "reconciled"
  return { status, buckets, prompt_delta: promptDelta, output_delta: outputDelta, issues }
}

export interface GoldenUsageFixture {
  name: string
  provider: string
  cacheIncludedInPrompt: boolean
  reasoningIncludedInOutput: boolean
  native: ProviderNativeUsage
  expected: { status: ReconciliationStatus; buckets: DisjointBuckets }
}

export function validateGoldenFixture(fixture: unknown): GoldenUsageFixture {
  const input = fixture as any
  if (!input || typeof input !== "object") throw new Error("golden fixture must be an object")
  if (typeof input.name !== "string" || !input.name) throw new Error("golden fixture needs a name")
  for (const key of ["prompt_total", "output_total", "cache_read", "cache_write", "visible_output", "reasoning"]) {
    const value = input.native?.[key]
    if (value !== null && (!Number.isSafeInteger(value) || value < 0)) throw new Error("golden fixture " + input.name + " native." + key + " must be a non-negative integer or null")
  }
  return input as GoldenUsageFixture
}

export function runGoldenFixture(fixture: GoldenUsageFixture): { ok: boolean; issues: string[] } {
  const { buckets } = normalizeProviderUsage(fixture.native, fixture)
  const result = reconcileUsage(fixture.native, buckets, fixture)
  const issues: string[] = []
  if (result.status !== fixture.expected.status) issues.push("status: expected " + fixture.expected.status + ", got " + result.status)
  for (const [key, value] of Object.entries(fixture.expected.buckets)) {
    if ((result.buckets as any)[key] !== value) issues.push(key + ": expected " + value + ", got " + (result.buckets as any)[key])
  }
  return { ok: issues.length === 0, issues }
}

export async function loadGoldenFixtures(file: string): Promise<GoldenUsageFixture[]> {
  const parsed = JSON.parse(await readFile(file, "utf8"))
  if (!Array.isArray(parsed)) throw new Error("golden fixture file must contain an array")
  return parsed.map(validateGoldenFixture)
}
