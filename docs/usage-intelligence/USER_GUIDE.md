# Usage Intelligence User Guide

## What the dashboard shows

Open `http://127.0.0.1:49376` on the machine running OpenCode Dev. The dashboard reads the SQLite history collected by this subsystem; it does not display sample or fabricated usage.

- **Overview and trends** show request counts, available token categories, runtime-reported cost by its own currency, catalog-calculated cost by currency, latency, errors and data coverage.
- **Agent, provider and model views** are built from discovered configuration and historical runtime records. Date range, agent, provider and model filters apply to totals and drilldown.
- **Requests and task/session views** expose retained request metadata and parent/child rollups. Direct session activity and task descendant totals are distinguished.
- **Prices and quotas** accept documented manual entries. Include the source, effective dates, currency and correct shared scope. Unknown prices, cache semantics and quotas remain unknown.
- **Forecasts** use observed month-to-date history and the assumptions shown in the form. They are scenarios, not guaranteed bills.
- **Benchmarks and recommendations** are advisory. Enter results from controlled, comparable tasks. The system stores task/toolset fingerprints and outcome metadata, not prompts. A route recommendation needs at least three matching benchmark observations and uses route-wide request volume when task attribution is missing.

Choose a date preset or custom date range, then optionally select discovered entities. Use CSV/JSON export for the currently filtered request history. The dashboard caps a single export at 50,000 records; narrow the range if the API returns HTTP 413.

## Agents remain OpenCode-owned

Create, edit, rename and remove agents using the native OpenCode configuration locations and procedures for this installation. The discovery process reads runtime-resolved agent definitions and bounded agent-file frontmatter. It does not write agent files or retain their prompt bodies. New and changed agents become visible on the next discovery pass or runtime observation.

Historical agents remain in the database after removal. If a rename cannot be tied to a stable source identity, the dashboard keeps the histories separate. Use **Identity reconciliation** to explicitly associate a historical identity with a current one. This records an annotation; it does not rewrite request rows or merge away history. The “show retired” control changes current-view visibility only.

The configured provider/model is a snapshot of the current assignment. Actual request model/provider metadata is used for historical attribution when the runtime reports it. A single agent can therefore have many actual models over time.

## Reading token and cost values

- When OpenCode emits assistant-message usage metadata, token counters come from that event. Missing or placeholder values remain unknown. Tool-call byte counts are not tokens.
- Cache read/write counters preserve provider semantics. A cache-read ratio is displayed as a counter ratio unless the provider semantics support a stronger interpretation. Cached input is not automatically assumed to be a subset or a separate billing category.
- OpenCode runtime cost is displayed separately because the event contract does not provide a verified currency or invoice semantics.
- Calculated cost uses a matching, effective-dated provider/model price record. Incomplete pricing or unknown cache billing semantics yields partial/unknown cost, not zero.
- A provider-reported cost, calculated API cost, subscription allocation and estimated economic cost are different concepts. Subscription allocation and currency conversion are not currently implemented.

Enter only prices and quota evidence applicable to the correct direct provider, reseller, project or account route. Never enter credentials. Quota scope must identify shared pools correctly; the dashboard does not discover authenticated billing data.

## History and exports

The default database is `~/.local/state/opencode-dev/observability/usage.sqlite3`. Daily usage/cost aggregates, pricing, configuration history, benchmark history and recommendations survive raw request retention. Default raw retention is 395 days for inference and system events, and 90 days for tool records; see `OPERATIONS.md` for settings and maintenance.

The SQLite database and JSONL spool contain allowlisted metadata. Treat them as private development activity data. File and directory permissions are restricted to the current user.
