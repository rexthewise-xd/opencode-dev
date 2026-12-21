import type { Database } from "bun:sqlite"

export type EntityKind = "agent" | "provider" | "model"
export type TimeGranularity = "hour" | "day" | "month"

export interface AnalyticsFilter {
  from?: string
  until?: string
  agentId?: string
  providerId?: string
  modelId?: string
}

function boundary(value: string | undefined, name: string): string | null {
  if (value === undefined) return null
  const input = /^\d{4}-\d{2}-\d{2}$/.test(value) ? `${value}T00:00:00.000Z` : value
  const parsed = new Date(input)
  if (!Number.isFinite(parsed.getTime())) throw new TypeError(`${name} must be a date or ISO timestamp`)
  return parsed.toISOString()
}

function filters(input: AnalyticsFilter): { where: string; values: unknown[] } {
  const clauses: string[] = []
  const values: unknown[] = []
  const from = boundary(input.from, "from")
  const until = boundary(input.until, "until")
  if (from) { clauses.push("COALESCE(r.started_at, r.completed_at, r.observed_at) >= ?"); values.push(from) }
  if (until) { clauses.push("COALESCE(r.started_at, r.completed_at, r.observed_at) < ?"); values.push(until) }
  if (input.agentId) { clauses.push("r.agent_id = ?"); values.push(input.agentId) }
  if (input.providerId) { clauses.push("r.provider_id = ?"); values.push(input.providerId) }
  if (input.modelId) { clauses.push("r.model_id = ?"); values.push(input.modelId) }
  return { where: clauses.length ? `WHERE ${clauses.join(" AND ")}` : "", values }
}

function rangeForDaily(input: AnalyticsFilter): { from: string | null; until: string | null } {
  const from = boundary(input.from, "from")
  const until = boundary(input.until, "until")
  if (from && until && until <= from) throw new TypeError("date range must be positive")
  return { from, until }
}

export class AnalyticsRepository {
  constructor(private readonly db: Database) {}

