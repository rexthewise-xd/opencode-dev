# Configuration, Providers & TOFU Trust

## Provider & Model Metadata (`providers.json`)

- `providers.json` (beside `opencode.json`) is the single user-editable source for provider URLs, model variants, limits, capabilities, retries, cache-TTL, governance, and USD pricing (including contiguous prompt-length tiers).
- Discovery/auto-pull (`proposeMetadata`) is proposal-only and never overwrites user-declared values.
- Unmeasured limits or costs remain `unknown` / `null` (never fabricated).

## Project Verification & TOFU Trust (`lib/tofu-trust.ts`, `lib/project-verification-policy.ts`)

- Repository-provided build/test/format commands in `.opencode/verification.json` are untrusted executable input.
- Execution requires a matching content fingerprint in user-local state outside the repository (`tofu-approvals.json`, mode `0600`) covering normalized command, args, env, executable SHA-256, and declared dependency file contents.
- Any change to a fingerprinted input invalidates approval; undeclared dynamic dependencies are blocked. Generic arbitrary-command passthrough is forbidden.

## Workforce Roles (`agents/*.md`, `lib/agent-capabilities.ts`)

- `root`: administrative harness maintainer and escalation authority; delegates slice delivery to `orchestrator`.
- `orchestrator`: coordinator for slice lifecycle, work-package preflight, dispatch, and handoffs; never implements workspace code.
- `explorer`: read-only codebase/dependency investigation returning grounded file:line evidence.
- `producer`: read-only slice/plan documentation author in `docs/slices/*.md` and `.opencode/plans/*.md`; no source access.
- `coder`: production implementation on claimed `assigned_files`; never edits tests or manifests.
- `builder`: test and scaffolding implementation on claimed `builder_files`/`test_files`/`scaffolding_files`.
- `verifier`: independent read-only build/test/lint gate execution; records PASS/FAIL via `harness_record_verification`.
- `reviewer`: independent read-only diff and design review; does not substitute for verifier gate execution.
- Least privilege: constrained worker profiles deny `subagent`, `execute`, and `session.move`; `orchestrator` delegates only to the six worker roles, never `root`.
- Native vs dispatched: `compileRoleSessionPermissions` enforces narrower session-level permissions on dispatched writers (`coder`: `read`, `lsp`, `ast_grep_search`, skills `rust-impl`/`cross-target`, exact-path `edit`/`write`; `builder`: `read`, `glob`, `lsp`, `ast_grep_search`, skills `rust-tdd`/`bevy-tdd`/`dioxus-tdd`, exact-path `edit`/`write`). Both deny `shell`, `grep`, `ast_grep_replace`, `execute`, `subagent`, and `session.move` (`grep` is disabled across restricted roles due to OpenCode 2.6.7 symlink traversal outside workspace).
