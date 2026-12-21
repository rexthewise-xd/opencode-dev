# Verification, Recovery & Telemetry

## Verification Quality (`lib/verification-quality.ts`)

- **Identity separation**: implementer and verifier sessions/roles must remain distinct (`VERIFIER_IDENTITY_COLLISION`).
- **Bounded remediation & invalidation**: failures count against `max_remediation_cycles`; upstream changes transitively invalidate downstream evidence (`invalidateDownstreamEvidence`).
- **Context efficiency**: active context pressure is measured from latest-turn input tokens, not cumulative session totals.

## Measurement & Usage Reconciliation

- Disjoint buckets (`uncached_input`, `cache_read`, `cache_write`, `visible_output`, `reasoning`) reconcile against provider-native totals honoring cache/reasoning accounting modes (`lib/provider-usage.ts`).
- Prompt-length tiers, cache-TTL provenance (`CACHE_WRITE_*` flags), and per-attempt retry billing preserve `null` for unknown values (`observability/economics/measurement.ts`).

## Multi-Worktree Conformance (Gate 4 / `T-14`)

- **Evidence**: `scripts/tests/worktree-manager.test.ts` (3 tests, all passing):
  - `T-14`: eight concurrent workers create worktrees through one repository mutex with zero Git lock failures and 8 distinct `worktree_path` / `cargo_target_dir` pairs.
  - Dirty/untracked worktrees are preserved (`preserved_dirty`); only a clean worktree with terminal session and terminal integration is removed via native `git worktree remove`.
  - Phase 9B crash recovery resolves interrupted `creating` / `integrating` / `removing` records without losing dirty state.
- **Operational inspection**: `scripts/tests/operational-visibility.test.ts` (2 tests) covers the read-only JSON snapshot and guarded controls; run `bun scripts/ops-inspect.ts` to inspect a workspace.
- **Commands**: `bun test scripts/tests/worktree-manager.test.ts scripts/tests/operational-visibility.test.ts`; full suite `bun test scripts/tests`; repository audit `bun scripts/repo-audit.ts --respect-gitignore`.
