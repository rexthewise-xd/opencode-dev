/**
 * Phase 14 — Repository, privacy, credential-mode & sanitized SQLite export audit.
 *
 * Pure/CLI-callable audit helpers:
 * - Scan tracked/candidate files for forbidden artifacts (service.json, server.env,
 *   key.txt, *.sqlite, *.db, *.bak, secret-like tokens) without printing secret values.
 * - Audit credential-file permissions (must be user-only 0600/0400).
 * - Sanitized SQLite diagnostic export on a DISPOSABLE COPY using
 *   PRAGMA secure_delete=ON + VACUUM INTO (never touching the live database).
 *
 * Usage: bun scripts/repo-audit.ts [--root <dir>]
 */
import { execFileSync } from "node:child_process"
import { copyFile, mkdir, readdir, readFile, rm, stat } from "node:fs/promises"
import { join, relative, resolve } from "node:path"

export interface RepoAuditFinding {
  severity: "blocker" | "warning"
  category: "forbidden_file" | "secret_pattern" | "unsafe_mode" | "wal_sidecar"
  path: string
  detail: string
}

const FORBIDDEN_FILENAMES = new Set([
  "service.json",
  "server.env",
  "bansos.env",
  "free-providers.env",
  "key.txt",
])

const FORBIDDEN_EXTENSIONS = [".sqlite", ".sqlite3", ".db", ".db-wal", ".db-shm", ".sqlite-wal", ".sqlite-shm", ".bak"]

const SECRET_PATTERNS: Array<{ name: string; regex: RegExp }> = [
  { name: "private_key_pem", regex: /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/ },
  { name: "openai_key", regex: /\bsk-[A-Za-z0-9]{24,}\b/ },
  { name: "github_token", regex: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/ },
  { name: "aws_access_key", regex: /\bAKIA[0-9A-Z]{16}\b/ },
]

export async function auditDirectory(rootDir: string, options: { skipDirs?: Set<string>; respectGitignore?: boolean } = {}): Promise<{
  ok: boolean
  files_scanned: number
  findings: RepoAuditFinding[]
}> {
  const root = resolve(rootDir)
  const skip = options.skipDirs ?? new Set([".git", "node_modules", ".jeikcode", "backups", "target"])
  const findings: RepoAuditFinding[] = []
  let filesScanned = 0

  function isGitIgnored(relPath: string): boolean {
    if (!options.respectGitignore) return false
    try {
      execFileSync("git", ["check-ignore", "-q", relPath], { cwd: root, stdio: "ignore" })
      return true
    } catch {
      return false
    }
  }

  async function walk(dir: string): Promise<void> {
    const entries = await readdir(dir, { withFileTypes: true })
    for (const entry of entries) {
      if (skip.has(entry.name)) continue
      const full = join(dir, entry.name)
      const rel = relative(root, full).replace(/\\/g, "/")
      if (isGitIgnored(rel)) continue
      if (entry.isDirectory()) {
        await walk(full)
        continue
      }
      if (!entry.isFile()) continue
      filesScanned += 1

      if (FORBIDDEN_FILENAMES.has(entry.name) || FORBIDDEN_EXTENSIONS.some((ext) => entry.name.endsWith(ext))) {
        findings.push({
          severity: "blocker",
          category: "forbidden_file",
          path: rel,
          detail: "forbidden runtime/credential/database artifact in source tree",
        })
        continue
      }

      if (entry.name.endsWith(".ts") || entry.name.endsWith(".js") || entry.name.endsWith(".mjs") || entry.name.endsWith(".json") || entry.name.endsWith(".md") || entry.name.endsWith(".yml")) {
        const info = await stat(full)
        if (info.size <= 512 * 1024) {
          const content = await readFile(full, "utf8")
          for (const pat of SECRET_PATTERNS) {
            if (pat.regex.test(content)) {
              findings.push({
                severity: "blocker",
                category: "secret_pattern",
                path: rel,
                detail: "matched secret pattern: " + pat.name + " (contents redacted)",
              })
            }
          }
        }
      }
    }
  }

  await walk(root)
  return {
    ok: !findings.some((f) => f.severity === "blocker"),
    files_scanned: filesScanned,
    findings,
  }
}

export async function auditCredentialMode(filePath: string): Promise<RepoAuditFinding | null> {
  try {
    const info = await stat(filePath)
    const mode = info.mode & 0o777
    if ((mode & 0o077) !== 0) {
      return {
        severity: "blocker",
        category: "unsafe_mode",
        path: filePath,
        detail: "mode 0" + mode.toString(8) + " exposes file to group/others; expected 0600",
      }
    }
    return null
  } catch (error: any) {
    if (error?.code === "ENOENT") return null
    return {
      severity: "warning",
      category: "unsafe_mode",
      path: filePath,
      detail: error instanceof Error ? error.message : String(error),
    }
  }
}

/**
 * Produces a sanitized SQLite copy from a DISPOSABLE COPY of `sourceDbPath`,
 * never running VACUUM or destructive cleanup on the live database.
 */
export async function exportSanitizedSqliteCopy(input: {
  sourceDbPath: string
  destDbPath: string
  redactSqlStatements?: string[]
  sqlite3Bin?: string
}): Promise<{ ok: boolean; destDbPath: string }> {
  const bin = input.sqlite3Bin ?? "sqlite3"
  const staging = input.destDbPath + ".staging-" + process.pid + ".sqlite"
  await mkdir(resolve(input.destDbPath, ".."), { recursive: true })
  await copyFile(input.sourceDbPath, staging)
  try {
    const sql = [
      "PRAGMA secure_delete = ON;",
      ...(input.redactSqlStatements ?? []),
      `VACUUM INTO '${input.destDbPath.replace(/'/g, "''")}';`,
    ].join("\n")
    execFileSync(bin, [staging], { input: sql, stdio: ["pipe", "pipe", "pipe"], timeout: 30_000 })
    return { ok: true, destDbPath: input.destDbPath }
  } finally {
    await rm(staging, { force: true })
  }
}

if (import.meta.main) {
  const rootArgIdx = process.argv.indexOf("--root")
  const root = rootArgIdx >= 0 && process.argv[rootArgIdx + 1] ? process.argv[rootArgIdx + 1] : resolve(new URL("..", import.meta.url).pathname)
  const respectGitignore = process.argv.includes("--respect-gitignore")
  const report = await auditDirectory(root, { respectGitignore })
  console.log(JSON.stringify(report, null, 2))
  if (!report.ok) process.exit(1)
}
