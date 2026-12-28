# Security, Permissions & Limitations

- **Fail-closed guard canary (`T-06`)**: `harness-tools` setup verifies runtime version is on the supported `2.x` line (`>= 2.5.1`, currently verified on `2.6.7`), required host APIs, and readable declared permissions; any failure registers zero tools and dispatches zero sessions.
- **No autonomous root exemption**: `rust-gate` enforces slice/claim/path rules on `root` unless explicit `OPENCODE_DEV_ADMIN=1` is set by the human operator.
- **Hard-denied metadata**: `.git/**`, `service.json`, `server.env`, `provider-keys/**`, `.secrets/**`, plugin loaders, and `backups/**` are denied across all agents.
- **Profile exposure**: constrained worker profiles deny `subagent`, `session.move`, and `execute` (Code Mode); `orchestrator` delegates only to worker roles, never `root`.
- **Credential-mode doctor**: `harness_doctor` and `scripts/repo-audit.ts` flag group/world-readable credential files without printing contents.
- **Sanitized diagnostics**: `exportSanitizedSqliteCopy` operates only on a disposable copy with `PRAGMA secure_delete = ON` + `VACUUM INTO`.

See `docs/orchestration/recovery/phase10b-enforcement-matrix.md` for the full attack-to-defense matrix, known limitations, and 9-item release-blocker policy.
