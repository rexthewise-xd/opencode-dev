# Phase 0 Baseline Inventory — OpenCode Dev

Recorded 26 December 2026 (read-only capture, except the recorded 16:37 service restart).
Scope: `/home/rex/.config/opencode-dev` and its declared data/state directories.
This closes the Phase 0 deliverables: source-of-truth map, runtime/API compatibility
matrix, baseline inventory, known-limitations register, preservation and rollback record.

## 1. Source-of-truth map

Repository root: `/home/rex/.config/opencode-dev` (Git `main`, HEAD `d37187d`; 210 tracked files).
The working tree has 28 modified files: 20 from the 26 Dec runtime-drift fix, 9 pre-existing
unrelated edits (`lib/operational-visibility.ts`, `lib/scheduler-core.ts`,
`lib/worker-registry-core.ts`, `lib/worktree-manager.ts`, `plugins/worker-registry.ts`,
`scripts/ops-inspect.ts`, `scripts/tests/harness-tools.test.ts`,
`scripts/tests/operational-visibility.test.ts`, plus `plugins/harness-tools.ts` which overlaps).

| Capability | Authoritative source |
| --- | --- |
| Runtime version/API contract | `lib/open-code-runtime.ts` |
| Harness tools, guard canary, slice/assignment ops | `plugins/harness-tools.ts` (`Plugin.define`, `ctx.tool.transform`, Zod → JSON Schema) |
| Worker registry, two-phase dispatch, fencing | `lib/worker-registry-core.ts`, `lib/worker-registry-store.ts`, `plugins/worker-registry.ts` |
| Durable scheduler, slots, admission pause | `lib/scheduler-core.ts`, `lib/scheduler-store.ts` |
| Cooperative file gate, active-slice ownership | `plugins/rust-gate.ts`, `lib/agent-capabilities.ts`, `lib/work-package.ts` |
| Subprocess OS isolation (`bwrap`) | `lib/os-isolation-runner.ts` |
| Worktrees and crash recovery | `lib/worktree-manager.ts` |
| Verification quality, identity separation | `lib/verification-quality.ts` |
| Model eligibility / allocation | `lib/model-eligibility.ts`, `lib/model-allocation.ts` |
| Provider metadata (authoritative) | `providers.json` beside `opencode.json`, `lib/provider-registry.ts` |
| Usage/cost measurement and attribution | `lib/provider-usage.ts`, `lib/benchmark-*.ts`, `observability/` |
| Telemetry store (read-only observation) | `observability/` (collector, dashboard, economics, store) |
| Operational visibility / guarded controls | `lib/operational-visibility.ts`, `scripts/ops-inspect.ts` |
| TOFU project-command trust | `lib/tofu-trust.ts`, `lib/project-verification-policy.ts` |
| Repository audit / sanitized SQLite export | `scripts/repo-audit.ts` |
| Conformance fixtures | `scripts/conformance/gate0-*.mjs`, `scripts/conformance/gate1-t06-*.mjs` |
| Runtime configuration (live, untracked) | `opencode.json`, `agents/*.md`, `providers.json`, `server.env`, `service.json` |
| Project rules and policy | `AGENTS.md`, `docs/orchestration/recovery/phase10b-enforcement-matrix.md` |
| Public docs / CI | `docs/public/*.md`, `.github/workflows/ci.yml` |

Git boundary: `.gitignore` tracks implementation, profiles (`agents/*.md`), tests, rules,
observability, CI and docs; it excludes `opencode.json`, `providers.json`, `service.json`,
`server.env`, `provider-keys/`, `.secrets/`, databases, backups, `package-lock.json`,
`node_modules/`, `local-plugins/`, `.opencode/`, `.jeikcode/`, commands/skills/templates.
`git check-ignore` confirms the runtime config files are excluded.

## 2. Runtime / API compatibility matrix

