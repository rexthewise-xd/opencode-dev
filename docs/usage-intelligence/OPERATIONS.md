# Usage Intelligence Operations

## Services and address

The optional user units are in `observability/systemd/`. They are separate from both OpenCode services:

- Collector: `opencode-dev-observability.service`
- Dashboard: `opencode-dev-observability-dashboard.service`
- Dashboard address: `http://127.0.0.1:49376`
- Database: `~/.local/state/opencode-dev/observability/usage.sqlite3`
- Durable event spool: `~/.local/state/opencode-dev/observability/spool/`

They default to loopback or local filesystem access. The dashboard must not be reverse-proxied or bound to a LAN/Tailscale address without a separate authenticated access design.

## Install and start

These steps install only the observability user services. They do not restart OpenCode Dev or base OpenCode.

```sh
install -d -m 0700 ~/.config/systemd/user
install -m 0600 ~/.config/opencode-dev/observability/systemd/opencode-dev-observability.service ~/.config/systemd/user/
install -m 0600 ~/.config/opencode-dev/observability/systemd/opencode-dev-observability-dashboard.service ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user enable --now opencode-dev-observability.service opencode-dev-observability-dashboard.service
```

Check service status and logs:

```sh
systemctl --user status opencode-dev-observability.service opencode-dev-observability-dashboard.service
journalctl --user -u opencode-dev-observability.service -u opencode-dev-observability-dashboard.service
curl --fail http://127.0.0.1:49376/api/health
```

Disable and stop only this subsystem with:

```sh
systemctl --user disable --now opencode-dev-observability.service opencode-dev-observability-dashboard.service
```

The installed OpenCode Dev process must naturally reload the updated telemetry plugin before runtime usage events can be observed. No OpenCode service restart is required to operate the dashboard, but the collector cannot ingest events that the running plugin has not emitted.

## CLI maintenance

Run commands from `~/.config/opencode-dev`:

```sh
bun run observability/ops.ts check
bun run observability/ops.ts backup ~/.local/state/opencode-dev/observability/usage-$(date -u +%Y%m%dT%H%M%SZ).sqlite3
bun run observability/ops.ts export csv ~/usage-requests.csv
bun run observability/ops.ts maintain
```

The backup command uses SQLite's online backup mechanism and creates a new file; it will not overwrite an existing path. Exports are created with mode `0600` and CSV formula prefixes are escaped. Avoid exporting to a shared or synchronized folder.

The initial post-import database backup is at `~/.local/state/opencode-dev/observability/backups/usage-intelligence-bootstrap-20261211.sqlite3`. It passed the integrity and foreign-key checks. Keep it as a recovery point; backups are outside Git.

## Restore and recovery

There is no in-place restore subcommand. Restore from a verified SQLite backup while the observability processes are stopped:

1. Stop the two observability services using the command above. Do not stop/restart OpenCode.
2. Preserve the current database and its `-wal`/`-shm` files together in a separately named recovery directory. Do not delete them.
3. Copy the backup to `~/.local/state/opencode-dev/observability/usage.sqlite3`; set database mode to `0600` and directory mode to `0700`.
4. Run `bun run observability/ops.ts check ~/.local/state/opencode-dev/observability/usage.sqlite3` from the config root and confirm integrity is `ok` with no foreign-key violations.
5. Restart only the two observability services and check `/api/health`.

The JSONL telemetry and spool are separate from SQLite and are not deleted by restore. Failed ingestion is retried from the spool; replay is idempotent. Malformed spool lines are accounted for without storing their raw content.

## Retention and data locations

Defaults are 395 days for raw inference/system events and 90 days for tool events. Daily aggregates and historical pricing/configuration/benchmark records are retained. Override the collector service environment with:

- `OPENCODE_OBSERVABILITY_INFERENCE_RETENTION_DAYS`
- `OPENCODE_OBSERVABILITY_SYSTEM_EVENT_RETENTION_DAYS`
- `OPENCODE_OBSERVABILITY_TOOL_RETENTION_DAYS`
- `OPENCODE_OBSERVABILITY_POLL_MS` (minimum 250 ms, maximum 60 seconds)

The collector rebuilds aggregates before pruning raw records. Retention only applies to the observability SQLite database; the existing telemetry JSONL and backups are preserved.

## Health checks and limitations

- `GET /api/health` reports schema versions, integrity, foreign-key status and record counts. A degraded integrity result returns `status: error`.
- `ops.ts check` performs database and foreign-key checks. `ops.ts backup`, `export` and `maintain` are the supported maintenance operations.
- Runtime-reported cost has no verified currency in the installed OpenCode event contract. Price and quota data require manual, sourced entries; currency conversion, subscription allocation, authenticated quota discovery, benchmark execution and direct task/slice attribution are not implemented.
- If a field is unavailable, it remains unknown. Inspect data coverage and the API health record counts before drawing conclusions.
- The service templates run from the user's configuration directory and use restrictive systemd sandboxing, but the dashboard is intended only for the local user on the workstation.
