# Usage Intelligence Change Log

## 2026-12-11 — Initial implementation

- Audited OpenCode Dev paths, existing instrumentation, runtime/API declarations, SQLite availability, test infrastructure and service boundary. See `ASSESSMENT.md`.
- Initialized an implementation-only Git repository in `~/.config/opencode-dev`; no commits were created. Live configuration, provider credentials, agent prompt files, backups, logs, dependencies and runtime state are ignored.
- Backed up existing telemetry integration files and `.gitignore` before modification. Backups remain outside Git.
- Added v2 OpenCode event normalization and a bounded metadata spool while preserving the existing tool-event JSONL format. No prompt, source, tool payload, authentication material or full config is persisted.
- Added SQLite migrations 1–9, idempotent ingestion, dead-process lock recovery, dynamic agent/provider/model discovery, configuration history, manual identity reconciliation, retention and aggregates.
- Added provider-aware versioned pricing, explicit cache accounting semantics, quota observations, separate runtime-reported and catalogue-calculated cost, forecasts, a benchmark ledger and advisory recommendation rules.
- Added the local loopback dashboard with dynamic entity filters, history, drilldown, CSV/JSON export, pricing/quota forms, forecast controls and recommendation review.
- Added integrity/export/backup/maintenance commands and optional user service templates. Operator and user guides document startup, recovery, known limits and data semantics.
- Installed and enabled the collector and dashboard user services. The dashboard serves only on `127.0.0.1:49376`. Startup imported 1,090 existing allowlisted telemetry records; SQLite reports 1,024 tool executions and no inference request yet.
- Validation: 101 tests passed across 21 files, and Bun bundles succeeded for the collector, dashboard server, operations CLI and browser assets. Runtime event ingestion remains pending because the already running OpenCode Dev process was not restarted; no claim of live-provider collection is made.
