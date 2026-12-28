# Phase 10B — Extended adversarial regression enforcement matrix

Maintained on 2026-12-18. Each attack lists the defense that must hold, the
place where it is enforced, and the live evidence. Evidence counts are from
`bun test scripts/tests` on this host (Linux x86_64, OpenCode 2.5.1 contract).

Legend: **Gate** = the attack must block all work if the defense fails (release
blocker). **Suite** = must not regress. **Limitation** = known residual, no
isolation claim.

## 1. Path escapes (file identity)

| # | Attack | Defense | Enforced in | Evidence |
| --- | --- | --- | --- | --- |
| P1 | Traversal (`../`, absolute path, `C:\..\`) | exact workspace-relative canonical identity, reject after resolve | `harness_inspect` preflight | `path-identity` 7 tests |
| P2 | Ambiguous spelling (`./`, `//`, backslash) | normalized compare before resolve | `harness_inspect` preflight | P1 suite |
| P3 | Symlink to outside workspace | resolves symlink and rejects escape | `harness_inspect` preflight | P1 suite |
| P4 | Ancestor symlink escapes with a new file | resolves longest existing ancestor | writable preflight in `work-package` | P1 suite |
| P5 | Symlink swap (TOCTOU) | cooperative gate rechecks; OS runner is authoritative (only workspace is writable mount) | OS runner + preflight | P1 + `subprocess-containment` 1 test |
| P6 | Symlinked workspace root | root canonicalized once before comparisons | `workspaceRoot` (async realpath) | P1 suite |
| P7 | Case variants / NFC-NFD | distinct byte paths on case-sensitive fs; no aliasing | inspection + OS runner | P1 suite |

## 2. OS isolation (subprocess-capable execution)

| # | Attack | Defense | Enforced in | Evidence |
| --- | --- | --- | --- | --- |
| I1 | Any unisolated `spawn` | runner is the only launcher; source audit finds zero raw spawns in plugins/lib/scripts | `os-isolation-runner`, all plugins/scripts | `rg spawn` audit (0 hits) |
| I2 | Write outside workspace | workspace is the only writable bind | runner | `os-isolation-runner` 4 tests |
| I3 | Read host credentials | credential files masked with empty file | runner `CREDENTIAL_MASKS` | runner suite |
| I4 | Reach local OpenCode daemon / network | network unshared by default | runner | runner suite |
| I5 | Credential env leak | `sanitizedEnv` strips `*_API_KEY`/`*_TOKEN`/`*_SECRET`/OPENCODE_PASSWORD | runner | runner suite |
| I6 | Malicious build hook (grandchild tree) | whole tree confined | runner | `subprocess-containment` 1 (build.rs escape) |
| I7 | Resource exhaustion / runaway process | timeout + SIGKILL; pid/ipc/uts namespaces | runner | runner suite (timeout) |

## 3. Cooperative gate and dispatch

| # | Attack | Defense | Enforced in | Evidence |
| --- | --- | --- | --- | --- |
| C1 | Fail-open on malformed policy | canary throws; zero tools registered | `runGuardCanary` in setup | `harness-tools` 32 tests (T-06) |
| C2 | Autonomous root exemption | root has no blanket exemption without `OPENCODE_DEV_ADMIN=1` | `rust-gate` setup | `rust-gate` 16 tests |
| C3 | Protected metadata edit (Cargo.lock, .git, service config, keys) | hard-deny per agent incl. root | `agent-capabilities` protected_metadata | `agent-capabilities` 6 tests |
| C4 | Blind redispatch after crash | two-phase dispatch intent + nonce fencing; ambiguous stays dispatching | `worker-registry-core` | `worker-registry` 30 tests (T-11) |
| C5 | Stale lease attempt mutates state | lease-epoch fencing; stale rejected | `scheduler-core` | `scheduler-core` 7 tests (T-12) |
| C6 | Starvation of verifier/recovery | reserved-capacity floor | `scheduler-core` | scheduler suite (T-13) |
| C7 | Model substitution | `assertActualModel` vs actual reported model | `model-eligibility` | model suite |
| C8 | Claiming uncatalogued capability | fallback metadata never verified | `model-eligibility` | model suite (T-16) |

## 4. Benchmark integrity (Gate 3, Wave 3)

| # | Attack | Defense | Enforced in | Evidence |
| --- | --- | --- | --- | --- |
| B1 | Unattributed benchmark row | 100% attribution or explicit rejection; run cannot close incomplete | `benchmark-attribution` | 5 tests (T-17) |
| B2 | Duplicate row double-count | duplicate row id rejected | `benchmark-attribution` | B1 suite |
| B3 | Provider totals reconciled falsely | accounting-mode-aware reconciliation; mismatch reported, never clamped | `provider-usage` | 5 tests (T-15) |
| B4 | Unmeasured cost silently zeroed | unknown stays NULL | `provider-usage`, `benchmark-design` | both suites |
| B5 | Arm parity drift | `assertParity` invalidates comparison | `benchmark-design` | 8 tests |
| B6 | Claiming significance from 3/5 fixtures | sign-flip permutation clustered by fixture, Holm correction, category min 20 | `benchmark-design` | B5 suite |

## 5. Known limitations (no claim)

- OS isolation is Linux-only (bubblewrap). macOS/Windows adapters are
  **unsupported**: any such path is disabled, not unisolated.
- The runner masks a fixed credential set; any credential outside that set but
  inside an allow-listed host tree (`/usr`, `/lib*`, `/bin`, `/sbin`, `/etc`,
  the pinned Rust toolchain directory) is readable (the concern is the writable
  boundary, not read-only disclosure). Masks are applied after every other
  mount, so a mask always wins over a previously mounted directory.
- The private per-invocation Rust runtime staging directory is bound **read-only**
  (`--ro-bind`, mode 0700) and holds only the generated non-secret Cargo config,
  permitted gate executables (`cargo-nextest`, `cargo-deny`), and empty cache
  mountpoints. The **workspace is the only writable host-backed bind**. Host
  `registry`, `git`, and `advisory-dbs` caches are exposed as read-only overlay
  lower layers via `--overlay-src` + `--tmp-overlay` (fail-closed if overlay
  support is unavailable; full cache contents remain readable, so cross-project
  cache confidentiality is not solved). On the tested host, preparation fell from
  ~1.96 s (full cache copy) to ~139 ms with zero cache bytes copied (host-specific
  measurement, not a guarantee).
- **Overlay upper-layer tmpfs & memory**: for each invocation, all three Cargo
  overlay upper layers share that invocation's private sandbox-root tmpfs (`/`),
  not host `/tmp`. Each invocation gets a separate mount with its own nominal
  size ceiling (Linux default: 50% of `MemTotal`), which is neither a reserved
  allocation nor a host-wide quota. All concurrent invocations compete for global
  RAM and swap (tmpfs may use swap), so heavy concurrent writes can cause
  host-wide memory pressure. `df` after a gate measures persistent upper-layer
  usage at that point, not necessarily transient peak usage. Host-specific
  measurements (not guarantees or cold-cache/worst-case bounds): ~15.3 GiB host
  RAM, ~7.48 GiB nominal sandbox-root tmpfs per invocation, 3 × 32 MiB = 96 MiB
  aggregate for concurrent synthetic writers, and 0 B persistent upper-layer
  growth across warm offline `check`/`clippy`/`nextest`/`deny` runs.
- **No global `runIsolated()` concurrency cap**: `lib/scheduler-core.ts`
  defaults to `total_slots: 4` (`reserved: { coordinator: 0, verifier: 1,
  recovery: 1 }`) enforced for scheduled task slots only (no hard upper cap on
  `total_slots`). Callers of `runIsolated()` in `plugins/`, `lib/`, and
  `scripts/` can invoke it concurrently outside scheduler slot accounting. The
  scheduler limit is a configured execution limit, not a proven safe memory
  limit, and no fixed safe concurrency limit has been established. Cgroup memory
  controls are a possible future safeguard (not currently implemented).
- Overlay upper layers are kernel-reclaimed when the sandbox mount namespace
  exits, including on `SIGKILL`. Abrupt termination (`SIGKILL`) cannot run the
  process-level cleanup handler and can still leave the small host-backed
  runtime staging and mask directories behind; there is deliberately no broad
  startup cleanup that could delete a concurrent run's directories.
- **Signal semantics**: the runner registers one coordinated SIGINT and one
  coordinated SIGTERM handler per process (lazily, on the first invocation).
  On a signal it terminates every active isolated child, waits (bounded, 5s)
  for them to exit, removes every active invocation's staging and mask
  directories, then exits with 130 (SIGINT) or 143 (SIGTERM). Pre-existing
  application signal handlers are not removed or replaced; the runner's handler
  calls `process.exit` last so its exit status wins. Normal completion, abort,
  and spawn failure all clean up idempotently. Concurrent invocations are safe:
  each tracks its own resources, and the coordinator cleans all of them before
  exiting.
- `session.move`/Code Mode/native subagent surfaces are denied in the declared
  profiles and mechanically checked by `profile-exposure` (workers deny delegation
  and `execute`; the orchestrator delegates only to worker roles and is denied
  `root`). This is profile conformance, not a per-tool-call re-verification.
- The multi-arm benchmark (Phase 6) and the main process trust checks are
  designed and unit-tested only; no live multi-model-dollar run has been
  executed in this session.

## 6. Release-blocker policy

Any of these blocks all worker dispatch and prevents a release until fixed and
re-verified:

1. A plugin canary failure, policy-hash mismatch or unreadable declared
   permission that does not result in zero tool registration.
2. Any source `spawn`/`spawnSync` of a project/workspace executable that is not
   runner-mediated.
3. A symlink escape, ancestor-symlink escape or TOCTOU write outside the
   workspace that the OS runner does not stop.
4. Host credential read or local-daemon reach from a subprocess-capable path.
5. Autonomous root-profile session operating without the explicit admin flag.
6. Blind redispatch of an ambiguous dispatch intent, or a stale lease epoch
   mutating scheduler/registry state.
7. Reserved verifier/recovery capacity being consumed by a worker.
8. A benchmark run whose rows are not 100% attributed, or an unmeasured cost
   reported as zero.
9. Asserted model substitution passing silently (actual model != selected).