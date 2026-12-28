# Changelog

All notable changes to the OpenCode Dynamic Orchestration Harness are documented here.

## [Unreleased]

### Added
- **Wave 2 completion (Phase 4A/5 runtime wiring):** route eligibility (`providers.json` → `selectModel`) and RPM/TPM admission (`scheduler.json` rolling 60s route samples, `canAdmitRouteCapacity`) wired into `harness_dispatch_assignment`; `plugins/worker-registry.ts` records actual per-step token usage; `buildOperationalSnapshot` exposes `rpm_tpm_pressure` and observed request counts.
- **Coordinator rotation bounds (Phase 3.8/4.3):** `dispatch_parent_session_id` lineage in the worker registry; `harness_dispatch_assignment` refuses dispatch with `COORDINATOR_ROTATION_REQUIRED` when a coordinator session exceeds 24 children or depth 3.
- **Phase 7 model-allocation evidence wiring:** `scripts/model-allocation-run.ts` now seeds `category_success_rate`, `cost_usd_per_success`, latency and sample count from the live Phase 6 arm run (`node_modules/.cache/benchmark-arms/phase6-live.json`) when present, so Stage B ranks on measured evidence instead of refusing.

### Fixed
- Runtime guard now accepts any OpenCode `2.x` version `>= 2.5.1` when all required APIs are present (verified on `2.6.7`), instead of pinning exact `2.5.1`; `@opencode/plugin`, conformance runtime and conformance clients updated to the `2.6.7` line. `rust-gate` active-slice denial now reports the actual active-slice count or an unreadable state directory.
- `mergeWorkerRegistries` preserves claimed `owned_files` against a racing `session.step.started` (empty `owned_files`) so `rust-gate` never false-denies a valid claim; terminal scheduler slot sync moved after `applyWorkerEvent`.
- `harness_dispatch_assignment` route eligibility is workspace-scoped only (no configRoot fallback), matching the authoritative-source rule.
- `scripts/benchmark-arms.ts` duplicate `FIXTURES` declaration removed.

## [0.1.0-alpha] — 2026-12-21

### Added
- **Wave 0 (Runtime Lock & Conformance):** Pinned OpenCode `v2.5.1` (`@opencode/plugin` 2.5.1) with `checkOpenCodeRuntimeContract` and isolated `T-01`–`T-05` conformance suite.
- **Wave 1 (Roles & OS Isolation):** Composable capabilities (`lib/agent-capabilities.ts`), canonical path identity, fail-closed plugin canary (`T-06`), autonomous root restriction, and Linux `bwrap` subprocess containment (`lib/os-isolation-runner.ts`, `T-07`–`T-10`).
- **Wave 2 (Durable Scheduler & Measurement):** Deterministic DAG scheduler (`lib/scheduler-core.ts`, `lib/scheduler-store.ts`), two-phase dispatch nonce (`T-11`), lease-epoch fencing (`T-12`), reserved capacity non-starvation (`T-13`), cold-start model eligibility (`lib/model-eligibility.ts`, `T-16`), and usage/pricing/retry accounting (`lib/provider-usage.ts`, `T-15`).
- **Wave 3 (Benchmark Parity & Adversarial Assurance):** Authoritative `providers.json` registry (`lib/provider-registry.ts`), 100% benchmark attribution (`lib/benchmark-attribution.ts`, `T-17`), Phase 6 paired analysis (`lib/benchmark-design.ts`), tamper-evident export (`lib/benchmark-export.ts`), and Phase 10B enforcement matrix.
- **Wave 4 (Empirical Policy, TOFU & Audit):** Verification quality gates (`lib/verification-quality.ts`), empirical model allocation (`lib/model-allocation.ts`), TOFU verification approval store (`lib/tofu-trust.ts`), secret/artifact/credential audit (`scripts/repo-audit.ts`), public documentation (`docs/public/`), and CI workflow.
- **Wave 5 (Multi-Worktree & Operational Visibility):** Repository-scoped Git mutex, native `git worktree` manager, isolated `CARGO_TARGET_DIR`, dirty-state preservation, Phase 9B crash recovery (`lib/worktree-manager.ts`, `T-14`), and read-only CLI/JSON inspection + guarded controls (`lib/operational-visibility.ts`, `scripts/ops-inspect.ts`).
