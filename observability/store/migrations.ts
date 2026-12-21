import { createHash } from "node:crypto"
import type { Database } from "bun:sqlite"
import { insightsMigration, runtimeCostMigration } from "./insights-migration"

interface Migration {
  version: number
  name: string
  sql: string
}

const migrations: Migration[] = [
  {
    version: 1,
    name: "inference_requests_and_sessions",
    sql: `
      CREATE TABLE sessions (
        session_id TEXT PRIMARY KEY NOT NULL,
        service_instance_id TEXT NOT NULL,
        parent_session_id TEXT,
        source TEXT NOT NULL,
        first_seen_at TEXT NOT NULL,
        last_seen_at TEXT NOT NULL,
        CHECK (parent_session_id IS NULL OR parent_session_id <> session_id)
      ) STRICT;

      CREATE INDEX sessions_parent_idx ON sessions(parent_session_id);
      CREATE INDEX sessions_last_seen_idx ON sessions(last_seen_at);

      CREATE TABLE inference_requests (
        request_id TEXT PRIMARY KEY NOT NULL,
        service_instance_id TEXT NOT NULL,
        session_id TEXT NOT NULL REFERENCES sessions(session_id),
        parent_session_id TEXT,
        message_id TEXT NOT NULL,
        agent_name_snapshot TEXT,
        provider_id TEXT,
        model_id TEXT,
        started_at TEXT,
        completed_at TEXT,
        duration_ms INTEGER,
        status TEXT NOT NULL CHECK (status IN ('completed', 'error', 'incomplete')),
        input_tokens_reported INTEGER,
        output_tokens_reported INTEGER,
        cache_read_input_tokens INTEGER,
        cache_write_input_tokens INTEGER,
        reasoning_tokens_reported INTEGER,
        runtime_reported_cost REAL,
        runtime_reported_currency TEXT,
        runtime_cost_provenance TEXT,
        error_type TEXT,
        usage_source TEXT NOT NULL,
        usage_completeness TEXT NOT NULL CHECK (usage_completeness IN ('complete', 'partial', 'missing', 'unknown')),
        raw_usage_schema_version TEXT,
        observed_at TEXT NOT NULL,
        UNIQUE (session_id, message_id),
        CHECK (duration_ms IS NULL OR duration_ms >= 0),
        CHECK (input_tokens_reported IS NULL OR input_tokens_reported >= 0),
        CHECK (output_tokens_reported IS NULL OR output_tokens_reported >= 0),
        CHECK (cache_read_input_tokens IS NULL OR cache_read_input_tokens >= 0),
        CHECK (cache_write_input_tokens IS NULL OR cache_write_input_tokens >= 0),
        CHECK (reasoning_tokens_reported IS NULL OR reasoning_tokens_reported >= 0),
        CHECK (runtime_reported_cost IS NULL OR runtime_reported_cost >= 0)
      ) STRICT;

      CREATE INDEX inference_requests_started_idx ON inference_requests(started_at);
      CREATE INDEX inference_requests_agent_idx ON inference_requests(agent_name_snapshot, started_at);
      CREATE INDEX inference_requests_provider_model_idx ON inference_requests(provider_id, model_id, started_at);
      CREATE INDEX inference_requests_parent_idx ON inference_requests(parent_session_id, started_at);
    `,
  },
  {
    version: 2,
    name: "collection_system_events",
    sql: `
      CREATE TABLE system_events (
        event_id TEXT PRIMARY KEY NOT NULL,
        event_type TEXT NOT NULL CHECK (event_type = 'usage_metadata_missing'),
        service_instance_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        error_type TEXT,
        observed_at TEXT NOT NULL
      ) STRICT;

      CREATE INDEX system_events_observed_idx ON system_events(observed_at);
      CREATE INDEX system_events_session_idx ON system_events(session_id, observed_at);
    `,
  },
  {
    version: 3,
    name: "legacy_tool_telemetry",
    sql: `
      CREATE TABLE tool_executions (
        event_id TEXT PRIMARY KEY NOT NULL,
        service_instance_id TEXT,
        session_id TEXT NOT NULL,
        occurred_at TEXT NOT NULL,
        source TEXT NOT NULL CHECK (source IN ('legacy_jsonl', 'opencode_v2_spool')),
        agent_name_snapshot TEXT,
        tool_name TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('success', 'error')),
        duration_ms INTEGER,
        input_bytes INTEGER,
        output_bytes INTEGER,
        CHECK (duration_ms IS NULL OR duration_ms >= 0),
        CHECK (input_bytes IS NULL OR input_bytes >= 0),
        CHECK (output_bytes IS NULL OR output_bytes >= 0)
      ) STRICT;

      CREATE TABLE session_tool_summaries (
        event_id TEXT PRIMARY KEY NOT NULL,
        session_id TEXT NOT NULL,
        observed_at TEXT NOT NULL,
        calls INTEGER CHECK (calls IS NULL OR calls >= 0),
        failures INTEGER CHECK (failures IS NULL OR failures >= 0),
        duration_ms INTEGER CHECK (duration_ms IS NULL OR duration_ms >= 0),
        input_bytes INTEGER CHECK (input_bytes IS NULL OR input_bytes >= 0),
        output_bytes INTEGER CHECK (output_bytes IS NULL OR output_bytes >= 0),
        tool_counts_json TEXT
      ) STRICT;

      CREATE INDEX tool_executions_time_idx ON tool_executions(occurred_at);
      CREATE INDEX tool_executions_session_idx ON tool_executions(session_id, occurred_at);
      CREATE INDEX tool_executions_agent_idx ON tool_executions(agent_name_snapshot, occurred_at);
      CREATE INDEX session_tool_summaries_time_idx ON session_tool_summaries(observed_at);
      CREATE INDEX session_tool_summaries_session_idx ON session_tool_summaries(session_id, observed_at);
    `,
  },
  {
    version: 4,
    name: "dynamic_entity_discovery_and_config_history",
    sql: `
      CREATE TABLE discovered_entities (
        internal_id TEXT PRIMARY KEY NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN ('agent', 'provider', 'model')),
        source TEXT NOT NULL CHECK (source IN ('configured', 'runtime')),
        source_key TEXT NOT NULL,
        identity_evidence TEXT NOT NULL CHECK (identity_evidence IN ('stable_source_key', 'provider_model_id', 'display_name_only', 'runtime_observation')),
        raw_id TEXT NOT NULL,
        display_name TEXT NOT NULL,
        provider_id TEXT,
        model_id TEXT,
        configured_provider_id TEXT,
        configured_model_id TEXT,
        agent_mode TEXT,
        provider_source TEXT,
        availability TEXT NOT NULL CHECK (availability IN ('available', 'discovered', 'unknown')),
        context_window INTEGER CHECK (context_window IS NULL OR context_window > 0),
        capabilities_json TEXT,
        config_fingerprint TEXT,
        first_seen_at TEXT NOT NULL,
        last_seen_at TEXT NOT NULL,
        retired_at TEXT
      ) STRICT;
      CREATE UNIQUE INDEX discovered_entities_active_key_idx
        ON discovered_entities(kind, source_key) WHERE retired_at IS NULL;
      CREATE INDEX discovered_entities_kind_idx ON discovered_entities(kind, retired_at, display_name);
      CREATE INDEX discovered_entities_provider_model_idx ON discovered_entities(provider_id, model_id, retired_at);

      CREATE TABLE agent_config_versions (
        config_version_id TEXT PRIMARY KEY NOT NULL,
        agent_id TEXT NOT NULL REFERENCES discovered_entities(internal_id),
        config_fingerprint TEXT NOT NULL,
        display_name TEXT NOT NULL,
        configured_provider_id TEXT,
        configured_model_id TEXT,
        agent_mode TEXT,
        observed_at TEXT NOT NULL,
        UNIQUE (agent_id, config_fingerprint)
      ) STRICT;
      CREATE INDEX agent_config_versions_time_idx ON agent_config_versions(agent_id, observed_at);

      CREATE TABLE agent_identity_map (
        historical_entity_id TEXT PRIMARY KEY NOT NULL REFERENCES discovered_entities(internal_id),
        current_entity_id TEXT NOT NULL REFERENCES discovered_entities(internal_id),
        reconciled_at TEXT NOT NULL,
        reason TEXT NOT NULL,
        CHECK (historical_entity_id <> current_entity_id)
      ) STRICT;

      CREATE TABLE discovery_runs (
        discovery_run_id TEXT PRIMARY KEY NOT NULL,
        observed_at TEXT NOT NULL,
        complete INTEGER NOT NULL CHECK (complete IN (0, 1)),
        entity_count INTEGER NOT NULL CHECK (entity_count >= 0)
      ) STRICT;
      CREATE INDEX discovery_runs_observed_idx ON discovery_runs(observed_at);

      ALTER TABLE inference_requests ADD COLUMN agent_id TEXT REFERENCES discovered_entities(internal_id);
      ALTER TABLE inference_requests ADD COLUMN provider_entity_id TEXT REFERENCES discovered_entities(internal_id);
      ALTER TABLE inference_requests ADD COLUMN model_entity_id TEXT REFERENCES discovered_entities(internal_id);
      ALTER TABLE inference_requests ADD COLUMN config_version_id TEXT REFERENCES agent_config_versions(config_version_id);
      CREATE INDEX inference_requests_agent_id_idx ON inference_requests(agent_id, started_at);
      CREATE INDEX inference_requests_model_id_idx ON inference_requests(model_entity_id, started_at);
    `,
  },
  {
    version: 5,
    name: "versioned_pricing_quotas_and_cost_history",
    sql: `
      CREATE TABLE pricing_versions (
        pricing_version_id TEXT PRIMARY KEY NOT NULL,
        provider_id TEXT NOT NULL,
        model_id TEXT NOT NULL,
        currency TEXT NOT NULL CHECK (currency GLOB '[A-Z][A-Z][A-Z]'),
        effective_from TEXT NOT NULL,
        effective_until TEXT,
        input_rate_per_million REAL,
        output_rate_per_million REAL,
        cache_read_rate_per_million REAL,
        cache_write_rate_per_million REAL,
        reasoning_rate_per_million REAL,
        cache_read_included_in_input INTEGER NOT NULL CHECK (cache_read_included_in_input IN (0, 1)),
        cache_write_included_in_input INTEGER NOT NULL CHECK (cache_write_included_in_input IN (0, 1)),
        reasoning_billing TEXT NOT NULL CHECK (reasoning_billing IN ('included_in_output', 'separately_priced', 'unknown')),
        fixed_request_fee REAL,
        source TEXT NOT NULL,
        verified_at TEXT NOT NULL,
        CHECK (effective_until IS NULL OR effective_until > effective_from),
        CHECK (input_rate_per_million IS NULL OR input_rate_per_million >= 0),
        CHECK (output_rate_per_million IS NULL OR output_rate_per_million >= 0),
        CHECK (cache_read_rate_per_million IS NULL OR cache_read_rate_per_million >= 0),
        CHECK (cache_write_rate_per_million IS NULL OR cache_write_rate_per_million >= 0),
        CHECK (reasoning_rate_per_million IS NULL OR reasoning_rate_per_million >= 0),
        CHECK (fixed_request_fee IS NULL OR fixed_request_fee >= 0)
      ) STRICT;
      CREATE INDEX pricing_route_effective_idx ON pricing_versions(provider_id, model_id, effective_from, effective_until);

      CREATE TABLE cost_calculations (
        calculation_id TEXT PRIMARY KEY NOT NULL,
        request_id TEXT NOT NULL REFERENCES inference_requests(request_id),
        pricing_version_id TEXT REFERENCES pricing_versions(pricing_version_id),
        calculated_cost REAL,
        currency TEXT,
        status TEXT NOT NULL CHECK (status IN ('calculated', 'partial', 'unknown')),
        line_items_json TEXT NOT NULL,
        calculated_at TEXT NOT NULL,
        CHECK (calculated_cost IS NULL OR calculated_cost >= 0)
      ) STRICT;
      CREATE INDEX cost_calculations_request_idx ON cost_calculations(request_id, calculated_at);
      CREATE INDEX cost_calculations_price_idx ON cost_calculations(pricing_version_id);

      CREATE TABLE quota_limits (
        quota_limit_id TEXT PRIMARY KEY NOT NULL,
        scope_type TEXT NOT NULL CHECK (scope_type IN ('provider_account', 'organization', 'project', 'api_key_alias', 'model', 'shared_pool', 'subscription')),
        scope_key TEXT NOT NULL,
        provider_id TEXT,
        model_id TEXT,
        category TEXT NOT NULL CHECK (category IN ('requests', 'tokens', 'credits')),
        limit_amount REAL NOT NULL CHECK (limit_amount >= 0),
        unit TEXT NOT NULL,
        period_seconds INTEGER,
        reset_timezone TEXT,
        source TEXT NOT NULL,
        confidence TEXT NOT NULL CHECK (confidence IN ('verified', 'manual', 'inferred', 'unknown')),
        verified_at TEXT NOT NULL,
        active INTEGER NOT NULL CHECK (active IN (0, 1))
      ) STRICT;
      CREATE INDEX quota_limits_scope_idx ON quota_limits(scope_key, category, active);

      CREATE TABLE quota_observations (
        observation_id TEXT PRIMARY KEY NOT NULL,
        scope_key TEXT NOT NULL,
        category TEXT NOT NULL CHECK (category IN ('requests', 'tokens', 'credits')),
        used_amount REAL,
        remaining_amount REAL,
        reset_at TEXT,
        source TEXT NOT NULL,
        confidence TEXT NOT NULL CHECK (confidence IN ('verified', 'manual', 'inferred', 'unknown')),
        observed_at TEXT NOT NULL,
        CHECK (used_amount IS NULL OR used_amount >= 0),
        CHECK (remaining_amount IS NULL OR remaining_amount >= 0)
      ) STRICT;
      CREATE INDEX quota_observations_scope_idx ON quota_observations(scope_key, category, observed_at);

      ALTER TABLE inference_requests ADD COLUMN provider_status_code INTEGER;
      ALTER TABLE inference_requests ADD COLUMN error_category TEXT;
      ALTER TABLE system_events ADD COLUMN provider_status_code INTEGER;
      ALTER TABLE system_events ADD COLUMN error_category TEXT;
      ALTER TABLE system_events ADD COLUMN rate_limit_headers_json TEXT;
      CREATE TABLE provider_errors (
        request_id TEXT PRIMARY KEY NOT NULL REFERENCES inference_requests(request_id),
        provider_id TEXT,
        model_id TEXT,
        status_code INTEGER,
        category TEXT NOT NULL CHECK (category IN ('rate_limit', 'daily_quota', 'weekly_allowance', 'credit_exhaustion', 'billing_restriction', 'authentication', 'provider_outage', 'unknown')),
        retryable INTEGER,
        rate_limit_headers_json TEXT NOT NULL,
        observed_at TEXT NOT NULL
      ) STRICT;
      CREATE INDEX provider_errors_category_idx ON provider_errors(category, observed_at);
    `,
  },
  {
    version: 6,
    name: "historical_usage_cost_aggregates_and_currency_catalogue",
    sql: `
      CREATE TABLE usage_daily (
        day TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        provider_id TEXT NOT NULL,
        model_id TEXT NOT NULL,
        requests INTEGER NOT NULL CHECK (requests >= 0),
        completed_requests INTEGER NOT NULL CHECK (completed_requests >= 0),
        error_requests INTEGER NOT NULL CHECK (error_requests >= 0),
        input_tokens INTEGER,
        input_known_requests INTEGER NOT NULL CHECK (input_known_requests >= 0),
        output_tokens INTEGER,
        output_known_requests INTEGER NOT NULL CHECK (output_known_requests >= 0),
        cache_read_tokens INTEGER,
        cache_read_known_requests INTEGER NOT NULL CHECK (cache_read_known_requests >= 0),
        cache_write_tokens INTEGER,
        cache_write_known_requests INTEGER NOT NULL CHECK (cache_write_known_requests >= 0),
        reasoning_tokens INTEGER,
        reasoning_known_requests INTEGER NOT NULL CHECK (reasoning_known_requests >= 0),
        duration_ms_total INTEGER,
        aggregated_at TEXT NOT NULL,
        PRIMARY KEY (day, agent_id, provider_id, model_id)
      ) STRICT;
      CREATE INDEX usage_daily_agent_idx ON usage_daily(agent_id, day);
      CREATE INDEX usage_daily_provider_model_idx ON usage_daily(provider_id, model_id, day);

      CREATE TABLE cost_daily (
        day TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        provider_id TEXT NOT NULL,
        model_id TEXT NOT NULL,
        currency TEXT NOT NULL,
        calculated_cost REAL,
        calculated_requests INTEGER NOT NULL CHECK (calculated_requests >= 0),
        unknown_cost_requests INTEGER NOT NULL CHECK (unknown_cost_requests >= 0),
        runtime_reported_amount REAL,
        runtime_reported_requests INTEGER NOT NULL CHECK (runtime_reported_requests >= 0),
        aggregated_at TEXT NOT NULL,
        PRIMARY KEY (day, agent_id, provider_id, model_id, currency)
      ) STRICT;
      CREATE INDEX cost_daily_entity_idx ON cost_daily(agent_id, provider_id, model_id, day);

      CREATE TABLE subscription_plans (
        subscription_plan_id TEXT PRIMARY KEY NOT NULL,
        provider_id TEXT,
        plan_alias TEXT NOT NULL,
        monthly_fee REAL,
        currency TEXT,
        allocation_method TEXT NOT NULL CHECK (allocation_method IN ('none', 'per_request', 'per_token', 'manual')),
        effective_from TEXT NOT NULL,
        effective_until TEXT,
        source TEXT NOT NULL,
        CHECK (monthly_fee IS NULL OR monthly_fee >= 0),
        CHECK (currency IS NULL OR currency GLOB '[A-Z][A-Z][A-Z]'),
        CHECK (effective_until IS NULL OR effective_until > effective_from)
      ) STRICT;
      CREATE INDEX subscription_plans_effective_idx ON subscription_plans(provider_id, effective_from, effective_until);

      CREATE TABLE exchange_rate_snapshots (
        exchange_rate_id TEXT PRIMARY KEY NOT NULL,
        base_currency TEXT NOT NULL CHECK (base_currency GLOB '[A-Z][A-Z][A-Z]'),
        quote_currency TEXT NOT NULL CHECK (quote_currency GLOB '[A-Z][A-Z][A-Z]'),
        rate REAL NOT NULL CHECK (rate > 0),
        effective_at TEXT NOT NULL,
        source TEXT NOT NULL,
        verified_at TEXT NOT NULL,
        UNIQUE (base_currency, quote_currency, effective_at)
      ) STRICT;
      CREATE INDEX exchange_rates_effective_idx ON exchange_rate_snapshots(base_currency, quote_currency, effective_at);
    `,
  },
  {
    version: 7,
    name: "explicit_cache_billing_semantics",
    sql: `
      ALTER TABLE pricing_versions ADD COLUMN cache_read_accounting TEXT NOT NULL DEFAULT 'unknown'
        CHECK (cache_read_accounting IN ('included_in_input', 'separately_billed', 'unknown'));
      ALTER TABLE pricing_versions ADD COLUMN cache_write_accounting TEXT NOT NULL DEFAULT 'unknown'
        CHECK (cache_write_accounting IN ('included_in_input', 'separately_billed', 'unknown'));
      UPDATE pricing_versions SET cache_read_accounting = CASE
        WHEN cache_read_included_in_input = 1 THEN 'included_in_input' ELSE 'separately_billed' END;
      UPDATE pricing_versions SET cache_write_accounting = CASE
        WHEN cache_write_included_in_input = 1 THEN 'included_in_input' ELSE 'separately_billed' END;
    `,
  },
]

