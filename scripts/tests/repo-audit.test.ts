import { expect, test } from "bun:test"
import { chmod, mkdtemp, mkdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { execFileSync } from "node:child_process"
import { auditCredentialMode, auditDirectory, exportSanitizedSqliteCopy } from "../../scripts/repo-audit"

test("repo audit detects forbidden artifacts and secret patterns without leaking contents", async () => {
  const root = await mkdtemp(join(tmpdir(), "repo-audit-"))
  try {
    await mkdir(join(root, "lib"), { recursive: true })
    await writeFile(join(root, "lib", "clean.ts"), "export const ok = true\n")
    expect((await auditDirectory(root)).ok).toBe(true)

    await writeFile(join(root, "service.json"), '{"password":"do-not-print"}\n')
    const dummyAwsKey = ["AKIA", "IOSFODNN7EXAMPLE"].join("")
    await writeFile(join(root, "lib", "leak.ts"), `const k = "${dummyAwsKey}"\n`)
    const report = await auditDirectory(root)
    expect(report.ok).toBe(false)
    expect(report.findings.some((f) => f.category === "forbidden_file" && f.path === "service.json")).toBe(true)
    expect(report.findings.some((f) => f.category === "secret_pattern" && f.path === "lib/leak.ts")).toBe(true)
    expect(JSON.stringify(report)).not.toContain("do-not-print")
    expect(JSON.stringify(report)).not.toContain(dummyAwsKey)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("credential mode audit flags group/world-readable files and accepts 0600", async () => {
  const root = await mkdtemp(join(tmpdir(), "cred-mode-"))
  try {
    const file = join(root, "service.json")
    await writeFile(file, '{"secret":"x"}\n', { mode: 0o644 })
    await chmod(file, 0o644)
    const bad = await auditCredentialMode(file)
    expect(bad?.severity).toBe("blocker")
    expect(bad?.detail).toContain("0644")

    await chmod(file, 0o600)
    expect(await auditCredentialMode(file)).toBeNull()
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("sanitized SQLite export runs on a disposable copy without mutating the source DB", async () => {
  const root = await mkdtemp(join(tmpdir(), "sqlite-export-"))
  try {
    const src = join(root, "live.sqlite")
    const dest = join(root, "sanitized.sqlite")
    execFileSync("sqlite3", [src, "CREATE TABLE notes(id INTEGER PRIMARY KEY, secret TEXT); INSERT INTO notes VALUES(1, 'private-token');"])
    const res = await exportSanitizedSqliteCopy({
      sourceDbPath: src,
      destDbPath: dest,
      redactSqlStatements: ["DELETE FROM notes;"],
    })
    expect(res.ok).toBe(true)
    // Source DB still has its row untouched; exported DB is empty & vacuumed.
    const srcCount = execFileSync("sqlite3", [src, "SELECT COUNT(*) FROM notes;"], { encoding: "utf8" }).trim()
    const destCount = execFileSync("sqlite3", [dest, "SELECT COUNT(*) FROM notes;"], { encoding: "utf8" }).trim()
    expect(srcCount).toBe("1")
    expect(destCount).toBe("0")
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
