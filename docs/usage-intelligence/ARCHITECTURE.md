# Architecture and Data Contract

## Data flow

OpenCode v2.5.0 runtime and resolved inventory
→ OpenCode compatibility adapters
→ metadata allowlist and opaque request/session IDs
→ bounded JSONL spool
→ idempotent SQLite ingestion
→ historical aggregates and economics
→ loopback dashboard and advisory insights

Tool executions and model inference requests are distinct records. A parent and child session contribute their own requests once; a task aggregate includes descendant sessions once and is labeled as an aggregate.

## OpenCode compatibility boundary

OpenCode-specific event and SDK shapes are normalized in `observability/collector/opencode-events.ts` and `opencode-discovery.ts`. Persistence and analytics consume normalized event records, not OpenCode payloads.

- The installed SDK package is `@opencode-ai/sdk` 1.19.6. Current v2 inventory methods are `client.v2.agent.list`, `.provider.list` and `.model.list`, called with `{ location: { directory } }`; response arrays are nested at `data.data`, with location metadata at `data.location`.
- Generated compatibility declarations also expose `client.app.agents({ query: { directory } })` returning `data: Agent[]` and `client.provider.list({ query: { directory } })` returning `data: { all, connected }`. In the inspected server these older generated routes returned HTML fallback responses, which are rejected as inventory. The server-plugin context does not expose the legacy SDK client, so the adapter creates the supported v2 client from `serverUrl` and existing service credentials held in memory. Runtime context facades remain fallback paths.
- All 11 live usage rows are sourced from the public `session.step.ended` plugin event (`opencode_step_ended`, schema `opencode-step-event-v2`) paired with `session.step.started`. The adapter also normalizes public `session.step.failed` and typed v2 `session.next.step.*` forms. An assistant `message.updated` path is supported but did not supply the live rows in this validation. CLI `step_finish` output is not itself used as plugin telemetry.

## Inference event contract

- The observed step-start event supplies `timestamp`, `sessionID`, `assistantMessageID`, `agent`, `model.providerID` and `model.id`. The matching step-ended event supplies session/message identity, completion `timestamp`, `finish`, `cost`, `tokens.input/output/reasoning/cache.read/cache.write`. Live rows derive duration from the two timestamps and use the session/message pair as the deduplicated request identity.
- A public assistant `message.updated` normalizer also recognizes `properties.info` usage metadata, but it did not produce any of the 11 rows in this live validation.
- Request identity is derived from session and assistant-message identity. Persisted session/message/request identifiers are hashes. Repeated terminal events reconcile into one request.
- Duration is derived from the observed start and completion timestamps. Ended steps become completed; failed steps preserve an error status and unknown token fields.
- Missing values remain `NULL`; provider-reported, runtime-derived and calculated data retain distinct provenance. Bytes are never converted to token counts.
- Cache counters are stored separately. The installed schema does not establish whether cache-read tokens overlap with `tokens.input`, so no overlap is assumed and no cache-hit ratio is claimed as provider-verified.
- Runtime cost has no verified currency. It stays separate from versioned calculated cost and is not treated as an invoice amount.
- Provider status/error classification is based on exposed status metadata. Only allowlisted numeric rate-limit headers are retained.
- Prompts, message text, source code, system prompts, tool arguments/results, credentials, response bodies and full provider/configuration objects are not persisted.

## Dynamic entities and identity

- Discovery queries current configured agent/provider/model inventories from the actual v2 SDK or supported plugin-context facades. Default-location snapshots are upserts only and are marked incomplete/non-authoritative for retirement when the project directory is absent. An explicit location-backed snapshot is authoritative for the discovered inventory; the current schema does not fully isolate retirement across multiple project scopes. Current model usage from a request takes precedence over configured defaults.
- Runtime-observed agents are retained when configuration cannot be located. Stable source keys preserve identity across supported renames; display-name-only observations are not fuzzy-merged. Users can reconcile identities explicitly.
- Current configured inventory is separate from historical records. Removed entities are retired, not deleted. Configuration snapshots retain allowlisted assignments and fingerprints, not prompts or full config bodies.
- Providers and models use exact provider/model IDs. Aliases and custom routes are not fuzzy-merged.
- Live validation discovered 11 configured agents, 12 providers and 294 models (317 current project entities), plus one runtime-only agent observation. User-confirmed exact-name reconciliation links 49 of 64 retained agent identities across 15 groups. The collector follows these links for future request attribution; the dashboard shows 11 canonical current rows by default and preserves merged/retired identities in its history view. Names with no current exact match remain retired archive groups.

## Storage

- Default database: `~/.local/state/opencode-dev/observability/usage.sqlite3`.
- SQLite uses WAL, foreign keys, a busy timeout, transactional migrations and restrictive `0700` directory / `0600` database permissions.
- Migrations 1–9 cover request/session records, system and tool telemetry, discovery/config history, pricing and quotas, aggregates, explicit cache semantics, forecast/benchmark records, and runtime-cost currency aggregates.
- The collector retains 395 days of raw inference and system-event detail and 90 days of raw tool events by default. Environment variables can override these periods. Daily aggregates, pricing history, entity history and benchmark history remain.
- Existing JSONL remains a durable fallback and legacy import source. Historical imports do not fabricate token counts from byte totals. Replayed records deduplicate by normalized event identity.
- Discovery snapshots are size-bounded at 1 MiB to accommodate full dynamic model catalogues while retaining bounded buffering and memory use.

## Economics and forecasting

- Price versions apply to exact provider/model routes with effective dates, currency, source and cache/reasoning billing semantics. Unknown prices remain unknown.
- Cache accounting defaults to `unknown`; calculated cost remains partial when overlap or rates are not evidenced.
- Runtime-reported cost and calculated catalogue cost are separate. Their currencies are grouped separately; no exchange rate is assumed.
- Quota projections require a configured limit and scoped remaining-capacity observation. Shared scopes without provider/model mapping remain unattributed.
- Forecasts use month-to-date historical daily averages and expose activity assumptions plus a low/high range. The range is not a guaranteed bill.
- Benchmarks store task/toolset fingerprints and outcomes, not prompt text. Recommendations require matched task/toolset evidence and are advisory only.

## Services and network

- `opencode-dev-observability.service` runs the local collector.
- `opencode-dev-observability-dashboard.service` serves `http://127.0.0.1:49376`.
- The dashboard does not share OpenCode ports and binds only to loopback. Browser writes enforce same-origin checks; queries are parameterized and CSV exports protect against spreadsheet formula injection.
- The user services are installed and enabled on this machine. They do not restart the base OpenCode service. See `OPERATIONS.md` for startup, stop, backup and restore procedures.
