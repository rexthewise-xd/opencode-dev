/**
 * Multi-worktree execution, repository mutex, isolated build layout, and
 * crash/cleanup recovery (Wave 5 / Phase 8 & Phase 9B / Gate 4 T-14).
 *
 * Invariants:
 * - Each worktree worker runs as a top-level session at its worktree directory;
 *   logical parent/child assignment lineage is tracked in `WorktreeRegistry`,
 *   independent of OpenCode `parentID`.
 * - Every shared `.git` mutation (`worktree add/lock/remove/prune`, `branch`,
 *   `merge`, `commit`) is serialized through one repository-scoped mutex with
 *   bounded retry/backoff.
 * - All Git subprocesses execute through `lib/os-isolation-runner.ts` (`runIsolated`),
 *   except note that `git worktree add/remove` mutates both the main repo's
 *   `.git/worktrees` metadata and the target worktree path, so the OS runner is
 *   given `cwd: repoRoot` (or `readOnlyPaths` / `cwd` covering the repo root
 *   where worktrees live under `.opencode/worktrees/`).
 * - Dirty or untracked worktrees are NEVER auto-deleted. Removal requires
 *   terminal session, terminal integration outcome, and clean `git status`.
 * - Native `git worktree remove` / `prune` only; never `rm -rf` on worktrees.
 * - Every worktree gets its own isolated `CARGO_TARGET_DIR` under
 *   `.opencode/targets/<assignment_id>` so parallel builds never contend.
 */
import { randomUUID } from "node:crypto"
import { existsSync } from "node:fs"
import { mkdir, open, readFile, realpath, rename, stat, unlink } from "node:fs/promises"
import { join, resolve } from "node:path"
import { runIsolated } from "./os-isolation-runner"
import { withWorkerRegistryLock } from "./worker-registry-store"

export type WorktreePhase =
  | "creating"
  | "active"
  | "integrating"
  | "integrated"
  | "removing"
  | "removed"
  | "preserved_dirty"

export interface WorktreeRecord {
  assignment_id: string
  logical_parent_session_id: string
  top_level_session_id: string | null
  branch: string
  worktree_path: string
  cargo_target_dir: string
  phase: WorktreePhase
  terminal_session: boolean
  integration_completed: boolean
  created_at: string
  updated_at: string
  last_error: string | null
}

export interface WorktreeRegistry {
  version: 1
  repo_root: string
  worktrees: WorktreeRecord[]
}

export function worktreeStatePath(repoRoot: string): string {
  return join(resolve(repoRoot), ".opencode", "state", "worktrees.json")
}

export function repoGitMutexPath(repoRoot: string): string {
  return join(resolve(repoRoot), ".opencode", "state", "git-repo.lock")
}

export function worktreeDirectoryFor(repoRoot: string, assignmentId: string): string {
  if (!/^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(assignmentId)) {
    throw new Error("invalid assignment_id for worktree: " + assignmentId)
  }
  return join(resolve(repoRoot), ".opencode", "worktrees", assignmentId)
}

export function isolatedCargoTargetDir(repoRoot: string, assignmentId: string): string {
  if (!/^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(assignmentId)) {
    throw new Error("invalid assignment_id for target dir: " + assignmentId)
  }
  return join(resolve(repoRoot), ".opencode", "targets", assignmentId)
}

export async function readWorktreeRegistry(repoRoot: string): Promise<WorktreeRegistry> {
  const file = worktreeStatePath(repoRoot)
  try {
    const info = await stat(file)
    if (info.size > 2 * 1024 * 1024) throw new Error("worktrees.json exceeds 2 MiB")
    const parsed = JSON.parse(await readFile(file, "utf8"))
    if (!parsed || parsed.version !== 1 || !Array.isArray(parsed.worktrees)) {
      throw new Error("worktrees.json has unsupported schema")
    }
    return parsed as WorktreeRegistry
  } catch (error: any) {
    if (error?.code === "ENOENT") {
      return { version: 1, repo_root: await realpath(resolve(repoRoot)), worktrees: [] }
    }
    if (error instanceof SyntaxError) throw new Error("worktrees.json is malformed JSON")
    throw error
  }
}