| Component | Version / requirement | Source of truth | Verification |
| --- | --- | --- | --- |
| OpenCode binary | `opencode 2.6.7-1` (pacman), `/usr/bin/opencode`, SHA-256 `cff1806e924875ca92d97f15c9c50d3a61c85a8d7d5a6a5f1d5ab3e82ccab9f1` | host package | `opencode --version`, live `server.info()` → `2.6.7` |
| Supported runtime contract | major line `2`, `>= 2.5.1`, all required APIs present; verified `2.6.7` | `lib/open-code-runtime.ts` (`SUPPORTED_OPENCODE_RUNTIME_MAJOR=2`, `MINIMUM=2.5.1`, `SUPPORTED=2.6.7`) | `scripts/tests/open-code-runtime.test.ts` |
| Required runtime APIs | `tool.transform`, `permission.assert`, `session.create/prompt/remove/interrupt` | `checkOpenCodeRuntimeContract` | unit tests + isolated fixtures |
| Plugin API | `@opencode/plugin` `2.6.7`, `Plugin.define` (`id`, async `setup(ctx)`) | `package.json`, `bun.lock` | 11 plugin entrypoints build |
| Zod | `4.1.8` (`z.toJSONSchema`) | `package.json` | plugin build + tests |
| Client package | `@opencode/client` `2.6.7` (ignored conformance cache) | `node_modules/.cache/orchestration-conformance/runtime/` | fixtures use `make({ baseUrl, headers })` |
| Server/API line | native V2 (`serve --hostname 100.88.198.7 --port 49374`); `/doc` serves web UI HTML, not health JSON | service unit | authenticated `server.info()`/`location.get()` |
| Auth mode | HTTP Basic (`OPENCODE_SERVER_USERNAME`/`OPENCODE_SERVER_PASSWORD` from `server.env`); unauthenticated calls rejected | `server.env` | T-02 fixture + live smoke |
| HTTP API surface | client SDK: `server.info`, `location.get`, `session.create/prompt/remove`, `event.subscribe`; `/session?directory=` returns HTML fallback | `@opencode/client` contract | fixtures |
| Event schema | `session.created`, `session.inbox.delivered`, `session.execution.{started,succeeded,failed,interrupted}`, `session.tool.{called,success,failed}`, `session.text.ended`, `session.step.ended`, `permission.asked`, `session.idle`, `session.status`, `provider.updated`, `model.updated`, `agent.updated`, `mcp.status.changed` | `@opencode/client` event union + fixtures | Gate 0 fixtures |
| Tool argument schema | JSON Schema projected from Zod object (`z.toJSONSchema(z.object(definition.args))`) via `ctx.tool.transform`; 11 harness tools | `plugins/harness-tools.ts` | unit tests + T-06 fixture |
| Bun | host `1.5.0`; CI pins `1.4.5` | `.github/workflows/ci.yml` | **drift: host vs CI pin** |
| OS isolation | `bwrap 0.13.1`, user namespaces, Linux only | `lib/os-isolation-runner.ts` | Gate 1 tests |
| Historical baseline (superseded) | OpenCode v2.5.0 + `@opencode-ai/sdk`/`plugin` 1.4.7 (mixed V1/V2, not coherent) | 16 Dec read-only baseline | superseded by native V2 migration |
| Prior pinned contract (superseded) | OpenCode `2.5.1` + `@opencode/plugin` 2.5.1 exact-pin guard | implementation log 16 Dec | replaced 26 Dec by `2.x >= 2.5.1` guard |
| macOS / Windows | unsupported (fails closed) | — | no conformance evidence |

Gate 0 (T-01–T-05) passed on 2.5.1 and was re-verified on 2.6.7; Gate 1 T-06–T-10 evidence
was established on 2.5.1 (18 Dec); only T-06 was re-run on 2.6.7 (26 Dec). Re-run T-07–T-10
before treating Gate 1 as closed on 2.6.7.

## 3. Baseline inventory (live state, read-only)

