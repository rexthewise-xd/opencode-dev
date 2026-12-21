# Usage Intelligence Implementation Report

Updated: 2026-12-12

## Delivered

Implemented and deployed the local-first observability subsystem in `~/.config/opencode-dev`. The verified live data path is:

`OpenCode v2.5.0 step events and inventory → compatibility adapters → sanitized bounded JSONL spool → idempotent SQLite collector → analytics and dashboard`

OpenCode remains authoritative for agent definitions. The subsystem dynamically discovers current configured agents, providers and models, retains runtime-only and historical entities, and records request usage separately from tool execution metadata.

## OpenCode compatibility adapter

The installed runtime is OpenCode v2.5.0 with cached `@opencode-ai/sdk` 1.19.6 declarations.

- Discovery supports current SDK v2 methods `client.v2.agent.list`, `client.v2.provider.list` and `client.v2.model.list`, whose successful results wrap arrays under `data.location` and `data.data`.
- The installed SDK declarations also expose generated compatibility methods `client.app.agents({ query: { directory } })` (`data: Agent[]`) and `client.provider.list({ query: { directory } })` (`data: { all, connected }`). On this server those routes return `text/html` SPA fallback responses, so the adapter rejects those payloads rather than treating them as inventory.
- The loaded object-style plugin context exposes runtime event/session/tool hooks but not the legacy `PluginInput.client`. The adapter constructs the supported v2 SDK client from `serverUrl` and existing service credentials held only in memory, then calls `client.v2.agent.list`, `.provider.list` and `.model.list` with `{ location: { directory } }`; successful results wrap entity arrays at `data.data` and location metadata at `data.location`. Runtime context inventory facades remain a fallback where available.
- Live explicit project discovery produced a complete 317-entity snapshot. Default-location snapshots still upsert discovered entities but are marked incomplete/non-authoritative, preventing a missing project directory from retiring entities from another scope.
- All 11 live usage rows are sourced from the public `session.step.ended` plugin event (`usage_source=opencode_step_ended`, schema `opencode-step-event-v2`). The adapter pairs it with `session.step.started` using session/message identity to obtain agent, provider/model IDs and start time. The public `session.step.failed` and typed v2 `session.next.step.*` forms are also supported. An assistant `message.updated` normalizer is implemented, but no current live row came from that path. CLI `step_finish` output is not itself treated as a plugin event.

The step start provides session ID, assistant-message ID, agent, provider ID and actual model ID. Terminal steps provide token categories, completion timestamp, finish reason and runtime cost. Request identity derives from the session/message pair; identifiers are hashed before persistence. Duplicate terminal observations update one request row. Session event parent IDs support parent/child rollup.

## Live runtime state

- Dashboard: `http://127.0.0.1:49376` (loopback only).
- Database: `~/.local/state/opencode-dev/observability/usage.sqlite3`.
- Current records: 11 unique inference requests, 1,028 tool executions and 68 session summaries.
- Latest complete explicit project inventory: 11 configured agents, 12 providers and 294 models. The user authorized exact case-insensitive name reconciliation: all 64 agent identity rows are retained with 49 links across 15 groups. The dashboard's default view shows 11 canonical current agent rows; merged aliases and retired history are available through the history toggle.
- Dashboard `/api/requests` displays actual persisted inference records. `/api/tasks` displays a parent task with 2 sessions and 6 requests (4 parent, 2 child), plus the independent one-request standalone task.
- All 11 live inference rows contain complete reported usage and completed status. Totals are 48,871 input, 216 output, 57,984 cache-read, 0 cache-write and 1,086 reasoning tokens. Pricing remains unknown; runtime-reported amount is `0` without a currency and is not represented as a verified bill.
- SQLite integrity is `ok`, foreign-key violations are 0, and migrations 1–9 are applied.

## Verification

- `bun test observability/tests scripts/tests` passed before the identity-merge follow-up: 110 passed, 0 failed, 431 expectations across 21 files. The suite was not rerun after the follow-up.
- The updated dashboard JavaScript bundle succeeded. The collector restarted successfully to load the identity resolver; post-merge database and dashboard API checks passed.
- Actual v2 SDK-shaped discovery fixtures cover dynamic inventories and current response envelopes. Additional fixtures cover generated compatibility response shapes, secret filtering, incomplete responses and large inventory snapshots. Live SDK results contained 11 agents, 12 providers and 294 models; all 11 names appear in the canonical dashboard view after reconciliation.
- Runtime event fixtures cover the observed step lifecycle, usage fields, failure status, deduplication and session relationships.
- Live parent/child delegation reconciles to six requests across two sessions without counting child usage twice. All 11 request IDs remain unique in SQLite.
- Name reconciliation reassigned all 11 request records to one canonical ID per exact agent name: four Root and seven Explorer requests. It retained original identities/config versions, copied eight version records to canonical identities, and rebuilt daily aggregates. The dashboard hides linked aliases by default; the collector resolver follows name mappings on future ingestion.
- Legacy telemetry reconciliation: the original 1,090 rows were 1,024 tool calls plus 66 summaries. The current 1,096-row JSONL contains 1,028 calls and 68 summaries. Normalized IDs match all 1,028 tool rows and 68 summary rows in SQLite after collector catch-up import.
- Collector and dashboard services are active. The OpenCode Dev server was not restarted for this reconciliation; the base OpenCode service remained untouched.
- The database, spool and edited code were backed up before reconciliation at `~/.local/state/opencode-dev/observability/backups/agent-name-merge-20261212/`. No commit was created.

## Known limitations

- The installed event schema reports `tokens.input`, `tokens.cache.read` and `tokens.cache.write` but does not document cache overlap semantics; the counters remain separate and no provider-verified cache ratio is claimed.
- OpenCode's runtime cost counter has no verified currency. It remains distinct from calculated price-catalogue cost. Unknown prices are not treated as zero.
- Provider quotas are not automatically queried; configured quota observations require evidence or user input.
- Task/slice IDs and accepted implementation outcomes are not exposed by the runtime event path. Cost per accepted change is therefore unavailable.
- Dropped-event count is not exposed through the dashboard health endpoint. The hash-only rejection log contains earlier oversized discovery-event rejections; the collector now accepts a bounded 1 MiB snapshot.
- The server's remote context may not provide a project directory. Such discovery runs are non-authoritative for retirement. Explicit snapshots work, but cross-project retirement remains incompletely scoped because scope membership is absent from the schema.
- The two pre-fix CLI-only token summaries (5,860 and 1,636 input tokens) have no correlated event/request identity and were not safely backfilled. The 11 persisted post-fix requests are new live observations.
- `Build`, `Plan`, `General` and `Explore` remain retired canonical history groups because no current exact-name agent is configured. Persisted telemetry contains no inference or tool records for these names. `Explore` was not merged with `explorer`; `Build` was not merged with `builder`. The user noted some defaults may perform background work beyond observed telemetry.
- The full test suite was not rerun after the merge follow-up; the last run before it passed 110 tests/431 expectations. The follow-up was checked with aggregate/API checks, database integrity/foreign-key checks and the dashboard JavaScript bundle.

See `RUNTIME_VALIDATION_20261212.md`, `STATUS.md`, `ARCHITECTURE.md` and `OPERATIONS.md` for operational detail.