export async function writeWorktreeRegistry(repoRoot: string, registry: WorktreeRegistry): Promise<void> {
  const file = worktreeStatePath(repoRoot)
  await mkdir(join(resolve(repoRoot), ".opencode", "state"), { recursive: true })
  const temporary = file + "." + process.pid + "." + randomUUID() + ".tmp"
  const handle = await open(temporary, "w", 0o600)
  try {
    await handle.writeFile(JSON.stringify(registry, null, 2) + "\n", "utf8")
    await handle.sync()
  } finally {
    await handle.close()
  }
  await rename(temporary, file).catch(async (error) => {
    await unlink(temporary).catch(() => {})
    throw error
  })
}

export async function runGitInRepo(
  repoRoot: string,
  args: string[],
  cwd: string = repoRoot,
  retries = 3,
): Promise<{ code: number; stdout: string; stderr: string }> {
  // Note: because `.opencode/worktrees/` lives inside `repoRoot`, binding
  // `repoRoot` writable in `runIsolated` covers both `.git` and the worktree.
  let last = { code: -1, stdout: "", stderr: "not executed" }
  for (let attempt = 0; attempt <= retries; attempt++) {
    const res = await runIsolated({
      command: "git",
      args,
      cwd,
      timeoutMs: 30_000,
      env: { ...process.env, GIT_OPTIONAL_LOCKS: "0", GIT_PAGER: "cat", PAGER: "cat" },
    })
    last = { code: res.code, stdout: res.stdout, stderr: res.stderr }
    if (res.code === 0) return last
    const isGitLock = /index\.lock|Unable to create.*\.lock|Another git process/i.test(res.stderr)
    if (!isGitLock || attempt === retries) return last
    await new Promise((r) => setTimeout(r, 40 * (attempt + 1)))
  }
  return last
}

/**
 * Serializes all shared-`.git` operations through one repository-scoped mutex.
 */
export async function withRepoGitMutex<T>(repoRoot: string, action: () => Promise<T>): Promise<T> {
  await mkdir(join(resolve(repoRoot), ".opencode", "state"), { recursive: true })
  return withWorkerRegistryLock(repoGitMutexPath(repoRoot), action)
}

/**
 * Creates a native git worktree for an assignment under the repository mutex,
 * with an isolated `CARGO_TARGET_DIR` and logical parent lineage.
 */
export async function createAssignmentWorktree(input: {
  repoRoot: string
  assignmentId: string
  logicalParentSessionId: string
  baseRef?: string
  now?: string
}): Promise<WorktreeRecord> {
  const repoReal = await realpath(resolve(input.repoRoot))
  const worktreePath = worktreeDirectoryFor(repoReal, input.assignmentId)
  const targetDir = isolatedCargoTargetDir(repoReal, input.assignmentId)
  const branch = "wt/" + input.assignmentId
  const now = input.now ?? new Date().toISOString()

  return withRepoGitMutex(repoReal, async () => {
    const registry = await readWorktreeRegistry(repoReal)
    const existing = registry.worktrees.find((w) => w.assignment_id === input.assignmentId)
    if (existing && existing.phase === "active" && existsSync(existing.worktree_path)) {
      return existing
    }

    const headCheck = await runGitInRepo(repoReal, ["rev-parse", "--verify", input.baseRef ?? "HEAD"])
    if (headCheck.code !== 0) {
      throw new Error("cannot create worktree: repository has no valid ref '" + (input.baseRef ?? "HEAD") + "'")
    }

    await mkdir(targetDir, { recursive: true })

    // Persist intent before mutating .git (Phase 9B crash recovery).
    const pending: WorktreeRecord = {
      assignment_id: input.assignmentId,
      logical_parent_session_id: input.logicalParentSessionId,
      top_level_session_id: null,
      branch,
      worktree_path: worktreePath,
      cargo_target_dir: targetDir,
      phase: "creating",
      terminal_session: false,
      integration_completed: false,
      created_at: existing?.created_at ?? now,
      updated_at: now,
      last_error: null,
    }
    const without = registry.worktrees.filter((w) => w.assignment_id !== input.assignmentId)
    await writeWorktreeRegistry(repoReal, { ...registry, worktrees: [...without, pending] })

    try {
      const addRes = await runGitInRepo(repoReal, [
        "worktree", "add", "-b", branch, worktreePath, input.baseRef ?? "HEAD",
      ])
      if (addRes.code !== 0) {
        throw new Error(addRes.stderr.trim() || "git worktree add failed")
      }
    } catch (err: any) {
      // Cleanup partial artifacts on failure
      if (existsSync(worktreePath)) await runGitInRepo(repoReal, ["worktree", "remove", "--force", worktreePath]).catch(() => {})
      pending.last_error = err.message
      pending.updated_at = new Date().toISOString()
      await writeWorktreeRegistry(repoReal, { ...registry, worktrees: [...without, pending] })
      throw new Error("git worktree add failed for " + input.assignmentId + ": " + pending.last_error)
    }

    const active: WorktreeRecord = { ...pending, phase: "active", updated_at: new Date().toISOString() }
    await writeWorktreeRegistry(repoReal, { ...registry, worktrees: [...without, active] })
    return active
  })
}