  rebuildDailyAggregates(input: { from?: string; until?: string; aggregatedAt?: string } = {}): { usageRows: number; costRows: number; runtimeCostRows: number } {
    const from = boundary(input.from, "from")
    const until = boundary(input.until, "until")
    if (from && until && until <= from) throw new TypeError("aggregate range must be positive")
    const aggregatedAt = input.aggregatedAt ? boundary(input.aggregatedAt, "aggregated_at")! : new Date().toISOString()
    const usage = this.db.prepare(`
      INSERT INTO usage_daily (
        day, agent_id, provider_id, model_id, requests, completed_requests, error_requests,
        input_tokens, input_known_requests, output_tokens, output_known_requests,
        cache_read_tokens, cache_read_known_requests, cache_write_tokens, cache_write_known_requests,
        reasoning_tokens, reasoning_known_requests, duration_ms_total, aggregated_at
      )
      SELECT
        date(COALESCE(r.started_at, r.completed_at, r.observed_at)),
        COALESCE(r.agent_id, ''), COALESCE(r.provider_id, ''), COALESCE(r.model_id, ''),
        COUNT(*), SUM(r.status = 'completed'), SUM(r.status = 'error'),
        SUM(r.input_tokens_reported), COUNT(r.input_tokens_reported),
        SUM(r.output_tokens_reported), COUNT(r.output_tokens_reported),
        SUM(r.cache_read_input_tokens), COUNT(r.cache_read_input_tokens),
        SUM(r.cache_write_input_tokens), COUNT(r.cache_write_input_tokens),
        SUM(r.reasoning_tokens_reported), COUNT(r.reasoning_tokens_reported),
        SUM(r.duration_ms), ?
      FROM inference_requests r
      WHERE (? IS NULL OR COALESCE(r.started_at, r.completed_at, r.observed_at) >= ?)
        AND (? IS NULL OR COALESCE(r.started_at, r.completed_at, r.observed_at) < ?)
      GROUP BY date(COALESCE(r.started_at, r.completed_at, r.observed_at)), r.agent_id, r.provider_id, r.model_id
      ON CONFLICT(day, agent_id, provider_id, model_id) DO UPDATE SET
        requests = excluded.requests,
        completed_requests = excluded.completed_requests,
        error_requests = excluded.error_requests,
        input_tokens = excluded.input_tokens,
        input_known_requests = excluded.input_known_requests,
        output_tokens = excluded.output_tokens,
        output_known_requests = excluded.output_known_requests,
        cache_read_tokens = excluded.cache_read_tokens,
        cache_read_known_requests = excluded.cache_read_known_requests,
        cache_write_tokens = excluded.cache_write_tokens,
        cache_write_known_requests = excluded.cache_write_known_requests,
        reasoning_tokens = excluded.reasoning_tokens,
        reasoning_known_requests = excluded.reasoning_known_requests,
        duration_ms_total = excluded.duration_ms_total,
        aggregated_at = excluded.aggregated_at
    `).run(aggregatedAt, from, from, until, until)

    const costs = this.db.prepare(`
      WITH latest_cost AS (
        SELECT request_id, calculated_cost, currency, status,
          ROW_NUMBER() OVER (PARTITION BY request_id ORDER BY calculated_at DESC, calculation_id DESC) AS rank
        FROM cost_calculations
      )
      INSERT INTO cost_daily (
        day, agent_id, provider_id, model_id, currency, calculated_cost,
        calculated_requests, unknown_cost_requests, runtime_reported_amount,
        runtime_reported_requests, aggregated_at
      )
      SELECT
        date(COALESCE(r.started_at, r.completed_at, r.observed_at)),
        COALESCE(r.agent_id, ''), COALESCE(r.provider_id, ''), COALESCE(r.model_id, ''),
        COALESCE(c.currency, ''),
        SUM(CASE WHEN c.status = 'calculated' THEN c.calculated_cost END),
        SUM(CASE WHEN c.status = 'calculated' THEN 1 ELSE 0 END),
        SUM(CASE WHEN c.status IS NULL OR c.status <> 'calculated' THEN 1 ELSE 0 END),
        NULL, 0, ?
      FROM inference_requests r
      LEFT JOIN latest_cost c ON c.request_id = r.request_id AND c.rank = 1
      WHERE (? IS NULL OR COALESCE(r.started_at, r.completed_at, r.observed_at) >= ?)
        AND (? IS NULL OR COALESCE(r.started_at, r.completed_at, r.observed_at) < ?)
      GROUP BY date(COALESCE(r.started_at, r.completed_at, r.observed_at)), r.agent_id, r.provider_id, r.model_id, c.currency
      ON CONFLICT(day, agent_id, provider_id, model_id, currency) DO UPDATE SET
        calculated_cost = excluded.calculated_cost,
        calculated_requests = excluded.calculated_requests,
        unknown_cost_requests = excluded.unknown_cost_requests,
        runtime_reported_amount = excluded.runtime_reported_amount,
        runtime_reported_requests = excluded.runtime_reported_requests,
        aggregated_at = excluded.aggregated_at
    `).run(aggregatedAt, from, from, until, until)

    const runtimeCosts = this.db.prepare(`
      INSERT INTO runtime_cost_daily (
        day, agent_id, provider_id, model_id, currency, amount, requests, aggregated_at
      )
      SELECT date(COALESCE(r.started_at, r.completed_at, r.observed_at)),
        COALESCE(r.agent_id, ''), COALESCE(r.provider_id, ''), COALESCE(r.model_id, ''),
        COALESCE(r.runtime_reported_currency, ''), SUM(r.runtime_reported_cost),
        COUNT(r.runtime_reported_cost), ?
      FROM inference_requests r
      WHERE (? IS NULL OR COALESCE(r.started_at, r.completed_at, r.observed_at) >= ?)
        AND (? IS NULL OR COALESCE(r.started_at, r.completed_at, r.observed_at) < ?)
      GROUP BY date(COALESCE(r.started_at, r.completed_at, r.observed_at)), r.agent_id, r.provider_id,
        r.model_id, r.runtime_reported_currency
      ON CONFLICT(day, agent_id, provider_id, model_id, currency) DO UPDATE SET
        amount = excluded.amount, requests = excluded.requests, aggregated_at = excluded.aggregated_at
    `).run(aggregatedAt, from, from, until, until)

    return { usageRows: usage.changes, costRows: costs.changes, runtimeCostRows: runtimeCosts.changes }
  }

