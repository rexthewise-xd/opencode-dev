#!/usr/bin/env bun
/**
 * Deterministic, zero-LLM-token workspace commit tool for OpenCode v2.
 *
 * Works both inside OpenCode via `/commit` (via plugins/workspace-commit.ts)
 * and from the terminal via `oc-commit`.
 *
 * Modes:
 * - `/commit`                  Stage all non-ignored changes and commit via two-tier auto-message resolution
 * - `/commit --dry-run`        Preview resolved message, source, and changed files without modifying git state
 * - `/commit <custom message>` Stage and commit with the exact user-provided message
 */

delete process.env.ARGV0

import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs"
import { join, resolve } from "node:path"
import { runIsolated } from "../lib/os-isolation-runner"

const FORBIDDEN_DIRS = new Set([
  "/",
  "/home",
  "/home/rex",
  "/home/rex/Code",
  "/home/rex/.config",
  "/home/rex/.config/opencode-dev",
])

type MessageSource = "pending-commit.txt" | "fallback" | "custom"

interface ExecResult {
  code: number
  stdout: string
  stderr: string
  error?: string
}

function cleanEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env }
  delete env.ARGV0
  delete env.LD_LIBRARY_PATH
  const extraBins = [
    "/home/rex/.local/bin",
    "/home/rex/.local/share/cargo/bin",
    "/home/rex/.cache/.bun/bin",
  ]
  const curPath = env.PATH ?? "/usr/local/bin:/usr/bin"
  const missing = extraBins.filter((b) => !curPath.split(":").includes(b))
  if (missing.length > 0) {
    env.PATH = `${missing.join(":")}:${curPath}`
  }
  env.CARGO_HOME = env.CARGO_HOME || "/home/rex/.local/share/cargo"
  env.RUSTUP_HOME = env.RUSTUP_HOME || "/home/rex/.local/share/rustup"
  return env
}

function runCmd(
  cmd: string,
  args: string[],
  cwd: string,
  stdinText?: string,
  timeoutMs = 60_000
): Promise<ExecResult> {
  // Every command here is project-controlled (git, cargo, formatters), so it
  // runs inside the OS-isolation boundary; the runner fails closed.
  return runIsolated({
    command: cmd,
    args,
    cwd,
    timeoutMs,
    env: cleanEnv(),
    ...(stdinText !== undefined ? { stdin: stdinText } : {}),
  }).then((result) => ({
    code: result.code,
    stdout: result.stdout,
    stderr: result.stderr,
  }))
}

function assertSafeTargetDir(dir: string): string {
  const resolved = resolve(dir)
  let real = resolved
  try {
    real = realpathSync(resolved)
  } catch {
    /* keep resolved */
  }
  if (FORBIDDEN_DIRS.has(resolved) || FORBIDDEN_DIRS.has(real)) {
    throw new Error(
      `Refusing to run workspace-commit inside protected/parent directory: ${real}\n` +
        `Please cd into a specific project repository (e.g. ~/Code/<project>) before running /commit or oc-commit.`
    )
  }
  return real
}

function usageText(): string {
  return [
    "Usage:",
    "  /commit                   Stage all non-ignored changes and commit using auto-resolved message",
    "  /commit --dry-run         Preview commit message, source, and files without modifying git state",
    "  /commit <custom message>  Stage all non-ignored changes and commit with the given message",
  ].join("\n")
}

interface ChangedFile {
  status: string
  path: string
}

function parsePorcelainLine(line: string): ChangedFile | null {
  if (!line || line.length < 4) return null
  const status = line.slice(0, 2).trim() || "?"
  let rawPath = line.slice(3).trim()
  // Handle renames: "R  old -> new"
  const arrowIdx = rawPath.indexOf(" -> ")
  if (arrowIdx !== -1) {
    rawPath = rawPath.slice(arrowIdx + 4).trim()
  }
  // Unquote git C-escaped paths if surrounded by quotes
  if (rawPath.startsWith('"') && rawPath.endsWith('"')) {
    rawPath = rawPath.slice(1, -1)
  }
  return rawPath ? { status, path: rawPath } : null
}