### Services and processes
| Unit | State | Process |
| --- | --- | --- |
| `opencode-dev-server.service` | active/running, PID 94358, started 2026-12-26 16:37:29 IST | `/usr/bin/opencode serve --hostname 100.88.198.7 --port 49374` (v2.6.7) |
| `opencode-base-server.service` | active/running, PID 4297 | `/usr/bin/opencode serve --hostname 100.88.198.7 --port 49375` |
| `opencode-dev-observability.service` | active/running, PID 4209 | `bun run observability/collector/run.ts` |
| `opencode-dev-observability-dashboard.service` | active/running, PID 4208 | `bun run observability/dashboard/server.ts` |
| `opencode-pty` daemon | running, PID 26560 | `/home/rex/.cache/opencode/bin/opencode-pty/0.6.1-...` |

Service unit: `/home/rex/.config/systemd/user/opencode-dev-server.service` +
drop-in `10-gproxy-only.conf` resetting `EnvironmentFile` to `server.env`.
Environment: `OPENCODE_CONFIG_DIR`, `XDG_DATA_HOME=/home/rex/.local/share/opencode-dev`,
`XDG_STATE_HOME=/home/rex/.local/state/opencode-dev`.

### Data stores
| Store | Path | Size / schema | Notes |
| --- | --- | --- | --- |
| OpenCode session DB | `~/.local/share/opencode-dev/opencode/opencode.db` (+`-wal`,`-shm`, mode 0600) | 150.1 MB, 41 tables (`session`, `session_v2`, `session_message`, `session_part`, `event`, `permission`, `project`, `worktree`, ...) | 2 `session_v2`, 20 `session_message`, 17 `session_part`; latest sessions directory `/home/rex/Code/DRU`, version `2.6.7` |
| Collector telemetry DB | `~/.local/state/opencode-dev/observability/usage.sqlite3` (+wal/shm) | 7.6 MB, schema migrations 1–9, 24 tables | 2149 `inference_requests`, 123 `sessions`, 3043 `tool_executions`, 0 `benchmark_runs` |
| JSONL tool spool | `~/.local/state/opencode-dev/telemetry/tool-calls.jsonl` | 754 KB | tool-call telemetry spool |
| Source-tree placeholder | `observability/telemetry.db` | 0 bytes | not live state |
| Harness registry/scheduler | `<workspace>/.opencode/state/worker-registry.json`, `scheduler.json`, `worktrees.json`, `git-repo.lock` | project-local | absent in `/home/rex/.config/opencode-dev`; `ops-inspect` reports empty tree, 4 slots (verifier 1, recovery 1) |
| TOFU approvals | `${XDG_STATE_HOME:-~/.local/state/opencode-dev}/tofu-approvals.json` | mode 0600 | absent until first project command approval |
| OpenCode state dir | `~/.local/state/opencode-dev/opencode/` (kv.json, frecency.jsonl, model.json, prompt-history.jsonl, pty/) | — | runtime app state |
| Auth | `~/.local/share/opencode-dev/opencode/auth.json` mode 0600 | 3 bytes | empty object |

