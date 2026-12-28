# Benchmarks & Compatibility

## Supported Matrix

| Component | Pinned Version / Requirement | Status |
| --- | --- | --- |
| OpenCode CLI / SDK | `2.6.7` (`2.x >= 2.5.1`, required APIs checked) | Verified |
| Bun | `1.5.0` | Verified |
| Linux OS Isolation | `bwrap` `0.13.x` + user namespaces | Verified |
| macOS / Windows Isolation | — | Unsupported (fails closed) |
| Multi-worktree execution (P2) | Native `git worktree` + repo mutex | Verified via `T-14` fixture (`scripts/tests/worktree-manager.test.ts`) |

## Benchmark Pipeline & Honest Results

- **100% attribution (`T-17`)**, provider usage golden fixtures (`T-15`), Phase 6 pre-registered paired design (`lib/benchmark-design.ts`), and hash-verified private-content-free export (`lib/benchmark-export.ts`) are implemented and verified.
- Live probes and arm runs against the shared `gproxy` routes (`easy`, `stress`, `composite`) demonstrated efficiency differences (`DA` ~12x cost of `SA-Direct`) while hitting a capability ceiling effect on success rates; superiority claims require a harder calibrated fixture corpus.
