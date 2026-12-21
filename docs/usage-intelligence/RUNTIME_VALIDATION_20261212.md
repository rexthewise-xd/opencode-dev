# Runtime Validation — 2026-12-12

## Result

**End-to-end inference telemetry is verified on OpenCode v2.5.0.** Eleven real inference requests reached SQLite and the dashboard through the OpenCode Dev telemetry plugin and sanitized spool. A project-scoped discovery run returned the current 11-agent, 12-provider and 294-model inventory. Parent/child requests deduplicate and roll up once.

This report supersedes the earlier failed adapter validation recorded below. It does not claim verified billed cost, cache billing semantics, provider quotas or benchmark quality.

## Scope and safeguards

- Read `IMPLEMENTATION_REPORT.md`, `STATUS.md`, `ARCHITECTURE.md` and `OPERATIONS.md` before changes.
- Preserved the original runtime-validation backup at `~/.local/state/opencode-dev/observability/backups/runtime-validation-20261212/`.
- Created a pre-correction database/spool backup at `~/.local/state/opencode-dev/observability/backups/adapter-corrections-20261212/`. Backed up the four edited documents at `~/.local/state/opencode-dev/observability/backups/adapter-docs-pre-20261212/`.
- During adapter validation, restarted only `opencode-dev-server.service` to load the updated telemetry plugin and restarted the collector for parser changes/import catch-up. For the user-confirmed name merge, restarted only the collector to load the identity resolver. Current services are active: Dev server PID 111860, collector PID 136575 and dashboard PID 16115.
- `opencode-base-server.service` was not restarted or modified; its PID remained 1329. No agent/model assignments, permissions, provider credentials or harness policies were changed.
- Validation inference used configured free routes (NVIDIA Build and Kilo Gateway); Gemini Antigravity was not used.

## Legacy telemetry reconciliation

At the initial validation point, the 1,090-line legacy JSONL contained 1,024 `tool_call` records and 66 `session_summary` records. The 66 summaries explain the difference from the 1,024 SQLite tool-execution rows: summaries are a separate metadata record type, not lost tool executions and not inference requests.

Validation added six JSONL records. The current file has 1,096 records: 1,028 tool calls and 68 summaries. SQLite now has 1,028 tool-execution rows and 68 summary rows. Read-only identity reconciliation compared normalized event IDs from the JSONL with SQLite: all 1,028 tool IDs and all 68 summary IDs matched; no missing or extra IDs remained after the collector catch-up import. Tool rows comprise 1,024 imported legacy rows and four later OpenCode-spool rows. Replayed records are idempotent.

The separate request store has 11 requests with 11 unique request IDs. Duplicate terminal observations for a request did not create duplicate request rows.

The two pre-fix CLI-only examples cited in the earlier failed validation (5,860 input / 3 output / 34 reasoning, and 1,636 input / 3 output / 22 reasoning / 4,224 cache-read) are not present as request rows: none of the current records has either input count. Those earlier requests had no plugin event/request identity in the failed baseline, so they could not be safely correlated or backfilled. The 11 records below are new post-fix runtime observations; this is a known historical telemetry gap, not a claim that the two earlier CLI summaries were recovered.

## OpenCode v2.5.0 compatibility findings

The installed runtime reports OpenCode v2.5.0 and the cached SDK package is `@opencode-ai/sdk` 1.19.6.

- The installed SDK declares generated compatibility methods `client.app.agents({ query: { directory } })`, returning `data: Agent[]`, and `client.provider.list({ query: { directory } })`, returning `data: { all: Provider[]; connected: string[] }`.
- The live v2 client used by this service is constructed from the plugin's supported `serverUrl` plus the existing server credentials held in memory; the object-style server plugin context does not itself expose the legacy `PluginInput.client`. The adapter uses `client.v2.agent.list`, `client.v2.provider.list` and `client.v2.model.list`, with `{ location: { directory } }` arguments and successful `{ data: { location, data: [...] } }` envelopes. The generated compatibility methods are supported as alternate shapes, but their `/agent` and `/provider` routes returned `200 text/html` SPA fallback responses here and are rejected as inventory.
- The running object-style server-plugin context supplies event/session/tool hooks and `serverUrl`, but not an SDK `client`. The public legacy `PluginInput` declaration separately exposes `client`. The adapter constructs the v2 SDK client with `createOpencodeClient` from the supported `serverUrl`, passing the existing OpenCode server Basic Auth environment values in memory; it never logs or persists them. An injected client and context facades remain fallback paths for other hosts.
- The SDK's typed v2 step events are `session.next.step.started`, `.ended` and `.failed`. The running OpenCode v2.5.0 plugin stream emitted `session.step.started` and `session.step.ended`; both public typed and observed runtime forms are handled. The CLI's `step_finish` line is not treated as a plugin event.

