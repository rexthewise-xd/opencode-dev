import { randomUUID } from "node:crypto"
import type { Database } from "bun:sqlite"
import { optionalAmount, optionalCount, requiredIdentifier, utcTimestamp } from "./primitives"

export interface ForecastSettings {
  monthlyTokenBudget: number | null
  monthlyFinancialBudget: number | null
  budgetCurrency: string | null
  activityChangePercent: number
  assumedInputShare: number
  assumedCacheHitRatio: number
}

const DEFAULT_SETTINGS: ForecastSettings = {
  monthlyTokenBudget: null,
  monthlyFinancialBudget: null,
  budgetCurrency: null,
  activityChangePercent: 0,
  assumedInputShare: 0.7,
  assumedCacheHitRatio: 0,
}

function optionalRatio(value: unknown, name: string, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < min || value > max) {
    throw new TypeError(`${name} must be between ${min} and ${max}`)
  }
  return value
}

function fingerprint(value: unknown, name: string): string {
  if (typeof value !== "string" || !/^[a-f0-9]{64}$/.test(value)) throw new TypeError(`${name} must be a SHA-256 fingerprint`)
  return value
}

export class InsightsRepository {
  constructor(private readonly db: Database) {}

  getForecastSettings(): ForecastSettings {
    const row = this.db.prepare("SELECT * FROM forecast_settings WHERE settings_id = 1").get() as Record<string, unknown> | null
    if (!row) return { ...DEFAULT_SETTINGS }
    return {
      monthlyTokenBudget: row.monthly_token_budget as number | null,
      monthlyFinancialBudget: row.monthly_financial_budget as number | null,
      budgetCurrency: row.budget_currency as string | null,
      activityChangePercent: Number(row.activity_change_percent),
      assumedInputShare: Number(row.assumed_input_share),
      assumedCacheHitRatio: Number(row.assumed_cache_hit_ratio),
    }
  }

  saveForecastSettings(input: ForecastSettings, at = new Date().toISOString()): void {
    const settings: ForecastSettings = {
      monthlyTokenBudget: input.monthlyTokenBudget === null ? null : optionalCount(input.monthlyTokenBudget, "monthly_token_budget"),
      monthlyFinancialBudget: input.monthlyFinancialBudget === null ? null : optionalAmount(input.monthlyFinancialBudget, "monthly_financial_budget"),
      budgetCurrency: input.budgetCurrency === null ? null : requiredIdentifier(input.budgetCurrency, "budget_currency"),
      activityChangePercent: optionalRatio(input.activityChangePercent, "activity_change_percent", -90, 500),
      assumedInputShare: optionalRatio(input.assumedInputShare, "assumed_input_share", 0, 1),
      assumedCacheHitRatio: optionalRatio(input.assumedCacheHitRatio, "assumed_cache_hit_ratio", 0, 1),
    }
    if (settings.budgetCurrency !== null && !/^[A-Z]{3}$/.test(settings.budgetCurrency)) throw new TypeError("budget currency must be an ISO three-letter code")
    this.db.prepare(`
      INSERT INTO forecast_settings (
        settings_id, monthly_token_budget, monthly_financial_budget, budget_currency,
        activity_change_percent, assumed_input_share, assumed_cache_hit_ratio, updated_at
      ) VALUES (1, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(settings_id) DO UPDATE SET monthly_token_budget = excluded.monthly_token_budget,
        monthly_financial_budget = excluded.monthly_financial_budget, budget_currency = excluded.budget_currency,
        activity_change_percent = excluded.activity_change_percent, assumed_input_share = excluded.assumed_input_share,
        assumed_cache_hit_ratio = excluded.assumed_cache_hit_ratio, updated_at = excluded.updated_at
    `).run(settings.monthlyTokenBudget, settings.monthlyFinancialBudget, settings.budgetCurrency,
      settings.activityChangePercent, settings.assumedInputShare, settings.assumedCacheHitRatio, utcTimestamp(at, "updated_at"))
  }

