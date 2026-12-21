# M0 Environment Assessment

Audit date: 2026-12-11. This document records machine evidence gathered before implementation and the limits of that evidence.

## Verified environment

- The active harness configuration root is `~/.config/opencode-dev`; its dev service uses that OpenCode config and `XDG_STATE_HOME=~/.local/state/opencode-dev`.
- OpenCode reports v2.5.0. Bun reports v1.4.5, and its built-in `bun:sqlite` works.
- The dev OpenCode service listens on `100.88.198.7:49374`; base OpenCode listens separately on `100.88.198.7:49375`. This project uses its own loopback dashboard port 49376.
- The directory was not a Git checkout and contains live configuration, credentials, agent prompts, backups and dependencies. Git was initialized with a strict implementation-only allowlist. Those files remain ignored.
- The worker registry is under the DRU worktree and remains outside this repository and data flow.

## Existing telemetry

- `plugins/harness-telemetry.ts` and `lib/telemetry-core.ts` previously stored tool name/status, duration, byte counts, a session hash and a bounded session summary in JSONL. They did not count inference tokens.
- The existing JSONL is retained as a metadata-only source and fallback. Byte counts are never converted into token counts.
- Existing test infrastructure is Bun. New subsystem tests use synthetic events and temporary SQLite databases.

## Runtime/API evidence

- The installed OpenCode v2 SDK event declarations expose assistant-message identity, session/parent IDs, agent, provider/model, timestamps, cost and input/output/reasoning/cache read/write counters. The implementation normalizes the actual `properties` event shape and treats missing or placeholder-zero token counts as unknown.
- OpenCode's documented v2 plugin shape uses `Plugin.define({ id, setup(ctx) })` and `ctx.event.subscribe()`. The local `@opencode-ai/plugin` declarations are version 1.4.7 and are not authoritative v2 types. The v2 migration and server plugin references were consulted: [migration guide](https://opencode.ai/docs/build/plugins/migrate-v1), [server plugin API](https://opencode.ai/docs/build/plugins/server/), and [agent configuration](https://opencode.ai/docs/agents/).
- OpenCode's v2 plugin guide says the global config directory's direct `plugins/` files are discovered automatically. `harness-telemetry.ts` is in the configured `~/.config/opencode-dev/plugins/` directory, so no competing or duplicate plugin entry was added to `opencode.json` ([plugin loading rules](https://opencode.ai/docs/plugins)).
- Discovery uses resolved runtime agent/provider APIs where supplied by the plugin context, plus bounded frontmatter scanning for agent source identity. Provider/model runtime observations are retained even when there is no configured catalogue entry.
- The live dev server requires authentication. No credentials were read and no authenticated API calls were made. Type declarations and public API contracts establish the supported collection path, not proof that a live request has reached SQLite.
- The existing dev OpenCode process predates the updated plugin and was not restarted. The new collector/dashboard can be checked independently; runtime inference persistence remains pending a natural plugin reload and request.

## Post-implementation runtime check

- The collector and dashboard user services are active. The dashboard is listening at `127.0.0.1:49376`; the collector imported 1,090 allowlisted records from the existing tool telemetry JSONL without rejected lines.
- SQLite passes integrity and foreign-key checks with migrations 1–9. It contains 1,024 tool execution rows and currently 0 inference requests. This confirms persistence and legacy metadata import, not live provider-level token capture.
- Directory/database/spool modes are 0700/0600/0700. The separate OpenCode Dev and base service ports/processes were left unchanged.

## Scope and safety

- No behavioural changes were made during the initial audit.
- Base OpenCode was neither modified nor restarted. DRU execution and worker-registry behavior were not changed.
- Existing files modified by implementation were backed up under the ignored `backups/usage-intelligence-prechange-20261211/` directory. A continuation backup is also retained.
- No commits were created.

## Assessment

Provider-level usage collection is feasible through the installed v2 runtime event shape, but must only be considered operationally verified once a naturally occurring assistant event is ingested. Fields not exposed by that event (including verified billing currency, authoritative provider invoice amount, quotas, and direct task/slice attribution) stay unknown. Pricing and quota records are user-entered and source/effective-date tracked; the system does not infer them.