### Profiles, models, permissions, exposure
- `opencode.json`: `default_agent: orchestrator`; `shell: /bin/zsh`; built-ins `plan`, `build`, `general`, `explore` disabled; `experimental.subagent_depth: 1`; `tool_output` 400 lines / 16 KiB; compaction enabled.
- Agents (`agents/*.md`, 8 active, mode 0644): `orchestrator` (primary), `root` (primary, admin), `builder`, `coder`, `explorer`, `producer`, `reviewer`, `verifier` (subagents). Each pins `model: gproxy/<logical>`.
- Providers (`providers.json` + `opencode.json`): `gproxy` (openai-compatible, `http://100.88.198.7:8787/v1`) with 9 logical models (default, builder, coder, explorer, orchestrator, producer, reviewer, root, verifier); API key is inline in `opencode.json` (outside git).
- Permissions: shell allow-list (cargo/rtk/git/lspmux/ast-grep/lockdoc/opencode mcp/plugin), deny rules (`rm -rf*`, `sudo *`, `git push --force`, `git reset --hard*`, `cargo publish`, edits to `Cargo.lock`/`target`/module-coded env), secret reads denied/ask; MCP deny list (codebase-memory, lockdoc, context7, playwright).
- MCP servers declared: `codebase-memory` (local, 17 tools), `lockdoc` (local, 3 tools), `context7` (remote, 2 tools); all `codemode: true`, all denied by global permission rules.
- Code Mode / native subagent exposure: MCP servers are `codemode: true` but denied; worker profiles deny `subagent`; `session.move` not granted; orchestrator delegates only to worker roles.
- Event/MCP log evidence after restart: `mcp connected server=lockdoc tools=3`, `codebase-memory tools=17`, `context7 tools=2`; `harness-telemetry` discovery snapshot `agents=11 providers=2 models=18`.

### Config backup directories (existing, untouched)
- `~/.local/share/opencode-dev/backups/` (2.6 MB, 11 snapshot dirs: harness-tools migrations, orchestration redesigns)
- `~/.local/state/opencode-dev/backups/` (60 MB, 2 dirs: harness hardening 20261210)
- `~/.config/opencode-dev/backups/` (384 KB, 5 dirs: routing, gproxy migration, usage intelligence)
- Credential files: `server.env`, `service.json`, `provider-keys/*`, `.secrets/*` all mode 0600.

## 4. Known-limitations register

From `docs/public/SECURITY.md`, `docs/orchestration/recovery/phase10b-enforcement-matrix.md`, plan §11 and the implementation log:
4. **Production-model harness invocation verified (26 Dec):** live `gproxy` stress test in disposable `/tmp/opencode/live-stress-*` completed orchestrator dispatch + coder claim/edit/test/submit → `ready_for_verification` (`succeeded`).
5. **Gate 1 T-07–T-10 re-verified (26 Dec):** 13/13 isolation/path-identity/containment tests + zero unisolated `spawn`/`spawnSync` audit pass on current 2.6.7 host.
3. **OS isolation Linux-only** (`bwrap`); macOS/Windows unsupported and fail closed.
4. **Credential mask list is fixed** — credentials outside `CREDENTIAL_MASKS` inside an allow-listed host tree (`/usr`, `/lib*`, `/bin`, `/sbin`, `/etc`, the pinned Rust toolchain directory) remain readable (writable boundary enforced). Masks are applied after every other mount, so a mask always wins over a previously mounted directory.
5. **Rust runtime staging is a second writable host-backed path** — besides the workspace, the private per-invocation staging directory (`mkdtemp`, mode 0700) is bound writable so cargo can unpack crates and cargo-deny can lock its advisory DB. It is temporary and removed on completion, but abrupt termination (SIGKILL) can leave it behind; no broad startup cleanup is performed so a concurrent run's staging is never deleted.
5. **Code Mode/subagent restrictions are profile conformance**, not per-tool-call re-verification.
6. **No live multi-arm benchmark dataset** — Phase 6 arms are pipeline/statistics-verified only; fixture calibration and paid budget remain open.
7. **External blocker in `/home/rex/Code/DRU`** (outside OpenCode Dev scope): both `slice-63.md` and `slice-64.md` are `active: true`; `rust-gate` denies builder edits until one is closed. Do not edit DRU without authorization.
8. **CI Bun pin drift** — `.github/workflows/ci.yml` pins Bun `1.4.5`; host runs `1.5.0`.
9. **Stale ignored `package-lock.json`** (ignored by `.gitignore:46`, still 2.5.1 era).
10. **Pre-26-Dec recovery snapshot checksums no longer match working fixtures** — `gate0-conformance-20261216/SHA256SUMS.txt` matches the preserved copies, but the working `scripts/conformance/gate0-*` and `scripts/tests/open-code-runtime.test.ts` changed on 26 Dec; a new 2.6.7 snapshot is preserved (see §5).
11. **`auth.json`, `service.json`, `server.env` contain no printed secrets here**; provider API key is inline in untracked `opencode.json`.

