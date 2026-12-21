# Changelog

All notable changes to the OpenCode Dynamic Orchestration Harness are documented here.

## [0.1.0-alpha] — 2026-12-21

### Added
- **Wave 0 (Runtime Lock & Conformance):** Pinned OpenCode `v2.5.1` (`@opencode/plugin` 2.5.1) with `checkOpenCodeRuntimeContract` and isolated `T-01`–`T-05` conformance suite.
- **Wave 1 (Roles & OS Isolation):** Composable capabilities (`lib/agent-capabilities.ts`), canonical path identity, fail-closed plugin canary (`T-06`), autonomous root restriction, and Linux `bwrap` subprocess containment (`lib/os-isolation-runner.ts`, `T-07`–`T-10`).
- **Wave 2 (Durable Scheduler & Measurement):** Deterministic DAG scheduler (`lib/scheduler-core.ts`, `lib/scheduler-store.ts`), two-phase dispatch nonce (`T-11`), lease-epoch fencing (`T-12`), reserved capacity non-starvation (`T-13`), cold-start model eligibility (`lib/model-eligibility.ts`, `T-16`), and usage/pricing/retry accounting (`lib/provider-usage.ts`, `T-15`).
- **Wave 3 (Benchmark Parity & Adversarial Assurance):** Authoritative `providers.json` registry (`lib/provider-registry.ts`), 100% benchmark attribution (`lib/benchmark-attribution.ts`, `T-17`), Phase 6 paired analysis (`lib/benchmark-design.ts`), tamper-evident export (`lib/benchmark-export.ts`), and Phase 10B enforcement matrix.
- **Wave 4 (Empirical Policy, TOFU & Audit):** Verification quality gates (`lib/verification-quality.ts`), empirical model allocation (`lib/model-allocation.ts`), TOFU verification approval store (`lib/tofu-trust.ts`), secret/artifact/credential audit (`scripts/repo-audit.ts`), public documentation (`docs/public/`), and CI workflow.
- **Wave 5 (Multi-Worktree & Operational Visibility):** Repository-scoped Git mutex, native `git worktree` manager, isolated `CARGO_TARGET_DIR`, dirty-state preservation, Phase 9B crash recovery (`lib/worktree-manager.ts`, `T-14`), and read-only CLI/JSON inspection + guarded controls (`lib/operational-visibility.ts`, `scripts/ops-inspect.ts`).
