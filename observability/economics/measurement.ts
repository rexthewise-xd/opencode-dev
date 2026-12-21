/**
 * Phase 5 measurement additions (Gate 3): prompt-length pricing tiers,
 * cache-TTL provenance and retry accounting.
 *
 * Pure domain logic over the existing pricing primitives in
 * `observability/economics/pricing.ts`; no second telemetry system is created.
 * Every unknown stays NULL (never zero), and an anomaly is retained as an
 * explicit UNVERIFIED state instead of being silently accepted.
 */

export type CacheTtl = "5m" | "1h" | "unknown"
export type CacheWriteVerification = "verified" | "CACHE_WRITE_UNVERIFIED" | "CACHE_WRITE_UNDERCOUNT" | "CACHE_WRITE_DOUBLE_COUNT" | "CACHE_WRITE_UNKNOWN"

export interface PromptTier {
  /** Inclusive lower bound of prompt tokens. */
  min_prompt_tokens: number
  /** Exclusive upper bound; null = no upper bound. */
  max_prompt_tokens: number | null
  /** Multiplier applied to the base rates. 1 = base price. */
  rate_multiplier: number
  label: string
}

export interface TieredPricing {
  tiers: PromptTier[]
  source: string
  verifiedAt: string
}

export interface TieredPromptCost {
  tier: PromptTier | null
  tierStatus: "matched" | "unknown"
  /** Prompt tokens used for tier selection (uncached input + cache read + cache write). */
  promptTokens: number | null
  warnings: string[]
}

/**
 * Selects the prompt-length tier for a request. Tiers must be contiguous,
 * ordered and non-overlapping; overlapping or gapped tiers are a configuration
 * error, not a silent best match.
 */
export function selectPromptTier(tiered: TieredPricing, promptTokens: number | null): TieredPromptCost {
  validateTiers(tiered)
  if (promptTokens === null) {
    return { tier: null, tierStatus: "unknown", promptTokens: null, warnings: ["prompt token count is unknown; no tier is claimed"] }
  }
  if (!Number.isSafeInteger(promptTokens) || promptTokens < 0) throw new TypeError("prompt tokens must be a non-negative safe integer")
  const tier = tiered.tiers.find((entry) =>
    promptTokens >= entry.min_prompt_tokens
    && (entry.max_prompt_tokens === null || promptTokens < entry.max_prompt_tokens)) ?? null
  return { tier, tierStatus: tier ? "matched" : "unknown", promptTokens, warnings: tier ? [] : ["no prompt tier covers this token count"] }
}

export function validateTiers(tiered: TieredPricing): void {
  if (!Array.isArray(tiered.tiers) || tiered.tiers.length === 0) throw new TypeError("at least one prompt tier is required")
  if (!Number.isFinite(Date.parse(tiered.verifiedAt))) throw new TypeError("tier verification timestamp must be valid")
  const sorted = [...tiered.tiers].sort((a, b) => a.min_prompt_tokens - b.min_prompt_tokens)
  if (sorted[0].min_prompt_tokens !== 0) throw new TypeError("tiers must start at a zero prompt-token bound")
  for (let index = 0; index < sorted.length; index++) {
    const tier = sorted[index]
    if (!Number.isSafeInteger(tier.min_prompt_tokens) || tier.min_prompt_tokens < 0) throw new TypeError("tier bounds must be non-negative integers")
    if (tier.max_prompt_tokens !== null && tier.max_prompt_tokens <= tier.min_prompt_tokens) throw new TypeError("tier upper bound must exceed its lower bound")
    if (!(Number.isFinite(tier.rate_multiplier) && tier.rate_multiplier > 0)) throw new TypeError("tier rate multiplier must be positive")
    if (index + 1 < sorted.length) {
      const next = sorted[index + 1]
      if (tier.max_prompt_tokens === null) throw new TypeError("only the last tier may be unbounded")
      if (next.min_prompt_tokens !== tier.max_prompt_tokens) throw new TypeError("tiers must be contiguous without gaps or overlap")
    }
  }
}