  overview(input: AnalyticsFilter = {}): Record<string, unknown> {
    const { where, values } = filters(input)
    const row = this.db.prepare(`
      SELECT COUNT(*) AS requests,
        SUM(status = 'completed') AS completed_requests,
        SUM(status = 'error') AS error_requests,
        SUM(status = 'incomplete') AS incomplete_requests,
        SUM(input_tokens_reported) AS input_tokens,
        COUNT(input_tokens_reported) AS input_known_requests,
        SUM(output_tokens_reported) AS output_tokens,
        COUNT(output_tokens_reported) AS output_known_requests,
        SUM(cache_read_input_tokens) AS cache_read_tokens,
        COUNT(cache_read_input_tokens) AS cache_read_known_requests,
        SUM(cache_write_input_tokens) AS cache_write_tokens,
        COUNT(cache_write_input_tokens) AS cache_write_known_requests,
        SUM(reasoning_tokens_reported) AS reasoning_tokens,
        COUNT(reasoning_tokens_reported) AS reasoning_known_requests,
        AVG(duration_ms) AS average_latency_ms,
        SUM(usage_completeness = 'complete') AS complete_usage_requests,
        SUM(provider_status_code = 429) AS rate_limit_errors
      FROM inference_requests r ${where}
    `).get(...values) as Record<string, unknown>
    const requests = Number(row.requests ?? 0)
    return {
      ...row,
      usage_coverage: requests ? Number(row.complete_usage_requests ?? 0) / requests : null,
      calculated_costs: this.costSummary(input),
      actual_runtime_reported_amounts: this.runtimeCostSummary(input),
      direct: true,
    }
  }

  private costSummary(input: AnalyticsFilter): Array<Record<string, unknown>> {
    const { where, values } = filters(input)
    return this.db.prepare(`
      WITH latest_cost AS (
        SELECT request_id, calculated_cost, currency, status,
          ROW_NUMBER() OVER (PARTITION BY request_id ORDER BY calculated_at DESC, calculation_id DESC) AS rank
        FROM cost_calculations
      )
      SELECT COALESCE(c.currency, '') AS currency,
        SUM(CASE WHEN c.status = 'calculated' THEN c.calculated_cost END) AS amount,
        SUM(CASE WHEN c.status = 'calculated' THEN 1 ELSE 0 END) AS calculated_requests,
        SUM(CASE WHEN c.status IS NULL OR c.status <> 'calculated' THEN 1 ELSE 0 END) AS unknown_cost_requests
      FROM inference_requests r LEFT JOIN latest_cost c ON c.request_id = r.request_id AND c.rank = 1
      ${where}
      GROUP BY COALESCE(c.currency, '') ORDER BY currency
    `).all(...values) as Array<Record<string, unknown>>
  }

  private runtimeCostSummary(input: AnalyticsFilter): Array<Record<string, unknown>> {
    const { where, values } = filters(input)
    return this.db.prepare(`
      SELECT COALESCE(runtime_reported_currency, '') AS currency,
        SUM(runtime_reported_cost) AS amount,
        COUNT(runtime_reported_cost) AS requests
      FROM inference_requests r ${where}
      GROUP BY COALESCE(runtime_reported_currency, '') ORDER BY currency
    `).all(...values) as Array<Record<string, unknown>>
  }