function findLatestSliceTitle(dir: string): string | null {
  const stateDir = join(dir, ".opencode", "state")
  if (!existsSync(stateDir)) return null
  try {
    const sliceFiles = readdirSync(stateDir)
      .filter((f) => /^slice-.*\.md$/i.test(f))
      .map((f) => {
        const full = join(stateDir, f)
        return { name: f, full, mtimeMs: statSync(full).mtimeMs }
      })
      .sort((a, b) => b.mtimeMs - a.mtimeMs)

    for (const sf of sliceFiles) {
      const content = readFileSync(sf.full, "utf8")
      const match = content.match(/^#\s+(?:Slice\s+[^:]+:\s*)?(.+)$/m)
      if (match && match[1]) {
        const title = match[1].trim()
        if (title) return title
      }
    }
  } catch {
    /* ignore */
  }
  return null
}

function deriveScope(files: ChangedFile[]): string {
  if (files.length === 0) return "workspace"
  const crateNames = new Set<string>()
  for (const f of files) {
    const m = f.path.match(/^crates\/([^/]+)\//)
    if (!m) return "workspace"
    crateNames.add(m[1])
  }
  return crateNames.size === 1 ? [...crateNames][0] : "workspace"
}

function deriveType(files: ChangedFile[]): "test" | "docs" | "chore" {
  if (files.length === 0) return "chore"
  const allTests = files.every(
    (f) =>
      f.path.startsWith("tests/") ||
      f.path.includes("/tests/") ||
      f.path.endsWith("_tests.rs") ||
      f.path.endsWith("_test.rs")
  )
  if (allTests) return "test"

  const allDocs = files.every(
    (f) => f.path.startsWith("docs/") || f.path.includes("/docs/") || f.path.toLowerCase().endsWith(".md")
  )
  if (allDocs) return "docs"

  return "chore"
}

function capSubject(subject: string, maxLen = 72): string {
  if (subject.length <= maxLen) return subject
  return `${subject.slice(0, maxLen - 3).trimEnd()}...`
}

function buildFallbackMessage(
  dir: string,
  files: ChangedFile[],
  diffStatText: string
): string {
  const scope = deriveScope(files)
  const type = deriveType(files)
  const sliceTitle = findLatestSliceTitle(dir)
  const countLabel = files.length === 1 ? "update 1 file" : `update ${files.length} files`
  const titlePart = sliceTitle ?? countLabel
  const subject = capSubject(`${type}(${scope}): ${titlePart}`, 72)

  const maxLines = 20
  const bullets = files.slice(0, maxLines).map((f) => `- ${f.status} ${f.path}`)
  if (files.length > maxLines) {
    bullets.push(`- ... and ${files.length - maxLines} more`)
  }

  const statLines = diffStatText
    .trim()
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
  const summaryLine = statLines.length > 0 ? statLines[statLines.length - 1] : `${files.length} file(s) changed`

  return `${subject}\n\n${bullets.join("\n")}\n\n${summaryLine}`
}

function parseArgs(rawArgs: string): {
  help: boolean
  dryRun: boolean
  customMessage: string | null
} {
  const trimmed = rawArgs.trim()
  if (trimmed === "-h" || trimmed === "--help" || trimmed === "help") {
    return { help: true, dryRun: false, customMessage: null }
  }

  let dryRun = false
  let rest = trimmed

  if (rest === "--dry-run") {
    dryRun = true
    rest = ""
  } else if (rest.startsWith("--dry-run ")) {
    dryRun = true
    rest = rest.slice("--dry-run ".length).trim()
  } else if (rest.endsWith(" --dry-run")) {
    dryRun = true
    rest = rest.slice(0, -" --dry-run".length).trim()
  }

  return {
    help: false,
    dryRun,
    customMessage: rest.length > 0 ? rest : null,
  }
}

export async function runWorkspaceCommit(targetDir: string, rawArgs = ""): Promise<string> {
  const parsed = parseArgs(rawArgs)
  if (parsed.help) {
    return usageText()
  }

  const dir = assertSafeTargetDir(targetDir)

  // 1. Verify inside git work tree
  const insideRes = await runCmd("git", ["rev-parse", "--is-inside-work-tree"], dir)
  if (insideRes.code !== 0 || insideRes.stdout.trim() !== "true") {
    throw new Error(
      `Not inside a git work tree: ${dir}\nInitialize a git repository before running /commit.`
    )
  }

  // 2. Check porcelain status
  const statusRes = await runCmd("git", ["status", "--porcelain", "-uall"], dir)
  if (statusRes.code !== 0) {
    throw new Error(`git status failed: ${(statusRes.stderr || statusRes.stdout).trim()}`)
  }

  const changedFiles = statusRes.stdout
    .split(/\r?\n/)
    .map(parsePorcelainLine)
    .filter((x): x is ChangedFile => x !== null)

  if (changedFiles.length === 0) {
    throw new Error("Working tree is clean. Nothing to commit.")
  }

  // 3. Resolve commit message (custom -> pending-commit.txt -> deterministic fallback)
  let source: MessageSource
  let message = ""
  const pendingPath = join(dir, ".opencode", "state", "pending-commit.txt")

  if (parsed.customMessage !== null) {
    source = "custom"
    message = parsed.customMessage
  } else if (existsSync(pendingPath)) {
    const pendingContent = readFileSync(pendingPath, "utf8").trim()
    if (pendingContent.length > 0) {
      source = "pending-commit.txt"
      message = pendingContent
    } else {
      source = "fallback"
    }
  } else {
    source = "fallback"
  }

  // Gather diff stat (read-only on dry-run; staged after git add -A on real commit)
  if (parsed.dryRun) {
    if (source === "fallback") {
      const hasHead = (await runCmd("git", ["rev-parse", "--verify", "HEAD"], dir)).code === 0
      const diffArgs = hasHead ? ["diff", "--stat", "HEAD"] : ["diff", "--stat"]
      const diffRes = await runCmd("git", diffArgs, dir)
      message = buildFallbackMessage(dir, changedFiles, diffRes.stdout)
    }

    const fileList = changedFiles
      .slice(0, 30)
      .map((f) => `- \`${f.status}\` ${f.path}`)
      .concat(
        changedFiles.length > 30 ? [`- ... and ${changedFiles.length - 30} more`] : []
      )
      .join("\n")

    return [
      "# Workspace Commit Preview (`--dry-run`)",
      `- Message source: **${source}**`,
      `- Files that would be staged/committed (${changedFiles.length}):`,
      fileList,
      "",
      "## Commit Message",
      "```text",
      message,
      "```",
      "",
      "Dry-run only: git index and `.opencode/state/pending-commit.txt` were not modified.",
    ].join("\n")
  }

  // 4. Stage all non-ignored workspace changes
  const addRes = await runCmd("git", ["add", "-A"], dir)
  if (addRes.code !== 0) {
    throw new Error(`git add -A failed: ${(addRes.stderr || addRes.stdout).trim()}`)
  }

  // Confirm staged changes exist
  const stagedNamesRes = await runCmd("git", ["diff", "--cached", "--name-only"], dir)
  const stagedFiles = stagedNamesRes.stdout
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean)

  if (stagedFiles.length === 0) {
    throw new Error("No staged changes remain after applying .gitignore. Nothing to commit.")
  }

  if (source === "fallback") {
    const stagedStatRes = await runCmd("git", ["diff", "--cached", "--stat"], dir)
    const stagedChanged: ChangedFile[] = stagedFiles.map((p) => {
      const match = changedFiles.find((cf) => cf.path === p)
      return { status: match?.status ?? "M", path: p }
    })
    message = buildFallbackMessage(dir, stagedChanged, stagedStatRes.stdout)
  }

  // 5. Commit using stdin (-F -)
  const commitRes = await runCmd("git", ["commit", "-F", "-"], dir, `${message}\n`)
  if (commitRes.code !== 0) {
    throw new Error(
      `git commit failed (pending-commit.txt preserved):\n${(commitRes.stderr || commitRes.stdout).trim()}`
    )
  }

  // 6. Delete pending-commit.txt ONLY after git commit exits 0
  if (source === "pending-commit.txt" && existsSync(pendingPath)) {
    try {
      unlinkSync(pendingPath)
    } catch {
      /* non-fatal if already absent */
    }
  }

  const hashRes = await runCmd("git", ["rev-parse", "--short", "HEAD"], dir)
  const shortHash = hashRes.stdout.trim() || "unknown"
  const subjectRes = await runCmd("git", ["log", "-1", "--pretty=%s"], dir)
  const subject = subjectRes.stdout.trim()

  // 7. Record resulting commit hash and subject in .opencode/state/last-commit.txt
  const stateDir = join(dir, ".opencode", "state")
  mkdirSync(stateDir, { recursive: true })
  writeFileSync(join(stateDir, "last-commit.txt"), `${shortHash} ${subject}\n`, "utf8")

  const showRes = await runCmd("git", ["show", "--stat", "--oneline", "-1"], dir)
  const showStat = showRes.stdout.trim()

  return [
    `# Workspace Committed (\`${shortHash}\`)`,
    `- Commit hash: \`${shortHash}\``,
    `- Message source: **${source}**`,
    "",
    "## Commit Message",
    "```text",
    message,
    "```",
    "",
    "## Git Show Summary",
    "```text",
    showStat,
    "```",
  ].join("\n")
}

if (import.meta.main) {
  const args = process.argv.slice(2).join(" ")
  runWorkspaceCommit(process.cwd(), args)
    .then((report) => {
      console.log(report)
    })
    .catch((err) => {
      console.error(err instanceof Error ? err.message : String(err))
      process.exit(1)
    })
}