export async function attachTopLevelWorktreeSession(input: {
  repoRoot: string
  assignmentId: string
  topLevelSessionId: string
}): Promise<WorktreeRecord> {
  const repoReal = await realpath(resolve(input.repoRoot))
  return withRepoGitMutex(repoReal, async () => {
    const registry = await readWorktreeRegistry(repoReal)
    const idx = registry.worktrees.findIndex((w) => w.assignment_id === input.assignmentId)
    if (idx < 0) throw new Error("unknown worktree for assignment " + input.assignmentId)
    const updated: WorktreeRecord = {
      ...registry.worktrees[idx],
      top_level_session_id: input.topLevelSessionId,
      updated_at: new Date().toISOString(),
    }
    const next = [...registry.worktrees]
    next[idx] = updated
    await writeWorktreeRegistry(repoReal, { ...registry, worktrees: next })
    return updated
  })
}

export async function isWorktreeClean(repoRoot: string, worktreePath: string): Promise<{ clean: boolean; statusOutput: string }> {
  if (!existsSync(worktreePath)) return { clean: true, statusOutput: "" }
  const res = await runGitInRepo(repoRoot, ["-C", worktreePath, "status", "--porcelain"])
  if (res.code !== 0) {
    throw new Error("git status failed in worktree " + worktreePath + ": " + res.stderr)
  }
  const output = res.stdout.trim()
  return { clean: output.length === 0, statusOutput: output }
}

/**
 * Removes a worktree ONLY via native `git worktree remove` when:
 * - terminal_session === true
 * - integration_completed === true
 * - git status in the worktree is completely clean (no dirty or untracked files)
 * Otherwise preserves the dirty/untracked worktree and sets `preserved_dirty`.
 */
export async function safeRemoveWorktree(input: {
  repoRoot: string
  assignmentId: string
  terminalSession: boolean
  integrationCompleted: boolean
}): Promise<{ removed: boolean; record: WorktreeRecord }> {
  const repoReal = await realpath(resolve(input.repoRoot))
  return withRepoGitMutex(repoReal, async () => {
    const registry = await readWorktreeRegistry(repoReal)
    const idx = registry.worktrees.findIndex((w) => w.assignment_id === input.assignmentId)
    if (idx < 0) throw new Error("unknown worktree for assignment " + input.assignmentId)
    const current = registry.worktrees[idx]
    const now = new Date().toISOString()

    if (!input.terminalSession || !input.integrationCompleted) {
      const preserved: WorktreeRecord = {
        ...current,
        terminal_session: input.terminalSession,
        integration_completed: input.integrationCompleted,
        phase: "preserved_dirty",
        last_error: "refused removal: session or integration is not terminal",
        updated_at: now,
      }
      const next = [...registry.worktrees]
      next[idx] = preserved
      await writeWorktreeRegistry(repoReal, { ...registry, worktrees: next })
      return { removed: false, record: preserved }
    }

    const { clean, statusOutput } = await isWorktreeClean(repoReal, current.worktree_path)
    if (!clean) {
      const preserved: WorktreeRecord = {
        ...current,
        terminal_session: true,
        integration_completed: true,
        phase: "preserved_dirty",
        last_error: "dirty/untracked files preserved: " + statusOutput.slice(0, 200),
        updated_at: now,
      }
      const next = [...registry.worktrees]
      next[idx] = preserved
      await writeWorktreeRegistry(repoReal, { ...registry, worktrees: next })
      return { removed: false, record: preserved }
    }

    const removing: WorktreeRecord = {
      ...current,
      terminal_session: true,
      integration_completed: true,
      phase: "removing",
      updated_at: now,
    }
    let next = [...registry.worktrees]
    next[idx] = removing
    await writeWorktreeRegistry(repoReal, { ...registry, worktrees: next })

    if (existsSync(current.worktree_path)) {
      const remRes = await runGitInRepo(repoReal, ["worktree", "remove", current.worktree_path])
      if (remRes.code !== 0) {
        const failed: WorktreeRecord = {
          ...removing,
          phase: "preserved_dirty",
          last_error: remRes.stderr.trim() || "git worktree remove failed",
          updated_at: new Date().toISOString(),
        }
        next[idx] = failed
        await writeWorktreeRegistry(repoReal, { ...registry, worktrees: next })
        return { removed: false, record: failed }
      }
    }
    await runGitInRepo(repoReal, ["worktree", "prune"])

    const removed: WorktreeRecord = {
      ...removing,
      phase: "removed",
      last_error: null,
      updated_at: new Date().toISOString(),
    }
    next[idx] = removed
    await writeWorktreeRegistry(repoReal, { ...registry, worktrees: next })
    return { removed: true, record: removed }
  })
}