Discovery was validated against the current DRU project inventory: 11 configured agents, 12 configured providers and 294 models (317 entities). After the user's explicit name-merge instruction, the database retains all 64 agent identity rows and has 49 reconciliation links across 15 exact case-insensitive name groups. This leaves 11 current canonical agent rows for the dashboard's default view; its history toggle includes merged aliases and retired identities. Historical configuration-version rows are retained, with eight version records copied to canonical IDs so request attribution remains linked to the relevant configuration history. The Explorer runtime identity and configured identity now share one canonical ID.

The remote service context does not always include a project directory. Such default-directory discovery still upserts observed entities but is marked incomplete and non-authoritative, so it cannot retire entities from another configuration scope. An explicit location-backed SDK discovery produced the complete project snapshot above. The current schema has no per-entity scope membership, so retirement from one explicit project snapshot is not fully isolated from other project scopes; this remains a limitation.

No agent roster or provider/model catalogue is hardcoded in discovery or dashboard source. The source scan for the current roster returned no matches in those production paths.

## User-confirmed agent name merge

The user authorized exact-name identity merging for this harness. Matching is case-insensitive exact equality; no fuzzy names were combined. Inference requests were reassigned to canonical agent IDs, and daily usage/cost aggregates were rebuilt. The 11 request rows and token totals are unchanged; all seven Explorer requests now share one canonical ID, and all four Root requests share one canonical ID.

The `Build`, `Plan`, `General` and `Explore` groups have no current exact-name agent, so each remains a retired archive identity with duplicate history linked to it. Persisted inference and tool-execution telemetry has no records for those names. `Explore` remains distinct from `explorer`, and `Build` from `builder`. `Compaction` has one active identity and was left as-is. All 64 entity rows and all original configuration versions remain in the database; the version count increased from 63 to 71 because eight historical versions were copied onto canonical identities.

The collector resolves future request agent names through these identity links. The dashboard hides linked aliases in its normal agent view and retains them behind “Show merged and retired agent history.”

## Inference lifecycle and actual payload

The verified live source is the OpenCode plugin event stream's public step lifecycle, not the CLI's `step_finish` output. SQLite confirms all 11 live records have `usage_source=opencode_step_ended` and `raw_usage_schema_version=opencode-step-event-v2`. The CLI output was useful for identifying token fields, but was not used as the event source:

1. `session.step.started` carries `timestamp`, `sessionID`, `assistantMessageID`, `agent`, and `model` with `providerID` and `id`.
2. `session.step.ended` carries the same session/message identity, completion `timestamp`, `finish`, `cost`, and `tokens` with `input`, `output`, `reasoning`, `cache.read` and `cache.write`.
3. `session.step.failed` supplies the terminal error path; missing token fields remain unknown.

The adapter pairs step start/end events by `sessionID` and `assistantMessageID`, hashes identifiers before persistence, and derives duration from the observed start/end timestamps. Repeated observations reconcile to one SQLite request. The `message.updated` assistant-message normalizer is also implemented, but none of the 11 live records originated from it. Session context and session-created events provide agent/session relationship context; parent session identity is obtained from the session event's `info.parentID`.

The first focused live request was an Explorer request through `nvidia-build / nemotron-3.5-lightning`. The dashboard shows one completed request with 8,323 input tokens, 3 output tokens, 0 cache-read tokens, 0 cache-write tokens, 55 reasoning tokens and 371 ms duration. The event supplied provider and model IDs, an agent name, session/message identity, token counters, timestamps and completion status. The persisted session/message/request IDs are opaque hashes.

Across all 11 requests, the dashboard reports 48,871 input tokens, 216 output tokens, 57,984 cache-read tokens, 0 cache-write tokens and 1,086 reasoning tokens. All 11 have complete usage metadata and completed status. The latest request row shows provider `nvidia-build`, actual model `nemotron-3.5-lightning`, agent `explorer`, 1,987 input, 3 output, 6,336 cache-read, 0 cache-write, 32 reasoning tokens and 153 ms duration. Session and request identifiers are persisted as opaque hashes. Cache counters are retained as separately reported categories. The SDK schema names the counters but does not document whether cache-read is included in `tokens.input`; the adapter does not infer overlap or present a cache-hit ratio as provider-verified.

