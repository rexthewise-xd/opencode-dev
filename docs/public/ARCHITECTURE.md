# Architecture & Trust Boundaries

## Core Control Plane vs. Spokes

- **Control-Plane Hub**: durable state serialized under a single cross-process advisory lock (`worker-registry.json`, `scheduler.json`).
- **Telemetry (`observability/`)**: observation centre only (Plan Section 3.8). Records usage, cost, latency, retries, and outcomes; never registers, edits, or routes agents/models/providers.
- **Authoritative Configuration**: `opencode.json`, `agents/*.md`, `providers.json`, and `.opencode/verification.json`.

## Two-Tier Execution Boundary

1. **No-subprocess tier**: built-in file tools and pure domain checks guarded by `harness-tools` + `rust-gate` (fail-closed guard canary, SHA-256 policy hash, canonical path identity).
2. **Subprocess/build tier**: every project-executable or git/cargo/ast-grep subprocess executes inside `lib/os-isolation-runner.ts` (`bwrap` on Linux) with read-only host `/`, single writable workspace bind, masked credential files, scrubbed credential env vars, and unshared network/PID/IPC/UTS/user namespaces.

## Scheduling & Dispatch Durability

- **Two-phase dispatch (`T-11`)**: `beginWorkPackageDispatch` persists `dispatching` + `dispatch_nonce` before `session.create`; `commitWorkPackageDispatch` binds by exact nonce; ambiguous outcomes stay blocked for operator reconciliation.
- **Fencing (`T-12`)**: monotonic `lease_epoch` rejects stale attempts (`STALE_LEASE_EPOCH`).
- **Non-starvation (`T-13`)**: reserved verifier/recovery/coordinator slots cannot be consumed by workers.

## Multi-Worktree Execution (`lib/worktree-manager.ts`)

- **Repository mutex**: every shared `.git` mutation (`worktree add/lock/remove/prune`, `branch`, `merge`, `commit`) is serialized through one repository-scoped advisory lock at `.opencode/state/git-repo.lock` (`withRepoGitMutex`) with bounded retry/backoff on Git lock contention.
- **Native worktrees only**: one worktree per assignment at `.opencode/worktrees/<assignment_id>` on branch `wt/<assignment_id>`, created and removed via native `git worktree add` / `git worktree remove` / `git worktree prune` (never `rm -rf`).
- **Isolated build layout**: each worktree gets its own `CARGO_TARGET_DIR` at `.opencode/targets/<assignment_id>` so parallel builds never contend on a shared target directory.
- **Session lineage**: every worker is a top-level session at its worktree directory; logical parent/child assignment lineage is recorded in `WorktreeRegistry` (`.opencode/state/worktrees.json`), independent of OpenCode `parentID`.
- **Dirty-state preservation**: dirty or untracked worktrees are never auto-deleted. `safeRemoveWorktree` removes only when the session is terminal, the integration outcome is terminal, and `git status --porcelain` is clean; otherwise the record moves to `preserved_dirty`.
- **Crash recovery (Phase 9B)**: `recoverInterruptedWorktrees` handles interrupted `creating` / `integrating` / `removing` states, pruning only clean orphaned metadata and preserving dirty worktrees.

## Operational Visibility (`lib/operational-visibility.ts`, `scripts/ops-inspect.ts`)

- **Read-only snapshot**: `buildOperationalSnapshot` and `bun scripts/ops-inspect.ts` emit one JSON document covering the task assignment tree, dependency graph and scheduler slots, role contracts (`AGENT_CAPABILITIES`), configured providers, active sessions, resource claims, worktree boundaries, pending verification, and failures/abandoned assignments.
- **Guarded controls**: `executeGuardedControl` enforces lifecycle rules (e.g. verification only for `ready_for_verification`) and never terminates a live worker session; scheduler/registry state transitions do not kill running sessions.