  series(input: AnalyticsFilter & { granularity: TimeGranularity }): Array<Record<string, unknown>> {
    const { from, until } = rangeForDaily(input)
    // Date-only filters use precomputed UTC-day aggregates; timestamp filters below query exact edges.
    const firstDay = from ? from.slice(0, 10) : null
    let exclusiveUntilDay: string | null = null
    if (until) {
      exclusiveUntilDay = /^\d{4}-\d{2}-\d{2}$/.test(input.until ?? "")
        ? until.slice(0, 10)
        : (this.db.prepare("SELECT date(?, '+1 day') AS value").get(until) as { value: string }).value
    }
    if (input.granularity === "hour") {
      const { where, values } = filters(input)
      return this.db.prepare(`
        SELECT strftime('%Y-%m-%dT%H:00:00Z', COALESCE(r.started_at, r.completed_at, r.observed_at)) AS bucket,
          COUNT(*) AS requests,
          SUM(r.input_tokens_reported) AS input_tokens,
          COUNT(r.input_tokens_reported) AS input_known_requests,
          SUM(r.output_tokens_reported) AS output_tokens,
          COUNT(r.output_tokens_reported) AS output_known_requests,
          SUM(r.cache_read_input_tokens) AS cache_read_tokens,
          SUM(r.cache_write_input_tokens) AS cache_write_tokens
        FROM inference_requests r ${where}
        GROUP BY bucket ORDER BY bucket
      `).all(...values) as Array<Record<string, unknown>>
    }
    const exactTimestampRange = [input.from, input.until].some((value) => value !== undefined && !/^\d{4}-\d{2}-\d{2}$/.test(value))
    if (exactTimestampRange) {
      const { where, values } = filters(input)
      const bucketExpression = input.granularity === "month"
        ? "substr(date(COALESCE(r.started_at, r.completed_at, r.observed_at)), 1, 7)"
        : "date(COALESCE(r.started_at, r.completed_at, r.observed_at))"
      return this.db.prepare(`
        SELECT ${bucketExpression} AS bucket, COUNT(*) AS requests,
          SUM(r.input_tokens_reported) AS input_tokens, COUNT(r.input_tokens_reported) AS input_known_requests,
          SUM(r.output_tokens_reported) AS output_tokens, COUNT(r.output_tokens_reported) AS output_known_requests,
          SUM(r.cache_read_input_tokens) AS cache_read_tokens, SUM(r.cache_write_input_tokens) AS cache_write_tokens
        FROM inference_requests r ${where}
        GROUP BY bucket ORDER BY bucket
      `).all(...values) as Array<Record<string, unknown>>
    }
    const bucket = input.granularity === "month" ? "substr(day, 1, 7)" : "day"
    return this.db.prepare(`
      SELECT ${bucket} AS bucket, SUM(requests) AS requests,
        SUM(input_tokens) AS input_tokens, SUM(input_known_requests) AS input_known_requests,
        SUM(output_tokens) AS output_tokens, SUM(output_known_requests) AS output_known_requests,
        SUM(cache_read_tokens) AS cache_read_tokens, SUM(cache_write_tokens) AS cache_write_tokens
      FROM usage_daily
      WHERE (? IS NULL OR day >= ?) AND (? IS NULL OR day < ?)
        AND (? IS NULL OR agent_id = ?) AND (? IS NULL OR provider_id = ?) AND (? IS NULL OR model_id = ?)
      GROUP BY bucket ORDER BY bucket
    `).all(firstDay, firstDay, exclusiveUntilDay, exclusiveUntilDay, input.agentId ?? null, input.agentId ?? null,
      input.providerId ?? null, input.providerId ?? null, input.modelId ?? null, input.modelId ?? null) as Array<Record<string, unknown>>
  }

