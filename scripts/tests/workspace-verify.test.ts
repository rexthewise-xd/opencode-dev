import { expect, test } from "bun:test"
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, chmodSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { runWorkspaceVerify } from "../../scripts/workspace-verify"

test("fail-fast stops after the first failed gate", async () => {
  const root = mkdtempSync(join(tmpdir(), "oc-verify-failfast-"))
  const bin = join(root, "bin")
  mkdirSync(bin)
  writeFileSync(join(root, "Cargo.toml"), "[workspace]\nmembers = []\n")
  const log = join(root, "commands.log")
  const cargo = join(bin, "cargo")
  writeFileSync(cargo, "#!/bin/sh\nprintf '%s\\n' \"$*\" >> \"$VERIFY_LOG\"\nexit 1\n")
  chmodSync(cargo, 0o755)
  const oldPath = process.env.PATH, oldLog = process.env.VERIFY_LOG
  process.env.PATH = bin + ":" + (oldPath ?? "")
  process.env.VERIFY_LOG = log
  try {
    const result = await runWorkspaceVerify(root, "--fail-fast")
    expect(readFileSync(log, "utf8").trim().split("\n")).toEqual(["fmt --all -- --check"])
    expect(result.passed).toBe(false)
    expect(result.report).toContain("skipped (fail-fast)")
    expect(result.report).toContain("cargo clippy (lib/bins)")
    expect(result.report).toContain("production safety scan")
  } finally {
    if (oldPath === undefined) delete process.env.PATH
    else process.env.PATH = oldPath
    if (oldLog === undefined) delete process.env.VERIFY_LOG
    else process.env.VERIFY_LOG = oldLog
    rmSync(root, { recursive: true, force: true })
  }
})

test("package scope is applied to format, Clippy and nextest gates", async () => {
  const root = mkdtempSync(join(tmpdir(), "oc-verify-package-"))
  const bin = join(root, "bin")
  mkdirSync(bin)
  writeFileSync(join(root, "Cargo.toml"), "[workspace]\nmembers = []\n")
  const log = join(root, "commands.log")
  const cargo = join(bin, "cargo")
  writeFileSync(cargo, "#!/bin/sh\nprintf '%s\\n' \"$*\" >> \"$VERIFY_LOG\"\nexit 0\n")
  chmodSync(cargo, 0o755)
  const oldPath = process.env.PATH, oldLog = process.env.VERIFY_LOG
  process.env.PATH = bin + ":" + (oldPath ?? "")
  process.env.VERIFY_LOG = log
  try {
    const result = await runWorkspaceVerify(root, "--package core")
    const commands = readFileSync(log, "utf8").trim().split("\n")
    expect(commands[0]).toBe("fmt --package core -- --check")
    expect(commands).toContain("clippy --package core --lib --bins --locked -- -D warnings")
    expect(commands).toContain("clippy --package core --tests --locked -- -D warnings")
    expect(commands).toContain("nextest run --package core --locked")
    expect(result.report).toContain("Compile/test scope: core")
  } finally {
    if (oldPath === undefined) delete process.env.PATH
    else process.env.PATH = oldPath
    if (oldLog === undefined) delete process.env.VERIFY_LOG
    else process.env.VERIFY_LOG = oldLog
    rmSync(root, { recursive: true, force: true })
  }
})

test("fail-fast stops repeated nextest runs after the first failed repetition", async () => {
  const root = mkdtempSync(join(tmpdir(), "oc-verify-repeat-"))
  const bin = join(root, "bin")
  mkdirSync(bin)
  writeFileSync(join(root, "Cargo.toml"), "[workspace]\nmembers = []\n")
  const log = join(root, "commands.log")
  const cargo = join(bin, "cargo")
  writeFileSync(cargo, "#!/bin/sh\nprintf '%s\\n' \"$*\" >> \"$VERIFY_LOG\"\nif [ \"$1 $2\" = \"nextest run\" ]; then exit 1; fi\nexit 0\n")
  chmodSync(cargo, 0o755)
  const oldPath = process.env.PATH, oldLog = process.env.VERIFY_LOG
  process.env.PATH = bin + ":" + (oldPath ?? "")
  process.env.VERIFY_LOG = log
  try {
    const result = await runWorkspaceVerify(root, "--fail-fast --repeat 3")
    const commands = readFileSync(log, "utf8").trim().split("\n")
    expect(commands.filter((line) => line.startsWith("nextest run")).length).toBe(1)
    expect(result.report).toContain("nextest run (1/3)")
    expect(result.report).toContain("skipped (fail-fast)")
  } finally {
    if (oldPath === undefined) delete process.env.PATH
    else process.env.PATH = oldPath
    if (oldLog === undefined) delete process.env.VERIFY_LOG
    else process.env.VERIFY_LOG = oldLog
    rmSync(root, { recursive: true, force: true })
  }
})
test("workspace verification serializes concurrent runs for the same worktree", async () => {
  const root = mkdtempSync(join(tmpdir(), "oc-verify-lock-"))
  const bin = join(root, "bin")
  mkdirSync(bin)
  writeFileSync(join(root, "Cargo.toml"), "[workspace]\nmembers = []\n")
  const log = join(root, "commands.log")
  const active = join(root, "cargo-active")
  const cargo = join(bin, "cargo")
  writeFileSync(cargo, [
    "#!/bin/sh",
    "if ! mkdir \"$VERIFY_ACTIVE\" 2>/dev/null; then echo overlap >> \"$VERIFY_LOG\"; exit 97; fi",
    "echo run >> \"$VERIFY_LOG\"",
    "sleep 0.02",
    "rmdir \"$VERIFY_ACTIVE\"",
    "exit 0",
  ].join("\n"))
  chmodSync(cargo, 0o755)
  const oldPath = process.env.PATH, oldLog = process.env.VERIFY_LOG, oldActive = process.env.VERIFY_ACTIVE
  process.env.PATH = bin + ":" + (oldPath ?? "")
  process.env.VERIFY_LOG = log
  process.env.VERIFY_ACTIVE = active
  try {
    const [first, second] = await Promise.all([
      runWorkspaceVerify(root, "--offline --fail-fast"),
      runWorkspaceVerify(root, "--offline --fail-fast"),
    ])
    expect(first.passed).toBe(true)
    expect(second.passed).toBe(true)
    expect(readFileSync(log, "utf8")).not.toContain("overlap")
  } finally {
    if (oldPath === undefined) delete process.env.PATH
    else process.env.PATH = oldPath
    if (oldLog === undefined) delete process.env.VERIFY_LOG
    else process.env.VERIFY_LOG = oldLog
    if (oldActive === undefined) delete process.env.VERIFY_ACTIVE
    else process.env.VERIFY_ACTIVE = oldActive
    rmSync(root, { recursive: true, force: true })
  }
})