  forecast(now = new Date()): Record<string, unknown> {
    const settings = this.getForecastSettings()
    const year = now.getUTCFullYear()
    const month = now.getUTCMonth()
    const firstDay = new Date(Date.UTC(year, month, 1)).toISOString().slice(0, 10)
    const today = now.toISOString().slice(0, 10)
    const daysInMonth = new Date(Date.UTC(year, month + 1, 0)).getUTCDate()
    const elapsedDays = Math.max(1, now.getUTCDate())
    const usage = this.db.prepare(`
      SELECT SUM(requests) AS requests, SUM(input_tokens) AS input_tokens,
        SUM(input_known_requests) AS input_known_requests, SUM(output_tokens) AS output_tokens,
        SUM(output_known_requests) AS output_known_requests, SUM(cache_read_tokens) AS cache_read_tokens,
        SUM(cache_write_tokens) AS cache_write_tokens
      FROM usage_daily WHERE day >= ? AND day <= ?
    `).get(firstDay, today) as Record<string, unknown>
    const change = 1 + settings.activityChangePercent / 100
    const intervalLow = Math.max(0, change - 0.2)
    const intervalHigh = change + 0.2
    const project = (value: unknown, multiplier: number) => value === null || value === undefined
      ? null : Number(value) / elapsedDays * daysInMonth * multiplier
    const tokenTotal = usage.input_tokens === null || usage.output_tokens === null
      ? null : Number(usage.input_tokens) + Number(usage.output_tokens)
    const projectedTokens = project(tokenTotal, change)
    const scenarioInput = projectedTokens === null ? null : projectedTokens * settings.assumedInputShare
    const scenarioOutput = projectedTokens === null ? null : projectedTokens * (1 - settings.assumedInputShare)
    const scenarioCachedInput = scenarioInput === null ? null : scenarioInput * settings.assumedCacheHitRatio
    const tokenCoverage = Number(usage.requests ?? 0)
      ? (Number(usage.input_known_requests ?? 0) + Number(usage.output_known_requests ?? 0)) / (2 * Number(usage.requests))
      : null
    const costs = this.db.prepare(`
      SELECT currency, SUM(calculated_cost) AS calculated_cost,
        SUM(calculated_requests) AS calculated_requests, SUM(unknown_cost_requests) AS unknown_cost_requests
      FROM cost_daily WHERE day >= ? AND day <= ? GROUP BY currency ORDER BY currency
    `).all(firstDay, today) as Array<Record<string, unknown>>
    const costForecasts = costs.map((row) => ({
      ...row,
      currency: row.currency === "" ? null : row.currency,
      projected_calculated_cost: project(row.calculated_cost, change),
      projected_low: project(row.calculated_cost, intervalLow),
      projected_high: project(row.calculated_cost, intervalHigh),
      budget_comparison: settings.monthlyFinancialBudget !== null && row.currency === settings.budgetCurrency && row.calculated_cost !== null
        ? project(row.calculated_cost, change)! / settings.monthlyFinancialBudget : null,
    }))
    const runtimeCosts = this.db.prepare(`
      SELECT currency, SUM(amount) AS amount, SUM(requests) AS requests
      FROM runtime_cost_daily WHERE day >= ? AND day <= ? GROUP BY currency ORDER BY currency
    `).all(firstDay, today) as Array<Record<string, unknown>>
    return {
      period: { from: firstDay, through: today, daysElapsed: elapsedDays, daysInMonth },
      assumptions: { activityChangePercent: settings.activityChangePercent, rangePercent: 20,
        assumedInputShare: settings.assumedInputShare, assumedOutputShare: 1 - settings.assumedInputShare,
        assumedCacheHitRatio: settings.assumedCacheHitRatio,
        note: "Projection uses month-to-date daily averages. Low/high range varies activity by 20%; it is not a guaranteed bill." },
      observed: usage,
      projected: {
        tokens: { base: projectedTokens, low: project(tokenTotal, intervalLow), high: project(tokenTotal, intervalHigh), coverage: tokenCoverage },
        tokenMixScenario: { input: scenarioInput, output: scenarioOutput, cachedInput: scenarioCachedInput,
          uncachedInput: scenarioInput === null || scenarioCachedInput === null ? null : scenarioInput - scenarioCachedInput },
        tokenBudget: settings.monthlyTokenBudget,
        tokenBudgetRatio: settings.monthlyTokenBudget !== null && projectedTokens !== null && settings.monthlyTokenBudget > 0
          ? projectedTokens / settings.monthlyTokenBudget : null,
        calculatedCosts: costForecasts,
        runtimeReportedCosts: runtimeCosts.map((row) => ({ ...row, projected_amount: project(row.amount, change) })),
      },
      costBasis: "Calculated and runtime-reported amounts remain separate; unknown prices are excluded from numeric projections.",
      quotaProjections: this.quotaProjections(now),
    }
  }