  entities(kind: EntityKind, input: AnalyticsFilter = {}): Array<Record<string, unknown>> {
    const { from, until } = rangeForDaily(input)
    if (kind === "agent") {
      return this.db.prepare(`
        SELECT e.internal_id, e.display_name, e.source, e.retired_at, e.configured_provider_id,
          e.configured_model_id, e.availability, COUNT(r.request_id) AS requests,
          SUM(r.input_tokens_reported) AS input_tokens, SUM(r.output_tokens_reported) AS output_tokens,
          SUM(r.cache_read_input_tokens) AS cache_read_tokens, AVG(r.duration_ms) AS average_latency_ms
        FROM discovered_entities e
        LEFT JOIN inference_requests r ON r.agent_id = e.internal_id
          AND (? IS NULL OR COALESCE(r.started_at, r.completed_at, r.observed_at) >= ?)
          AND (? IS NULL OR COALESCE(r.started_at, r.completed_at, r.observed_at) < ?)
          AND (? IS NULL OR r.provider_id = ?)
          AND (? IS NULL OR r.model_id = ?)
        WHERE e.kind = 'agent'
          AND (? IS NULL OR e.internal_id = ?)
        GROUP BY e.internal_id ORDER BY requests DESC, e.display_name
      `).all(from, from, until, until, input.providerId ?? null, input.providerId ?? null,
        input.modelId ?? null, input.modelId ?? null, input.agentId ?? null, input.agentId ?? null) as Array<Record<string, unknown>>
    }
    if (kind === "provider") {
      return this.db.prepare(`
        SELECT r.provider_id AS raw_id, COALESCE(MAX(e.display_name), r.provider_id) AS display_name,
          COUNT(*) AS requests, SUM(r.input_tokens_reported) AS input_tokens,
          SUM(r.output_tokens_reported) AS output_tokens, AVG(r.duration_ms) AS average_latency_ms,
          SUM(r.error_category = 'rate_limit') AS rate_limit_errors
        FROM inference_requests r LEFT JOIN discovered_entities e
          ON e.kind = 'provider' AND e.raw_id = r.provider_id AND e.retired_at IS NULL
        WHERE r.provider_id IS NOT NULL
          AND (? IS NULL OR COALESCE(r.started_at, r.completed_at, r.observed_at) >= ?)
          AND (? IS NULL OR COALESCE(r.started_at, r.completed_at, r.observed_at) < ?)
          AND (? IS NULL OR r.agent_id = ?)
          AND (? IS NULL OR r.model_id = ?)
          AND (? IS NULL OR r.provider_id = ?)
        GROUP BY r.provider_id ORDER BY requests DESC, display_name
      `).all(from, from, until, until, input.agentId ?? null, input.agentId ?? null,
        input.modelId ?? null, input.modelId ?? null, input.providerId ?? null, input.providerId ?? null) as Array<Record<string, unknown>>
    }
    return this.db.prepare(`
      SELECT r.provider_id, r.model_id AS raw_id, COALESCE(MAX(e.display_name), r.model_id) AS display_name,
        COUNT(*) AS requests, SUM(r.input_tokens_reported) AS input_tokens,
        SUM(r.output_tokens_reported) AS output_tokens, SUM(r.cache_read_input_tokens) AS cache_read_tokens,
        AVG(r.duration_ms) AS average_latency_ms
      FROM inference_requests r LEFT JOIN discovered_entities e
        ON e.kind = 'model' AND e.provider_id = r.provider_id AND e.model_id = r.model_id AND e.retired_at IS NULL
      WHERE r.model_id IS NOT NULL
        AND (? IS NULL OR COALESCE(r.started_at, r.completed_at, r.observed_at) >= ?)
        AND (? IS NULL OR COALESCE(r.started_at, r.completed_at, r.observed_at) < ?)
        AND (? IS NULL OR r.agent_id = ?)
        AND (? IS NULL OR r.provider_id = ?)
        AND (? IS NULL OR r.model_id = ?)
      GROUP BY r.provider_id, r.model_id ORDER BY requests DESC, display_name
    `).all(from, from, until, until, input.agentId ?? null, input.agentId ?? null,
      input.providerId ?? null, input.providerId ?? null, input.modelId ?? null, input.modelId ?? null) as Array<Record<string, unknown>>
  }

