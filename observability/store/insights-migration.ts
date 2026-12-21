export const insightsMigration = {
  version: 8,
  name: "forecast_settings_benchmarks_and_advisory_recommendations",
  sql: `
    CREATE TABLE forecast_settings (
      settings_id INTEGER PRIMARY KEY CHECK (settings_id = 1),
      monthly_token_budget INTEGER CHECK (monthly_token_budget IS NULL OR monthly_token_budget >= 0),
      monthly_financial_budget REAL CHECK (monthly_financial_budget IS NULL OR monthly_financial_budget >= 0),
      budget_currency TEXT CHECK (budget_currency IS NULL OR budget_currency GLOB '[A-Z][A-Z][A-Z]'),
      activity_change_percent REAL NOT NULL DEFAULT 0 CHECK (activity_change_percent BETWEEN -90 AND 500),
      assumed_input_share REAL NOT NULL DEFAULT 0.7 CHECK (assumed_input_share BETWEEN 0 AND 1),
      assumed_cache_hit_ratio REAL NOT NULL DEFAULT 0 CHECK (assumed_cache_hit_ratio BETWEEN 0 AND 1),
      updated_at TEXT NOT NULL
    ) STRICT;

    CREATE TABLE benchmark_runs (
      benchmark_run_id TEXT PRIMARY KEY NOT NULL,
      task_definition_key TEXT NOT NULL,
      task_fingerprint TEXT NOT NULL CHECK (length(task_fingerprint) = 64),
      toolset_fingerprint TEXT NOT NULL CHECK (length(toolset_fingerprint) = 64),
      repetition_count INTEGER NOT NULL CHECK (repetition_count > 0),
      source TEXT NOT NULL,
      started_at TEXT NOT NULL,
      completed_at TEXT
    ) STRICT;
    CREATE INDEX benchmark_runs_task_idx ON benchmark_runs(task_definition_key, task_fingerprint, toolset_fingerprint);

    CREATE TABLE benchmark_results (
      benchmark_result_id TEXT PRIMARY KEY NOT NULL,
      benchmark_run_id TEXT NOT NULL REFERENCES benchmark_runs(benchmark_run_id),
      provider_id TEXT NOT NULL,
      model_id TEXT NOT NULL,
      duration_ms INTEGER CHECK (duration_ms IS NULL OR duration_ms >= 0),
      input_tokens INTEGER CHECK (input_tokens IS NULL OR input_tokens >= 0),
      output_tokens INTEGER CHECK (output_tokens IS NULL OR output_tokens >= 0),
      calculated_cost REAL CHECK (calculated_cost IS NULL OR calculated_cost >= 0),
      currency TEXT CHECK (currency IS NULL OR currency GLOB '[A-Z][A-Z][A-Z]'),
      cost_source TEXT NOT NULL DEFAULT 'manual_entry',
      outcome TEXT NOT NULL CHECK (outcome IN ('success', 'failure', 'incomplete')),
      test_passed INTEGER CHECK (test_passed IS NULL OR test_passed IN (0, 1)),
      accepted INTEGER CHECK (accepted IS NULL OR accepted IN (0, 1)),
      reviewer_score REAL CHECK (reviewer_score IS NULL OR reviewer_score BETWEEN 0 AND 5),
      failure_class TEXT,
      recorded_at TEXT NOT NULL
    ) STRICT;
    CREATE INDEX benchmark_results_route_idx ON benchmark_results(provider_id, model_id, benchmark_run_id);

    CREATE TABLE model_recommendations (
      recommendation_id TEXT PRIMARY KEY NOT NULL,
      task_definition_key TEXT NOT NULL,
      current_provider_id TEXT NOT NULL,
      current_model_id TEXT NOT NULL,
      alternative_provider_id TEXT NOT NULL,
      alternative_model_id TEXT NOT NULL,
      monthly_requests INTEGER NOT NULL CHECK (monthly_requests >= 0),
      current_cost_per_request REAL NOT NULL,
      alternative_cost_per_request REAL NOT NULL,
      monthly_savings REAL NOT NULL,
      currency TEXT NOT NULL CHECK (currency GLOB '[A-Z][A-Z][A-Z]'),
      quality_evidence_json TEXT NOT NULL,
      confidence TEXT NOT NULL CHECK (confidence IN ('low', 'medium', 'high')),
      quota_notes TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('advisory', 'archived', 'dismissed')),
      created_at TEXT NOT NULL
    ) STRICT;
    CREATE INDEX model_recommendations_created_idx ON model_recommendations(created_at, status);
  `,
}

export const runtimeCostMigration = {
  version: 9,
  name: "currency-safe-runtime-cost-aggregates",
  sql: `
    CREATE TABLE runtime_cost_daily (
      day TEXT NOT NULL,
      agent_id TEXT NOT NULL,
      provider_id TEXT NOT NULL,
      model_id TEXT NOT NULL,
      currency TEXT NOT NULL,
      amount REAL,
      requests INTEGER NOT NULL CHECK (requests >= 0),
      aggregated_at TEXT NOT NULL,
      PRIMARY KEY (day, agent_id, provider_id, model_id, currency)
    ) STRICT;
    CREATE INDEX runtime_cost_daily_entity_idx ON runtime_cost_daily(agent_id, provider_id, model_id, day);
  `,
}