## 5. Preservation and rollback record

- **Repository baseline**: Git `main` HEAD `d37187d`; 28 modified files uncommitted (9 pre-existing unrelated). Rollback of the 26 Dec runtime-drift fix = restore the 20 session-touched files or `git checkout -- <file>` for those; do not touch unrelated edits.
- **Pre-native-V2 restore**: `docs/orchestration/recovery/pre-native-v2-20261216/` (package manifest, locks, plugin entrypoints) — restore and remove `lib/open-code-runtime.ts` import to revert the native V2 migration/guard.
- **Pre-T-05 restore**: `docs/orchestration/recovery/pre-t05-20261216/` (worker-registry core/store/plugin/test).
- **Gate 0 (2.5.1) conformance checkpoint**: `docs/orchestration/recovery/gate0-conformance-20261216/` — all 7 stored fixtures verify with `sha256sum -c` from the repo root; README has restore commands.
- **Gate 0 (2.6.7) conformance checkpoint**: `docs/orchestration/recovery/gate0-conformance-20261226/` — copies of current `scripts/conformance/gate0-*.mjs`, `gate1-t06-*.mjs` and `scripts/tests/open-code-runtime.test.ts` with SHA-256 manifest.
- **Policy/plan snapshots**: `AGENTS.before-line-policy.md`, `PLAN.before-implementation.md`, `phase10b-enforcement-matrix.md`.
- **Runtime config/state backup procedure before any future upgrade**: copy `opencode.json`, `providers.json`, `agents/`, `service.json`, `server.env` (do not publish), the systemd unit + drop-in, and the SQLite databases (`opencode.db` + WAL/SHM, `usage.sqlite3` + WAL/SHM) to a user-only directory; validate session-history migration on copies first. Never switch production service between runtime lines for exploratory testing.
- **Runtime rollback**: restore previous `@opencode/plugin` version in `package.json`/`bun.lock` (`bun install`), restore previous `lib/open-code-runtime.ts` guard, rebuild plugins, then `systemctl --user restart opencode-dev-server.service`. Service definition can be restored from the systemd unit/drop-in copies.

## 6. Phase 0 exit checklist

| Requirement | Status | Evidence |
| --- | --- | --- |
| 1. Authoritative source files per capability | Done | §1 |
| 2. Service/process/data-store state recorded read-only | Done | §3 |
| 3. Exact binary, API line, plugin API, packages, lockfile, entrypoint, event schema, routes, auth, tool schema | Done | §2 |
| 4. Runtime compatibility matrix (historically 2.5.0 + 1.4.7 incoherent; now native V2 2.6.7) | Done | §2 |
| 5. Profiles, models, permissions, Code Mode/subagent exposure, runtime inventory | Done | §3 |
| 6. Backups and state migrations (OpenCode session DB, registry/scheduler, telemetry DB schema 1–9) | Done | §3, §5 |
| 7. Git repository/source boundary reconciled | Done | §1 (Git `main`, 210 tracked, runtime config ignored) |
| 8. Restorable baseline and written rollback procedure | Done | §5 |
| 9. One exact supported runtime contract selected | Done | `lib/open-code-runtime.ts`: major 2, `>= 2.5.1`, APIs checked, verified 2.6.7 |
| Deliverables: source map, compatibility matrix, baseline inventory, limitations register, preservation/rollback record | Done | this file |
| Exit: every planned change has source file, live-state dependency, version boundary, rollback path | Done | §1–§5 |

**Phase 0 closed 26 December 2026.** Remaining gaps are tracked in §4; the guard contract is
`2.x >= 2.5.1` with required APIs, and the current verified pin is OpenCode 2.6.7 +
`@opencode/plugin` 2.6.7 + `zod` 4.1.8.