  requests(input: AnalyticsFilter & { limit?: number; offset?: number; status?: string } = {}): Array<Record<string, unknown>> {
    const { where, values } = filters(input)
    const conditions = where ? [where.slice(6)] : []
    if (input.status && ["completed", "error", "incomplete"].includes(input.status)) {
      conditions.push("r.status = ?")
      values.push(input.status)
    }
    const limit = Math.max(1, Math.min(Number.isInteger(input.limit) ? Number(input.limit) : 100, 500))
    const offset = Math.max(0, Math.min(Number.isInteger(input.offset) ? Number(input.offset) : 0, 5_000_000))
    return this.db.prepare(`
      SELECT r.request_id, r.session_id, r.parent_session_id, r.agent_id, r.agent_name_snapshot,
        r.provider_id, r.model_id, r.started_at, r.completed_at, r.duration_ms, r.status,
        r.input_tokens_reported, r.output_tokens_reported, r.cache_read_input_tokens,
        r.cache_write_input_tokens, r.reasoning_tokens_reported, r.runtime_reported_cost,
        r.runtime_reported_currency, r.usage_completeness, r.error_type, r.provider_status_code,
        r.error_category, e.calculated_cost, e.currency AS calculated_currency, e.cost_status
      FROM inference_requests r
      LEFT JOIN (
        SELECT * FROM (
          SELECT cc.request_id, cc.calculated_cost, cc.currency, cc.status AS cost_status,
            ROW_NUMBER() OVER (PARTITION BY cc.request_id ORDER BY cc.calculated_at DESC, cc.calculation_id DESC) AS rank
          FROM cost_calculations cc
        ) WHERE rank = 1
      ) e ON e.request_id = r.request_id
      ${conditions.length ? `WHERE ${conditions.join(" AND ")}` : ""}
      ORDER BY COALESCE(r.started_at, r.completed_at, r.observed_at) DESC LIMIT ? OFFSET ?
    `).all(...values, limit, offset) as Array<Record<string, unknown>>
  }

  tasks(input: AnalyticsFilter = {}): Array<Record<string, unknown>> {
    const { from, until } = rangeForDaily(input)
    const having = input.agentId || input.providerId || input.modelId ? "HAVING COUNT(r.request_id) > 0" : ""
    return this.db.prepare(`
      WITH RECURSIVE ancestors(session_id, ancestor_id, depth) AS (
        SELECT session_id, session_id, 0 FROM sessions
        UNION ALL
        SELECT a.session_id, s.parent_session_id, a.depth + 1
        FROM ancestors a JOIN sessions s ON s.session_id = a.ancestor_id
        WHERE s.parent_session_id IS NOT NULL AND a.depth < 32
      ), roots AS (
        SELECT session_id, ancestor_id AS root_session_id FROM (
          SELECT session_id, ancestor_id,
            ROW_NUMBER() OVER (PARTITION BY session_id ORDER BY depth DESC) AS rank
          FROM ancestors
        ) WHERE rank = 1
      )
      SELECT roots.root_session_id, COUNT(DISTINCT roots.session_id) AS sessions,
        COUNT(r.request_id) AS requests, SUM(r.input_tokens_reported) AS input_tokens,
        SUM(r.output_tokens_reported) AS output_tokens,
        SUM(r.cache_read_input_tokens) AS cache_read_tokens,
        SUM(r.cache_write_input_tokens) AS cache_write_tokens,
        SUM(r.status = 'error') AS error_requests
      FROM roots LEFT JOIN inference_requests r ON r.session_id = roots.session_id
        AND (? IS NULL OR COALESCE(r.started_at, r.completed_at, r.observed_at) >= ?)
        AND (? IS NULL OR COALESCE(r.started_at, r.completed_at, r.observed_at) < ?)
        AND (? IS NULL OR r.agent_id = ?)
        AND (? IS NULL OR r.provider_id = ?)
        AND (? IS NULL OR r.model_id = ?)
      GROUP BY roots.root_session_id ${having} ORDER BY requests DESC, roots.root_session_id
    `).all(from, from, until, until, input.agentId ?? null, input.agentId ?? null,
      input.providerId ?? null, input.providerId ?? null, input.modelId ?? null, input.modelId ?? null) as Array<Record<string, unknown>>
  }
}
