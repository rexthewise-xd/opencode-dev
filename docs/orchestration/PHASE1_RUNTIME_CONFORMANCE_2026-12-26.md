# Phase 1 Runtime Conformance Report — OpenCode 2.6.7 Native V2

Recorded 26 December 2026. Scope: `/home/rex/.config/opencode-dev`.

## 1. Selected runtime / plugin / SDK contract

| Component | Version / Contract | Source of truth |
| --- | --- | --- |
| OpenCode binary | `opencode 2.6.7-1`, `/usr/bin/opencode` | host package |
| Runtime guard | major `2`, `>= 2.5.1`, required APIs (`tool.transform`, `permission.assert`, `session.{create,prompt,remove,interrupt}`) | `lib/open-code-runtime.ts` |
| Versioned adapter | `OpenCodeRuntimeAdapter` (`createOpenCodeV2Adapter`) | `lib/open-code-runtime.ts`, `plugins/harness-tools.ts` |
| Plugin SDK | `@opencode/plugin@2.6.7` (`Plugin.define({ id, setup })`) | `package.json`, `bun.lock` |
| Client SDK | `@opencode/client@2.6.7` (`make({ baseUrl, headers })`) | conformance cache + `package.json` |
| Schema | `zod@4.1.8` (`z.toJSONSchema`) | `package.json` |
| Bun | `1.5.0` (pinned in `.github/workflows/ci.yml` and `docs/public/BENCHMARKS_AND_COMPATIBILITY.md`) | `.github/workflows/ci.yml` |
| Legacy V1 imports | 0 (`@opencode-ai/plugin` and `@opencode-ai/sdk` absent from live `plugins/`, `lib/`, `scripts/`) | static scan |

## 2. Versioned adapter contract (`lib/open-code-runtime.ts`)

`createOpenCodeV2Adapter(ctx)` wraps OpenCode 2.x native APIs behind `OpenCodeRuntimeAdapter`:
- `contract`: `checkOpenCodeRuntimeContract(ctx)` (fails closed on `< 2.5.1`, non-`2.x` major, or missing APIs).
- `capabilities`: reports optional `session.get`, `tool.list`, and `event.subscribe` availability.
- `session.create({ body, query })`: forwards `body` and normalizes `query.directory` to `location: { directory }` when `body.location` is omitted (required so isolated worktree sessions bind to the worktree rather than the parent directory).
- `session.promptAsync({ path: { id }, body: { parts } })`: joins non-empty text parts and calls `ctx.session.prompt({ sessionID, text, resume: true })` (no model/agent override).
- `session.delete` → `ctx.session.remove({ sessionID })`; `session.abort` → `ctx.session.interrupt({ sessionID })`.

## 3. Isolated conformance evidence (real `/usr/bin/opencode` 2.6.7)

All isolated fixtures ran against `GATE0_CANDIDATE=/usr/bin/opencode` (2.6.7):
- **T-01 (runtime/plugin/auth)**: `server.info()` → `2.6.7`; unauthenticated rejected; 11 `harness_*` tools registered via `ctx.tool.transform` with Zod JSON Schema; `ctx.permission.assert` enforced; zero V1 imports.
- **T-02 (headless lifecycle)**: `gate0-headless-client.mjs` and `gate0-headless-harness-client.mjs` both passed — `session.created`, `session.inbox.delivered`, `session.tool.success` (`harness_context` / `orchestration_conformance_echo`), `session.execution.succeeded`, zero `permission.asked`, zero MCP activity within 30s watchdog.
- **T-03 (permissions)**: `gate0-permissions-client.mjs` passed — broad-allow parent + child `deny *` + exact `allowed.txt` read/edit allowed; `other.txt` rejected with `permission.rejected`; outside file unchanged.
- **T-04 (routing)**: `gate0-routing-client.mjs` passed — distinct `(providerID, id, variant)` routes recorded on `session.step.started`; unavailable route failed closed with `session.execution.failed`.
- **T-05 (output / structured result)**: `gate0-output-client.mjs` passed — `stop` + structured result → `ready_for_verification`; `length`, empty output, and missing structured result → `blocked`; partial text not persisted.
- **T-06 (guard canary)**: `gate1-t06-isolated-runner.mjs` passed both `healthy` (11 tools registered) and `fail-closed` (zero tools registered on malformed profile permissions).

## 4. Unavailable / unstable / unverified surfaces

- **Production-model harness invocation**: verified 26 Dec via live `gproxy` stress test in disposable `/tmp/opencode/live-stress-*` (`orchestrator` → `coder` claim/edit/`--locked` test/submit → `ready_for_verification`, both `succeeded`). DRU still has an external double-active slice blocker (`slice-63` + `slice-64`).
- **`/session?directory=` and `/tool` HTTP paths**: return web UI HTML fallback; programmatic access must use `@opencode/client` RPC/SDK methods.
- **Event filter quirk**: `ctx.event.subscribe()` with an explicit `types` filter silently omits some V2 events; `harness-telemetry` and `worker-registry` subscribe unfiltered and filter locally (except `rust-gate` which subscribes only to `session.idle`).
- **Tool execution context**: `ctx.tool.transform` `execute` context omits `directory`/`worktree`; `harness-tools` binds them from `ctx.location.directory`.
- **CI/runtime drift closed**: `.github/workflows/ci.yml` and `docs/public/BENCHMARKS_AND_COMPATIBILITY.md` updated from Bun `1.4.5` to `1.5.0`.
- **Rollback**: restore `lib/open-code-runtime.ts`, `plugins/harness-tools.ts`, `package.json`, `bun.lock` from `docs/orchestration/recovery/gate0-conformance-20261226/` or `pre-native-v2-20261216/`, run `bun install`, rebuild plugins, and restart `opencode-dev-server.service`.