/**
 * Phase 9B crash recovery for interrupted create/integrate/remove operations.
 * Never deletes dirty user work; prunes only clean orphaned metadata.
 */
export async function recoverInterruptedWorktrees(repoRoot: string): Promise<{
  recovered: Array<{ assignment_id: string; from_phase: WorktreePhase; to_phase: WorktreePhase }>
}> {
  const repoReal = await realpath(resolve(repoRoot))
  return withRepoGitMutex(repoReal, async () => {
    const registry = await readWorktreeRegistry(repoReal)
    const recovered: Array<{ assignment_id: string; from_phase: WorktreePhase; to_phase: WorktreePhase }> = []
    const next = [...registry.worktrees]

    for (let i = 0; i < next.length; i++) {
      const w = next[i]
      if (w.phase === "creating") {
        if (existsSync(w.worktree_path)) {
          const { clean } = await isWorktreeClean(repoReal, w.worktree_path)
          const toPhase: WorktreePhase = clean ? "active" : "preserved_dirty"
          next[i] = { ...w, phase: toPhase, updated_at: new Date().toISOString() }
          recovered.push({ assignment_id: w.assignment_id, from_phase: "creating", to_phase: toPhase })
        } else {
          await runGitInRepo(repoReal, ["worktree", "prune"])
          next[i] = { ...w, phase: "removed", last_error: "interrupted create pruned cleanly", updated_at: new Date().toISOString() }
          recovered.push({ assignment_id: w.assignment_id, from_phase: "creating", to_phase: "removed" })
        }
      } else if (w.phase === "integrating") {
        next[i] = { ...w, phase: "preserved_dirty", last_error: "interrupted integration preserved for operator review", updated_at: new Date().toISOString() }
        recovered.push({ assignment_id: w.assignment_id, from_phase: "integrating", to_phase: "preserved_dirty" })
      } else if (w.phase === "removing") {
        if (!existsSync(w.worktree_path)) {
          await runGitInRepo(repoReal, ["worktree", "prune"])
          next[i] = { ...w, phase: "removed", updated_at: new Date().toISOString() }
          recovered.push({ assignment_id: w.assignment_id, from_phase: "removing", to_phase: "removed" })
        } else {
          const { clean } = await isWorktreeClean(repoReal, w.worktree_path)
          if (clean && w.terminal_session && w.integration_completed) {
            const remRes = await runGitInRepo(repoReal, ["worktree", "remove", w.worktree_path])
            const toPhase: WorktreePhase = remRes.code === 0 ? "removed" : "preserved_dirty"
            next[i] = { ...w, phase: toPhase, updated_at: new Date().toISOString() }
            recovered.push({ assignment_id: w.assignment_id, from_phase: "removing", to_phase: toPhase })
          } else {
            next[i] = { ...w, phase: "preserved_dirty", updated_at: new Date().toISOString() }
            recovered.push({ assignment_id: w.assignment_id, from_phase: "removing", to_phase: "preserved_dirty" })
          }
        }
      }
    }
    if (recovered.length > 0) {
      await writeWorktreeRegistry(repoReal, { ...registry, worktrees: next })
    }
    return { recovered }
  })
}
