# Usage Intelligence Project Status

Updated: 2026-12-12

## Milestones

| Milestone | Status | Evidence / remaining gate |
| --- | --- | --- |
| M0 — environment audit | Complete | Verified OpenCode v2.5.0, Bun v1.4.5, installed SDK/plugin declarations, service boundaries, event payloads and legacy telemetry. See `ASSESSMENT.md` and the compatibility findings in `RUNTIME_VALIDATION_20261212.md`. |
| M1 — persistent ingestion | Runtime path verified | Eleven live inference requests reached SQLite and dashboard through the plugin/spool/collector path. Actual token usage, provider/model, status, duration and opaque session/message identity persist. Unknown provider fields remain unknown. |
| M2 — dynamic discovery | Live inventory and user-approved name reconciliation applied | Latest explicit snapshot has 11 configured agents, 12 providers and 294 models. Exact case-insensitive name reconciliation created 49 links across 15 name groups. The dashboard's default view shows 11 canonical current rows; historical and merged identities remain available. Unscoped snapshots cannot retire entities. |
| M3 — pricing and quotas | Engine implemented; live monetary values unknown | Versioned pricing, cache-accounting choice, quota scopes and observations are supported. No verified prices, quotas, currency or subscription allocation are configured, so monetary costs remain unknown. |
| M4 — analytics and aggregates | Implemented and live parent/child validated | Parent task reports 2 sessions and 6 unique inference requests, including its child once. Direct agent usage remains distinct from task aggregate usage. |
| M5 — dashboard | Live inference data verified | Loopback dashboard shows all 11 persisted requests and dynamic entity data; `/api/health` is healthy. Pricing is explicitly unknown. |
| M6 — forecasts and recommendations | Advisory tooling implemented; evidence-limited | Forecast and comparison endpoints are available. Quality-adjusted live recommendations are not validated until sourced prices and matched benchmark evidence exist. No automatic assignments occur. |
| M7 — hardening and operations | Deployed; core checks pass | Database backup, integrity/export/retention operations, private storage, bounded spool, local services and docs are in place. Dropped-event count is not exposed by health API. |

## Scope controls

- Git root: `~/.config/opencode-dev`; changes remain uncommitted.
- OpenCode Dev collection is scoped to `opencode-dev`. `opencode-base-server.service` was not restarted or modified; the DRU architecture, worker registry, Rust Gate, mutation policies, compaction and assignments were not changed.
- OpenCode remains the source of truth for agent definitions and model assignments. Dashboard recommendations are advisory and never edit OpenCode configuration.
- Existing JSONL telemetry and both runtime-validation database backups remain intact.

## Verification and deployment log

- `bun test observability/tests scripts/tests` passed before the identity-merge follow-up: 110 passed, 0 failed, 431 expectations across 21 files. It was not rerun for the follow-up.
- Bun bundle checks passed for the collector, dashboard server and telemetry plugin.
- Active user services: `opencode-dev-server.service`, `opencode-dev-observability.service`, and `opencode-dev-observability-dashboard.service`.
- Dashboard address: `http://127.0.0.1:49376`; listener remains loopback-only.
- Dashboard `/api/health`: `ok`; SQLite integrity `ok`; foreign-key violations 0; migrations 1–9.
- Latest complete explicit project inventory: 317 entities (11 configured agents, 12 providers, 294 models). All 11 SDK agent names appear once in the canonical default dashboard view. The database retains 64 identity rows with 49 links across 15 exact-name groups; `Build`, `Plan`, `General` and `Explore` remain retired archive groups. `Explore` and `explorer`, and `Build` and `builder`, remain distinct names.
- Current database: 11 inference requests with 11 unique request IDs; 1,028 tool executions; 68 session summaries; 49 agent identity links. Overview totals remain 48,871 input, 216 output, 57,984 cache-read, 0 cache-write and 1,086 reasoning tokens. All requests have complete usage data and completed status. The current legacy JSONL has 1,028 tool-call and 68 summary records. Normalized IDs reconcile with SQLite with no missing/extra rows after collector catch-up import.
- The four Root requests and seven Explorer requests now each use one canonical agent ID. Historical configuration versions remain; eight versions were copied to canonical identities, increasing the version count from 63 to 71.
- Runtime validation used configured free routes; Antigravity was not used. The parent aggregate has six unique requests across two sessions; the separate standalone Explorer request remains a separate task.
- Preserved the initial runtime-validation backup and created `adapter-corrections-20261212`, `adapter-docs-pre-20261212` and `adapter-docs-final-preupdate-20261212` backups.
- Restarted `opencode-dev-server.service` during adapter validation and restarted only the collector for this identity-resolver update. `opencode-base-server.service` remained untouched at PID 1329; the OpenCode Dev service was not restarted for the merge.
- Created a consistent pre-merge SQLite/spool/code backup at `~/.local/state/opencode-dev/observability/backups/agent-name-merge-20261212/`.
- No commit was created.

## Remaining evidence and limits

- OpenCode exposes cache read/write counters, but installed schema does not establish their overlap with `tokens.input`; no cache-hit ratio is reported as verified.
- Runtime-reported cost has no verified currency. No provider prices, quota values, currency-conversion snapshots or subscription allocation were supplied.
- Task/slice IDs and accepted implementation outcomes are not exposed by the event stream. Cost per accepted code change is unavailable.
- Live rate-limit/error behavior was not exercised. The current health endpoint does not expose a dropped-event counter.
- Discovery runs can repeat complete inventory snapshots as sessions start; entity identity persistence remains deduplicated.
- The remote server context may lack a project directory. Default-location snapshots are now explicitly incomplete/non-authoritative and cannot retire entities. Explicit project discovery works, but retirement is not fully isolated between multiple explicit project scopes because scope membership is not represented in the current schema.
- The two CLI-only token summaries from the failed pre-fix validation (5,860 and 1,636 input tokens) have no correlated plugin request IDs and are not in SQLite. They cannot be safely backfilled; the 11 post-fix requests are separate verified observations.
- Four retired default-name groups (`Build`, `Plan`, `General`, `Explore`) remain archive-only because no current exact-name agent is configured. Persisted telemetry contains no inference/tool execution under those names; `Compaction` is a single active identity.