OpenCode reported runtime cost `0` on these free-route requests, but exposed no billing currency. This is kept separate from calculated cost. No prices were supplied, so calculated cost remains unknown; zero is not represented as a verified billed amount.

## Parent/child attribution and dashboard

A small Root-to-Explorer delegation completed successfully. The parent task has two sessions and six inference requests: four directly attributed to Root and two to its Explorer child. Its aggregate is 26,264 input tokens, 201 output tokens, 38,976 cache-read tokens and 0 cache-write tokens. The task endpoint reports six requests, not eight; child requests are included once. The separate standalone Explorer smoke request remains its own one-session, one-request task. Dashboard `/api/requests` returns all 11 persisted request records, and `/api/tasks` exposes these rollups.

Agent/provider/model filters are populated from discovered entities. Pricing fields are unknown, as expected. No parent or child totals are substituted for direct agent consumption.

## Health, spool and logs

- Dashboard: `http://127.0.0.1:49376`; `/api/health` reports `ok`, SQLite integrity `ok`, zero foreign-key violations and migrations 1–9.
- The OpenCode log at `/home/rex/.local/share/opencode-dev/opencode/log/opencode.log` contains seven `harness-telemetry.ts` server-plugin references after the current Dev process start (2026-12-12 00:02:20 UTC), including file-entrypoint load records. Live request rows after that process start corroborate the active plugin path.
- Collector and dashboard user services are active. Collector ingestion logs show accepted spool events with no rejected events after the 1 MiB bounded snapshot limit was applied.
- The active spool has no pending event file. `rejected-events.jsonl` remains as a 4,298-byte hash-only rejection log from earlier oversized configuration snapshots; it is preserved. The collector now accepts the full dynamic model snapshot within its bounded 1 MiB event limit.
- The previous collector process logged repeated ingestion errors while it was still running the pre-correction parser. Those errors stopped after the collector restart; there are no fresh ingestion failures in the current service log window.
- The dashboard health API does not expose a dropped-event counter. Dropped-event count is therefore unknown, not zero.
- Final database checks: 11 unique inference requests, 1,028 tool executions, 68 session summaries, 49 agent identity links, integrity `ok`, foreign-key violations 0. Discovery has 89 runs; the latest explicit project snapshot is complete with 317 entities. Default-location snapshots are deliberately incomplete/non-authoritative for retirement.

## Tests and builds

- The adapter test run before this identity-merge follow-up passed: 110 tests, 0 failed, 431 expectations across 21 files. Tests were not rerun for this follow-up.
- The dashboard JavaScript bundled successfully after the UI update. The collector was restarted and is active with the updated identity resolver; live database/dashboard API checks passed.
- Discovery tests cover the installed v2 response envelope with dynamically sized agents/providers/models; generated compatibility response schemas; secret-field filtering; large bounded inventory snapshots; partial discovery; and persistence. The live SDK inventory has 11 configured agent names, all represented in the canonical dashboard view after explicit reconciliation.
- Event tests cover observed v2.5.0 step payloads, typed v2 events, start/end/failure normalization, duplicate terminal observations, token categories and session relationships.
- No broad benchmark or model comparison was run.

## Remaining limits and discrepancies

- Cache read/write fields are reported counters; provider billing overlap semantics are not established by the installed schema.
- Runtime cost has no verified currency. API prices, subscription allocation, provider quota discovery and currency conversion remain unknown/unconfigured.
- Task/slice IDs and successful implementation acceptance are not exposed in these events. Parent/child session rollup is verified, but cost per accepted code change is not.
- Live error/rate-limit capture and dropped-event counts were not exercised or exposed in the health API.
- The discovery trigger can create repeated complete snapshots; entity and request persistence remain deduplicated. No inference duplicate was observed.
- The service's remote runtime context may lack the active project directory. Explicit project-scoped discovery works, but cross-project retirement is not fully scoped in the current schema; absent entities must not be interpreted as removed from every project.
- The two pre-fix CLI-only requests with 5,860 and 1,636 reported input tokens have no matching persisted request identities and remain unrecoverable from the observed plugin stream. Post-fix collection is verified on 11 subsequent requests.
- The four retired default-name groups (`Build`, `Plan`, `General`, `Explore`) remain archive-only because no current exact-name configured agent exists. No inference or tool execution was found for those names in persisted telemetry; the user noted some may be used for background work outside the observed events.