  private quotaProjections(now: Date): Array<Record<string, unknown>> {
    const limits = this.db.prepare(`
      SELECT q.*, o.remaining_amount, o.reset_at, o.observed_at AS observation_at, o.source AS observation_source,
        o.confidence AS observation_confidence
      FROM quota_limits q LEFT JOIN quota_observations o ON o.observation_id = (
        SELECT observation_id FROM quota_observations WHERE scope_key = q.scope_key AND category = q.category
        ORDER BY observed_at DESC LIMIT 1
      ) WHERE q.active = 1 ORDER BY q.scope_type, q.scope_key
    `).all() as Array<Record<string, unknown>>
    return limits.map((limit) => {
      const periodSeconds = Number(limit.period_seconds ?? 0)
      const lookbackMs = Math.max(periodSeconds, 86_400) * 1000
      const start = new Date(now.getTime() - lookbackMs).toISOString()
      const scoped = limit.provider_id !== null || limit.model_id !== null
      let usage: Record<string, unknown> | null = null
      if (scoped) {
        usage = this.db.prepare(`
          SELECT COUNT(*) AS requests, SUM(input_tokens_reported + output_tokens_reported) AS tokens,
            SUM(input_tokens_reported IS NOT NULL AND output_tokens_reported IS NOT NULL) AS complete_requests
          FROM inference_requests
          WHERE COALESCE(started_at, completed_at, observed_at) >= ? AND COALESCE(started_at, completed_at, observed_at) < ?
            AND (? IS NULL OR provider_id = ?) AND (? IS NULL OR model_id = ?)
        `).get(start, now.toISOString(), limit.provider_id, limit.provider_id, limit.model_id, limit.model_id) as Record<string, unknown>
      }
      const amountKnown = limit.category !== "tokens" || Number(usage?.complete_requests ?? 0) === Number(usage?.requests ?? 0)
      const amount = !amountKnown ? null : limit.category === "requests" ? usage?.requests : limit.category === "tokens" ? usage?.tokens : null
      const observationExpired = limit.reset_at !== null && limit.reset_at !== undefined && String(limit.reset_at) <= now.toISOString()
      const remaining = observationExpired ? null : limit.remaining_amount as number | null
      const perDay = amount === null || amount === undefined ? null : Number(amount) / Math.max(1, lookbackMs / 86_400_000)
      return {
        scopeKey: limit.scope_key, scopeType: limit.scope_type, category: limit.category,
        limitAmount: limit.limit_amount, remainingAmount: remaining,
        usageSource: limit.observation_source ?? null, confidence: limit.observation_confidence ?? limit.confidence,
        lookbackDays: lookbackMs / 86_400_000,
        estimatedDaysToExhaustion: remaining !== null && perDay !== null && perDay > 0 ? remaining / perDay : null,
        status: !scoped ? "scope_usage_unattributed" : observationExpired ? "observation_expired" : remaining === null ? "remaining_unknown" : perDay === null ? "usage_unknown" : perDay === 0 ? "no_recent_usage" : "projected",
        coverage: usage?.requests ? Number(usage.complete_requests ?? 0) / Number(usage.requests) : null,
      }
    })
  }