/** Prompt tokens for tier selection: uncached input plus both cache buckets when reported. */
export function promptTokensForTier(usage: {
  inputTokens: number | null
  cacheReadInputTokens: number | null
  cacheWriteInputTokens: number | null
}): number | null {
  if (usage.inputTokens === null) return null
  const read = usage.cacheReadInputTokens ?? 0
  const write = usage.cacheWriteInputTokens ?? 0
  return usage.inputTokens + read + write
}

/**
 * Classifies a cache write against the provider's reported write bucket.
 * A missing or zero write while cache activity is otherwise evidenced is an
 * undercount; a write larger than the prompt is a double count. Both keep an
 * explicit UNVERIFIED state rather than a silent zero.
 */
export function classifyCacheWrite(input: {
  cacheWriteTokens: number | null
  cacheReadTokens: number | null
  promptTokens: number | null
  ttl: CacheTtl
}): { verification: CacheWriteVerification; ttl: CacheTtl; provenance: string } {
  const provenance = "cache_ttl=" + input.ttl + "; write_bucket=" + (input.cacheWriteTokens ?? "null")
  if (input.cacheWriteTokens === null) {
    // A read without any write bucket is possible (reads hit a prior request's write),
    // so absence alone is not an undercount: it is unknown.
    return { verification: "CACHE_WRITE_UNKNOWN", ttl: input.ttl, provenance }
  }
  if (input.cacheWriteTokens === 0 && (input.cacheReadTokens ?? 0) === 0 && (input.promptTokens ?? 0) > 0) {
    return { verification: "CACHE_WRITE_UNDERCOUNT", ttl: input.ttl, provenance: provenance + "; zero write with non-empty prompt" }
  }
  if (input.promptTokens !== null && input.cacheWriteTokens > input.promptTokens) {
    return { verification: "CACHE_WRITE_DOUBLE_COUNT", ttl: input.ttl, provenance: provenance + "; write exceeds prompt" }
  }
  if (input.ttl === "unknown") {
    return { verification: "CACHE_WRITE_UNVERIFIED", ttl: input.ttl, provenance: provenance + "; ttl unproven" }
  }
  return { verification: "verified", ttl: input.ttl, provenance }
}

export interface AttemptUsage {
  attempt: number
  /** Usage actually billed for this attempt (a retry is a new billed request). */
  tokens: { input: number | null; output: number | null; cacheRead: number | null; cacheWrite: number | null; reasoning: number | null }
  failed: boolean
}

/**
 * Aggregates billed usage across the attempts of one logical request. Every
 * attempt that produced usage is billed, including failed ones; a retry is
 * never merged into the previous attempt's counters.
 */
export function aggregateRetries(attempts: readonly AttemptUsage[]): {
  attempts: number
  retries: number
  billed: { input: number | null; output: number | null; cacheRead: number | null; cacheWrite: number | null; reasoning: number | null }
  warning: string | null
} {
  if (attempts.length === 0) throw new TypeError("at least one attempt is required")
  const ordered = [...attempts].sort((a, b) => a.attempt - b.attempt)
  if (ordered.some((entry, index) => entry.attempt !== index + 1)) throw new TypeError("attempt numbers must be consecutive starting at 1")
  const sum = (pick: (entry: AttemptUsage) => number | null): number | null => {
    let total = 0
    for (const entry of ordered) {
      const value = pick(entry)
      if (value === null) return null
      total += value
    }
    return total
  }
  return {
    attempts: ordered.length,
    retries: ordered.length - 1,
    billed: {
      input: sum((entry) => entry.tokens.input),
      output: sum((entry) => entry.tokens.output),
      cacheRead: sum((entry) => entry.tokens.cacheRead),
      cacheWrite: sum((entry) => entry.tokens.cacheWrite),
      reasoning: sum((entry) => entry.tokens.reasoning),
    },
    warning: ordered.some((entry) => entry.failed) ? "failed attempts still consumed billed usage" : null,
  }
}
