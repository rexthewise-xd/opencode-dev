import { expect, test } from "bun:test"
import { execFileSync } from "node:child_process"
import { existsSync } from "node:fs"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  attachTopLevelWorktreeSession,
  createAssignmentWorktree,
  readWorktreeRegistry,
  recoverInterruptedWorktrees,
  safeRemoveWorktree,
  writeWorktreeRegistry,
} from "../../lib/worktree-manager"

async function initTempGitRepo(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "wt-repo-"))
  execFileSync("git", ["init", "-q"], { cwd: root })
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: root })
  execFileSync("git", ["config", "user.name", "Test User"], { cwd: root })
  await writeFile(join(root, "README.md"), "# Temp Repo\n")
  execFileSync("git", ["add", "README.md"], { cwd: root })
  execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: root })
  return root
}

test("T-14: eight concurrent workers create worktrees with zero Git lock failures and isolated CARGO_TARGET_DIR", async () => {
  const repo = await initTempGitRepo()
  try {
    const ids = Array.from({ length: 8 }, (_, i) => `wt-worker-${i + 1}`)
    const created = await Promise.all(
      ids.map((id) =>
        createAssignmentWorktree({
          repoRoot: repo,
          assignmentId: id,
          logicalParentSessionId: "orch-parent-01",
        }),
      ),
    )

    expect(created).toHaveLength(8)
    const targetDirs = new Set(created.map((r) => r.cargo_target_dir))
    const wtPaths = new Set(created.map((r) => r.worktree_path))
    expect(targetDirs.size).toBe(8)
    expect(wtPaths.size).toBe(8)

    for (const rec of created) {
      expect(rec.phase).toBe("active")
      expect(rec.logical_parent_session_id).toBe("orch-parent-01")
      expect(existsSync(rec.worktree_path)).toBe(true)
      expect(existsSync(rec.cargo_target_dir)).toBe(true)
    }

    // Attach top-level sessions (decoupled from parentID) and verify persistence.
    await attachTopLevelWorktreeSession({ repoRoot: repo, assignmentId: "wt-worker-1", topLevelSessionId: "top-sess-1" })
    const registry = await readWorktreeRegistry(repo)
    expect(registry.worktrees.find((w) => w.assignment_id === "wt-worker-1")?.top_level_session_id).toBe("top-sess-1")
    expect(registry.worktrees).toHaveLength(8)
  } finally {
    await rm(repo, { recursive: true, force: true })
  }
}, 60_000)

test("dirty or untracked worktrees are preserved; only clean terminal integrated worktrees are removed", async () => {
  const repo = await initTempGitRepo()
  try {
    const wt = await createAssignmentWorktree({
      repoRoot: repo,
      assignmentId: "wt-dirty",
      logicalParentSessionId: "orch-1",
    })

    // Refuses removal while session/integration is not terminal.
    const notTerminal = await safeRemoveWorktree({
      repoRoot: repo,
      assignmentId: "wt-dirty",
      terminalSession: false,
      integrationCompleted: true,
    })
    expect(notTerminal.removed).toBe(false)
    expect(notTerminal.record.phase).toBe("preserved_dirty")
    expect(existsSync(wt.worktree_path)).toBe(true)

    // Untracked file in worktree -> preserved even when terminal & integrated.
    await writeFile(join(wt.worktree_path, "untracked.rs"), "pub fn keep_me() {}\n")
    const dirtyRes = await safeRemoveWorktree({
      repoRoot: repo,
      assignmentId: "wt-dirty",
      terminalSession: true,
      integrationCompleted: true,
    })
    expect(dirtyRes.removed).toBe(false)
    expect(dirtyRes.record.phase).toBe("preserved_dirty")
    expect(await readFile(join(wt.worktree_path, "untracked.rs"), "utf8")).toContain("keep_me")

    // Remove the untracked file -> clean -> native git worktree remove succeeds.
    await rm(join(wt.worktree_path, "untracked.rs"))
    const cleanRes = await safeRemoveWorktree({
      repoRoot: repo,
      assignmentId: "wt-dirty",
      terminalSession: true,
      integrationCompleted: true,
    })
    expect(cleanRes.removed).toBe(true)
    expect(cleanRes.record.phase).toBe("removed")
    expect(existsSync(wt.worktree_path)).toBe(false)
  } finally {
    await rm(repo, { recursive: true, force: true })
  }
}, 30_000)

test("Phase 9B crash recovery handles interrupted create, integrate, and remove without losing dirty state", async () => {
  const repo = await initTempGitRepo()
  try {
    const wtCreate = await createAssignmentWorktree({
      repoRoot: repo,
      assignmentId: "wt-rec-create",
      logicalParentSessionId: "orch-1",
    })
    const wtInt = await createAssignmentWorktree({
      repoRoot: repo,
      assignmentId: "wt-rec-int",
      logicalParentSessionId: "orch-1",
    })
    const wtRem = await createAssignmentWorktree({
      repoRoot: repo,
      assignmentId: "wt-rec-rem",
      logicalParentSessionId: "orch-1",
    })

    // Simulate crash states in worktrees.json.
    await writeFile(join(wtCreate.worktree_path, "wip.txt"), "unsaved work\n")
    const reg = await readWorktreeRegistry(repo)
    for (const w of reg.worktrees) {
      if (w.assignment_id === "wt-rec-create") w.phase = "creating"
      if (w.assignment_id === "wt-rec-int") w.phase = "integrating"
      if (w.assignment_id === "wt-rec-rem") {
        w.phase = "removing"
        w.terminal_session = true
        w.integration_completed = true
      }
    }
    await writeWorktreeRegistry(repo, reg)

    const { recovered } = await recoverInterruptedWorktrees(repo)
    expect(recovered.length).toBe(3)
    const after = await readWorktreeRegistry(repo)
    expect(after.worktrees.find((w) => w.assignment_id === "wt-rec-create")?.phase).toBe("preserved_dirty")
    expect(existsSync(join(wtCreate.worktree_path, "wip.txt"))).toBe(true)
    expect(after.worktrees.find((w) => w.assignment_id === "wt-rec-int")?.phase).toBe("preserved_dirty")
    expect(after.worktrees.find((w) => w.assignment_id === "wt-rec-rem")?.phase).toBe("removed")
    expect(existsSync(wtRem.worktree_path)).toBe(false)
  } finally {
    await rm(repo, { recursive: true, force: true })
  }
}, 30_000)