  addBenchmarkResult(input: {
    taskDefinitionKey: string; taskFingerprint: string; toolsetFingerprint: string; providerId: string; modelId: string;
    durationMs: number | null; inputTokens: number | null; outputTokens: number | null; calculatedCost: number | null;
    currency: string | null; costSource: string; outcome: "success" | "failure" | "incomplete"; testPassed: boolean | null;
    accepted: boolean | null; reviewerScore: number | null; failureClass: string | null;
    source: string; recordedAt: string
  }): { benchmarkRunId: string; benchmarkResultId: string } {
    const task = requiredIdentifier(input.taskDefinitionKey, "task_definition_key")
    if (!/^[A-Za-z0-9_.:/-]{1,128}$/.test(task)) throw new TypeError("task definition key must be a short metadata label")
    const taskFingerprint = fingerprint(input.taskFingerprint, "task_fingerprint")
    const toolsetFingerprint = fingerprint(input.toolsetFingerprint, "toolset_fingerprint")
    const providerId = requiredIdentifier(input.providerId, "provider_id")
    const modelId = requiredIdentifier(input.modelId, "model_id")
    if (!["success", "failure", "incomplete"].includes(input.outcome)) throw new TypeError("benchmark outcome is unsupported")
    const duration = input.durationMs === null ? null : optionalCount(input.durationMs, "duration_ms")
    const inputTokens = input.inputTokens === null ? null : optionalCount(input.inputTokens, "input_tokens")
    const outputTokens = input.outputTokens === null ? null : optionalCount(input.outputTokens, "output_tokens")
    const cost = input.calculatedCost === null ? null : optionalAmount(input.calculatedCost, "calculated_cost")
    if (input.currency !== null && !/^[A-Z]{3}$/.test(input.currency)) throw new TypeError("benchmark currency must be a three-letter code")
    if (!/^[A-Za-z0-9_.:/ -]{1,128}$/.test(input.costSource)) throw new TypeError("benchmark cost source must be a short metadata label")
    const score = input.reviewerScore === null ? null : optionalRatio(input.reviewerScore, "reviewer_score", 0, 5)
    if (input.failureClass !== null && !/^[A-Za-z0-9_.:-]{1,96}$/.test(input.failureClass)) throw new TypeError("failure class must be a short metadata label")
    const source = requiredIdentifier(input.source, "source")
    if (!/^[A-Za-z0-9_.:/ -]{1,128}$/.test(source)) throw new TypeError("benchmark source must be a short metadata label")
    const recordedAt = utcTimestamp(input.recordedAt, "recorded_at")
    const benchmarkRunId = randomUUID()
    const benchmarkResultId = randomUUID()
    const transaction = this.db.transaction(() => {
      this.db.prepare(`INSERT INTO benchmark_runs (
        benchmark_run_id, task_definition_key, task_fingerprint, toolset_fingerprint, repetition_count,
        source, started_at, completed_at
      ) VALUES (?, ?, ?, ?, 1, ?, ?, ?)`)
        .run(benchmarkRunId, task, taskFingerprint, toolsetFingerprint, source, recordedAt, recordedAt)
      this.db.prepare(`INSERT INTO benchmark_results (
        benchmark_result_id, benchmark_run_id, provider_id, model_id, duration_ms, input_tokens, output_tokens,
        calculated_cost, currency, cost_source, outcome, test_passed, accepted, reviewer_score, failure_class, recorded_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(benchmarkResultId, benchmarkRunId, providerId, modelId, duration, inputTokens, outputTokens,
          cost, input.currency, input.costSource, input.outcome, input.testPassed === null ? null : input.testPassed ? 1 : 0,
          input.accepted === null ? null : input.accepted ? 1 : 0, score, input.failureClass, recordedAt)
    })
    transaction.immediate()
    return { benchmarkRunId, benchmarkResultId }
  }

  benchmarkResults(): Array<Record<string, unknown>> {
    return this.db.prepare(`
      SELECT r.*, b.task_definition_key, b.task_fingerprint, b.toolset_fingerprint, b.source
      FROM benchmark_results r JOIN benchmark_runs b USING (benchmark_run_id)
      ORDER BY r.recorded_at DESC LIMIT 5000
    `).all() as Array<Record<string, unknown>>
  }

  generateRecommendations(input: { taskDefinitionKey: string; currentProviderId: string; currentModelId: string; now?: string }): number {
    const task = requiredIdentifier(input.taskDefinitionKey, "task_definition_key")
    const provider = requiredIdentifier(input.currentProviderId, "current_provider_id")
    const model = requiredIdentifier(input.currentModelId, "current_model_id")
    const now = utcTimestamp(input.now ?? new Date().toISOString(), "now")
    const rows = this.db.prepare(`
      SELECT r.provider_id, r.model_id, r.currency, r.cost_source, b.task_fingerprint, b.toolset_fingerprint,
        COUNT(*) AS samples, AVG(r.calculated_cost) AS average_cost,
        AVG(CASE WHEN r.outcome = 'success' THEN 1.0 ELSE 0.0 END) AS success_rate,
        AVG(r.test_passed) AS test_pass_rate, AVG(r.accepted) AS acceptance_rate,
        AVG(r.reviewer_score) AS reviewer_score
      FROM benchmark_results r JOIN benchmark_runs b USING (benchmark_run_id)
      WHERE b.task_definition_key = ? AND r.calculated_cost IS NOT NULL AND r.currency IS NOT NULL
      GROUP BY r.provider_id, r.model_id, r.currency, r.cost_source, b.task_fingerprint, b.toolset_fingerprint
      ORDER BY samples DESC
    `).all(task) as Array<Record<string, unknown>>
    const current = rows.find((row) => row.provider_id === provider && row.model_id === model)
    if (!current || Number(current.samples) < 3) return 0
    const currentQuality = this.qualityScore(current)
    const volumeRow = this.db.prepare(`SELECT COUNT(*) AS requests FROM inference_requests
      WHERE provider_id = ? AND model_id = ? AND COALESCE(started_at, completed_at, observed_at) >= datetime(?, '-30 days')
        AND COALESCE(started_at, completed_at, observed_at) < ?`).get(provider, model, now, now) as { requests: number }
    const monthlyRequests = Number(volumeRow.requests)
    if (monthlyRequests === 0 || currentQuality === null) return 0
    const stored = this.db.prepare(`INSERT INTO model_recommendations (
      recommendation_id, task_definition_key, current_provider_id, current_model_id,
      alternative_provider_id, alternative_model_id, monthly_requests,
      current_cost_per_request, alternative_cost_per_request, monthly_savings, currency,
      quality_evidence_json, confidence, quota_notes, status, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'advisory', ?)`)
    const transaction = this.db.transaction(() => {
      let count = 0
      for (const candidate of rows) {
        if (candidate === current || Number(candidate.samples) < 3 || candidate.currency !== current.currency
          || candidate.cost_source !== current.cost_source
          || candidate.task_fingerprint !== current.task_fingerprint
          || candidate.toolset_fingerprint !== current.toolset_fingerprint) continue
        const candidateQuality = this.qualityScore(candidate)
        const currentCost = Number(current.average_cost)
        const candidateCost = Number(candidate.average_cost)
        if (candidateQuality === null || candidateQuality < currentQuality - 0.1 || candidateCost >= currentCost) continue
        const sampleCount = Math.min(Number(current.samples), Number(candidate.samples))
        const confidence = sampleCount >= 10 ? "high" : sampleCount >= 5 ? "medium" : "low"
        const currentQuotas = this.quotaEvidence(provider, model)
        const alternativeQuotas = this.quotaEvidence(String(candidate.provider_id), String(candidate.model_id))
        const evidence = {
          taskDefinitionKey: task,
          taskFingerprint: current.task_fingerprint,
          toolsetFingerprint: current.toolset_fingerprint,
          benchmarkSamples: { current: current.samples, alternative: candidate.samples },
          costEvidenceSource: current.cost_source,
          successRate: { current: current.success_rate, alternative: candidate.success_rate },
          testPassRate: { current: current.test_pass_rate, alternative: candidate.test_pass_rate },
          acceptanceRate: { current: current.acceptance_rate, alternative: candidate.acceptance_rate },
          reviewerScore: { current: current.reviewer_score, alternative: candidate.reviewer_score },
          qualityScoreDelta: candidateQuality - currentQuality,
          qualityRule: "Alternative composite evidence must be within 0.1 of current; outcome, test, acceptance and review evidence are averaged when present.",
          volumeAssumption: "Monthly requests are all actual requests on the current route in the trailing 30 days; runtime task attribution is unavailable, so savings are a route-wide scenario, not task-specific evidence.",
        }
        stored.run(randomUUID(), task, provider, model, candidate.provider_id, candidate.model_id,
          monthlyRequests, currentCost, candidateCost, (currentCost - candidateCost) * monthlyRequests,
          String(current.currency), JSON.stringify(evidence), confidence,
          JSON.stringify({ current: currentQuotas, alternative: alternativeQuotas }), now)
        count += 1
      }
      return count
    })
    return transaction.immediate()
  }

  private qualityScore(row: Record<string, unknown>): number | null {
    const values = [row.success_rate, row.test_pass_rate, row.acceptance_rate]
      .filter((value) => value !== null && value !== undefined).map(Number)
    if (row.reviewer_score !== null && row.reviewer_score !== undefined) values.push(Number(row.reviewer_score) / 5)
    return values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : null
  }

  private quotaEvidence(providerId: string, modelId: string): Array<Record<string, unknown>> {
    return this.db.prepare(`SELECT q.scope_type, q.scope_key, q.category, q.limit_amount, q.unit,
      q.source AS limit_source, q.confidence AS limit_confidence, o.remaining_amount,
      o.source AS observation_source, o.confidence AS observation_confidence, o.reset_at
      FROM quota_limits q LEFT JOIN quota_observations o ON o.observation_id = (
        SELECT observation_id FROM quota_observations
        WHERE scope_key = q.scope_key AND category = q.category ORDER BY observed_at DESC LIMIT 1
      ) WHERE q.active = 1 AND q.provider_id = ? AND (q.model_id IS NULL OR q.model_id = ?)
      ORDER BY q.scope_type, q.scope_key`).all(providerId, modelId) as Array<Record<string, unknown>>
  }

  recommendations(): Array<Record<string, unknown>> {
    return (this.db.prepare("SELECT * FROM model_recommendations WHERE status = 'advisory' ORDER BY created_at DESC LIMIT 500").all() as Array<Record<string, unknown>>)
      .map((row) => ({ ...row, quality_evidence: JSON.parse(String(row.quality_evidence_json)), quota_notes_parsed: JSON.parse(String(row.quota_notes)) }))
  }

  archiveRecommendation(recommendationId: string, status: "archived" | "dismissed"): void {
    const id = requiredIdentifier(recommendationId, "recommendation_id")
    const result = this.db.prepare("UPDATE model_recommendations SET status = ? WHERE recommendation_id = ? AND status = 'advisory'").run(status, id)
    if (result.changes === 0) throw new TypeError("active recommendation was not found")
  }
}