migrations.push(insightsMigration, runtimeCostMigration)

function checksum(sql: string): string {
  return createHash("sha256").update(sql).digest("hex")
}

export function applyMigrations(db: Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version INTEGER PRIMARY KEY NOT NULL,
      name TEXT NOT NULL,
      checksum TEXT NOT NULL,
      applied_at TEXT NOT NULL
    ) STRICT;
  `)

  const read = db.prepare("SELECT name, checksum FROM schema_migrations WHERE version = ?")
  const insert = db.prepare("INSERT INTO schema_migrations (version, name, checksum, applied_at) VALUES (?, ?, ?, ?)")

  for (const migration of migrations) {
    const expectedChecksum = checksum(migration.sql)
    const apply = db.transaction(() => {
      const previous = read.get(migration.version) as { name: string; checksum: string } | null
      if (previous) {
        if (previous.name !== migration.name || previous.checksum !== expectedChecksum) {
          throw new Error(`Applied migration ${migration.version} does not match its recorded definition`)
        }
        return
      }
      db.exec(migration.sql)
      insert.run(migration.version, migration.name, expectedChecksum, new Date().toISOString())
    })
    apply.immediate()
  }
}

export function migrationVersions(db: Database): number[] {
  return (db.prepare("SELECT version FROM schema_migrations ORDER BY version").all() as Array<{ version: number }>)
    .map((row) => row.version)
}
