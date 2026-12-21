#!/usr/bin/env bun
/**
 * Deterministic, zero-LLM-token workspace verification gate runner for OpenCode v2.
 *
 * Works both inside OpenCode via `/verify` (via plugins/workspace-verify.ts)
 * and from the terminal via `oc-verify`.
 *
 * Runs all verification gates sequentially (never concurrently):
 * 1. cargo fmt --all -- --check
 * 2. Dioxus gates (if Dioxus is present): dx fmt --check & dx check
 * 3. cargo clippy --workspace --lib --bins --locked [--offline] -- -D warnings
 * 4. cargo clippy --workspace --tests --locked [--offline] -- -D warnings
 * 5. cargo nextest run --workspace --locked [--offline] (repeated N times via --repeat <N>)
 * 6. cargo deny --config "$PWD/deny.toml" --locked [--offline] check all (if deny.toml exists)
 * 7. 500-line ratchet across .rs files under crates/ and src/
 * 8. Production safety scan in src/*.rs (.unwrap, .expect, panic!, todo!, unimplemented!)
 */

delete process.env.ARGV0

import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs"
import { basename, join, relative, resolve } from "node:path"
import { withWorkerRegistryLock } from "../lib/worker-registry-store"
import { runIsolated } from "../lib/os-isolation-runner"

const FORBIDDEN_DIRS = new Set([
  "/",
  "/home",
  "/home/rex",
  "/home/rex/Code",
  "/home/rex/.config",
  "/home/rex/.config/opencode-dev",
])

interface ExecResult {
  code: number
  stdout: string
  stderr: string
  durationMs: number
  error?: string
}

interface GateResult {
  name: string
  passed: boolean
  detail: string
  durationMs: number
  errorOutput?: string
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
  env.JAVA_HOME = env.JAVA_HOME || "/usr/lib/jvm/default"
  return env
}

function runCmd(
  cmd: string,
  args: string[],
  cwd: string,
  timeoutMs = 300_000
): Promise<ExecResult> {
  const started = Date.now()
  // Every verification gate spawns a project-controlled executable (cargo, dx,
  // git), so it must run inside the external OS-isolation boundary. The runner
  // fails closed when no isolation is available; that surfaces as a failed gate.
  return runIsolated({ command: cmd, args, cwd, timeoutMs, env: cleanEnv() }).then((result) => ({
    code: result.code,
    stdout: result.stdout,
    stderr: result.stderr,
    durationMs: Date.now() - started,
    ...(result.code !== 0 && result.stderr.includes("os-isolation-runner")
      ? { error: "os-isolation-runner unavailable" }
      : {}),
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
      `Refusing to run workspace-verify inside protected/parent directory: ${real}\n` +
        `Please cd into a specific project directory (e.g. ~/Code/<project>) before running /verify or oc-verify.`
    )
  }
  return real
}

function fmtSec(ms: number): string {
  return `${(ms / 1000).toFixed(2)}s`
}

function conciseError(stdout: string, stderr: string, maxLines = 25): string {
  const combined = `${stderr.trim()}\n${stdout.trim()}`.trim()
  if (!combined) return "(no output)"
  const lines = combined.split(/\r?\n/)
  if (lines.length <= maxLines) return combined
  return `${lines.slice(0, maxLines).join("\n")}\n... (${lines.length - maxLines} more lines)`
}

function readPackageName(manifestPath: string): string | null {
  try {
    const content = readFileSync(manifestPath, "utf8")
    let inPackage = false
    for (const line of content.split(/\r?\n/)) {
      const sec = line.match(/^\s*\[([^\]]+)\]\s*$/)
      if (sec) {
        inPackage = sec[1] === "package"
        continue
      }
      if (!inPackage) continue
      const m = line.match(/^\s*name\s*=\s*"([^"]+)"/)
      if (m) return m[1]
    }
  } catch {
    /* ignore */
  }
  return null
}

function detectDioxusPackages(dir: string, rootCargoContent: string): string[] {
  const pkgs = new Set<string>()
  const cratesDir = join(dir, "crates")
  if (existsSync(cratesDir)) {
    try {
      for (const entry of readdirSync(cratesDir, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue
        const subDir = join(cratesDir, entry.name)
        const manifest = join(subDir, "Cargo.toml")
        const hasDioxusToml = existsSync(join(subDir, "Dioxus.toml"))
        let hasDioxusDep = false
        if (existsSync(manifest)) {
          const text = readFileSync(manifest, "utf8")
          if (/^\s*dioxus\s*=/m.test(text)) hasDioxusDep = true
        }
        if (hasDioxusToml || hasDioxusDep) {
          const name = existsSync(manifest) ? readPackageName(manifest) : null
          pkgs.add(name || entry.name)
        }
      }
    } catch {
      /* ignore */
    }
  }

  if (pkgs.size === 0) {
    const hasRootDioxusToml = existsSync(join(dir, "Dioxus.toml"))
    const hasRootDioxusDep = /^\s*dioxus\s*=/m.test(rootCargoContent)
    if (hasRootDioxusToml || hasRootDioxusDep) {
      const rootName = readPackageName(join(dir, "Cargo.toml"))
      if (rootName) pkgs.add(rootName)
    }
  }

  return [...pkgs]
}

function collectRustFilesUnder(dir: string, subdirs: string[]): string[] {
  const files: string[] = []
  const walk = (d: string) => {
    let entries: any[]
    try {
      entries = readdirSync(d, { withFileTypes: true })
    } catch {
      return
    }
    entries.sort((a, b) => a.name.localeCompare(b.name))
    for (const entry of entries) {
      if (entry.name === "target" || entry.name === ".git" || entry.name === "node_modules") continue
      const full = join(d, entry.name)
      if (entry.isDirectory()) walk(full)
      else if (entry.isFile() && entry.name.endsWith(".rs")) files.push(full)
    }
  }

  for (const sub of subdirs) {
    const target = join(dir, sub)
    if (existsSync(target)) walk(target)
  }
  return files
}

function collectProdSrcDirs(dir: string): string[] {
  const dirs: string[] = []
  const rootSrc = join(dir, "src")
  if (existsSync(rootSrc)) dirs.push(rootSrc)

  const cratesDir = join(dir, "crates")
  if (existsSync(cratesDir)) {
    try {
      for (const entry of readdirSync(cratesDir, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue
        const s = join(cratesDir, entry.name, "src")
        if (existsSync(s)) dirs.push(s)
      }
    } catch {
      /* ignore */
    }
  }
  return dirs
}

function countExactLines(content: string): number {
  if (content.length === 0) return 0
  const normalized = content.replace(/\r\n/g, "\n")
  const trimmed = normalized.endsWith("\n") ? normalized.slice(0, -1) : normalized
  if (trimmed.length === 0) return 0
  return trimmed.split("\n").length
}

async function run500LineRatchet(dir: string): Promise<GateResult> {
  const started = Date.now()
  const files = collectRustFilesUnder(dir, ["crates", "src", "tests"])
  const offenders: string[] = []
  for (const f of files) {
    const count = countExactLines(readFileSync(f, "utf8"))
    if (count > 500) {
      offenders.push(`${relative(dir, f).replace(/\\/g, "/")} (${count} lines)`)
    }
  }
  const durationMs = Date.now() - started
  if (offenders.length > 0) {
    return {
      name: "500-line ratchet",
      passed: false,
      detail: `${offenders.length} file(s) >500 lines`,
      durationMs,
      errorOutput: offenders.join("\n"),
    }
  }
  return {
    name: "500-line ratchet",
    passed: true,
    detail: `checked ${files.length} .rs files (all <=500 lines)`,
    durationMs,
  }
}

async function runProductionSafetyScan(dir: string): Promise<GateResult> {
  const started = Date.now()
  const srcDirs = collectProdSrcDirs(dir)
  if (srcDirs.length === 0) {
    return {
      name: "production safety scan",
      passed: true,
      detail: "no src/ directories found",
      durationMs: Date.now() - started,
    }
  }

  const patterns = [
    { label: ".unwrap()", ast: "$VALUE.unwrap()", regex: "\\.unwrap\\s*\\(" },
    { label: ".expect()", ast: "$VALUE.expect($MSG)", regex: "\\.expect\\s*\\(" },
    { label: "panic!()", ast: "panic!($$$ARGS)", regex: "\\bpanic!\\s*\\(" },
    { label: "todo!()", ast: "todo!($$$ARGS)", regex: "\\btodo!\\s*\\(" },
    { label: "unimplemented!()", ast: "unimplemented!($$$ARGS)", regex: "\\bunimplemented!\\s*\\(" },
  ]

  const relSrcDirs = srcDirs.map((d) => relative(dir, d).replace(/\\/g, "/"))
  const hits: string[] = []

  // Probe ast-grep availability once
  const probe = await runCmd("ast-grep", ["--version"], dir, 10_000)
  const useAstGrep = probe.code === 0

  if (useAstGrep) {
    for (const pat of patterns) {
      const res = await runCmd(
        "ast-grep",
        ["run", "-p", pat.ast, "-l", "rust", "--json=compact", "--", ...relSrcDirs],
        dir,
        30_000
      )
      if (res.code <= 1 && res.stdout.trim()) {
        try {
          const parsed = JSON.parse(res.stdout.trim())
          if (Array.isArray(parsed)) {
            for (const m of parsed) {
              const file = m?.file ?? "?"
              const line = Number(m?.range?.start?.line ?? 0) + 1
              const snippet = String(m?.text ?? "").split("\n")[0].trim()
              hits.push(`${file}:${line} [${pat.label}]: ${snippet.slice(0, 120)}`)
            }
          }
        } catch {
          /* ignore unparseable */
        }
      }
    }
  } else {
    // Fallback to rg if ast-grep is unavailable
    for (const pat of patterns) {
      const res = await runCmd(
        "rg",
        ["-n", "--no-heading", "-g", "*.rs", pat.regex, ...relSrcDirs],
        dir,
        30_000
      )
      if (res.code === 0 && res.stdout.trim()) {
        for (const l of res.stdout.trim().split(/\r?\n/)) {
          hits.push(`[${pat.label}] ${l}`)
        }
      }
    }
  }

  const durationMs = Date.now() - started
  if (hits.length > 0) {
    return {
      name: "production safety scan",
      passed: false,
      detail: `${hits.length} anti-pattern hit(s) in src/`,
      durationMs,
      errorOutput: hits.slice(0, 25).join("\n") + (hits.length > 25 ? `\n... (${hits.length - 25} more)` : ""),
    }
  }

  return {
    name: "production safety scan",
    passed: true,
    detail: `0 hits in ${relSrcDirs.join(", ")} (${useAstGrep ? "ast-grep" : "rg"})`,
    durationMs,
  }
}

function parseNextestCounts(output: string): string {
  const m = output.match(/Summary\s+\[[^\]]+\]\s+(\d+\s+tests?\s+run:[^\r\n]+)/)
  if (m && m[1]) return m[1].trim()
  return "completed"
}

async function gitShortHead(dir: string): Promise<string> {
  try {
    const res = await runCmdSync("git", ["rev-parse", "--short", "HEAD"], dir)
    if (res.code === 0) return res.stdout.trim()
    return "unknown"
  } catch {
    return "unknown"
  }
}

async function gitStatusDirty(dir: string): Promise<string> {
  try {
    const res = await runCmdSync("git", ["status", "-s"], dir)
    if (res.code !== 0) return "(git status unavailable)"
    const lines = res.stdout.trim().split(/\r?\n/).filter(Boolean)
    if (lines.length === 0) return "(clean)"
    return `${lines.length} modified file(s)`
  } catch {
    return "(git status unavailable)"
  }
}

async function runCmdSync(cmd: string, args: string[], cwd: string): Promise<{ code: number; stdout: string; stderr: string }> {
  // Git inspection is still a subprocess: route it through the isolation runner.
  const result = await runIsolated({ command: cmd, args, cwd, timeoutMs: 10_000, env: cleanEnv() })
  return { code: result.code, stdout: result.stdout, stderr: result.stderr }
}

function parseDenySummary(stdout: string, stderr: string): string {
  const combined = `${stdout}\n${stderr}`
  const okLines = combined
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => /\badvisories\s+ok\b|\bbans\s+ok\b|\blicenses\s+ok\b|\bsources\s+ok\b/i.test(l))
  if (okLines.length > 0) return okLines[okLines.length - 1]
  return "all checks ok"
}

function conciseDenyError(stdout: string, stderr: string, maxLines = 25): string {
  const combined = `${stderr.trim()}\n${stdout.trim()}`.trim()
  if (!combined) return "(no output)"
  const lines = combined.split(/\r?\n/)
  const firstErrIdx = lines.findIndex((l) => /^error(\[|:)/i.test(l.trim()))
  if (firstErrIdx >= 0) {
    const slice = lines.slice(firstErrIdx, firstErrIdx + maxLines)
    const remaining = lines.length - (firstErrIdx + slice.length)
    return remaining > 0 ? `${slice.join("\n")}\n... (${remaining} more lines)` : slice.join("\n")
  }
  return conciseError(stdout, stderr, maxLines)
}

export async function runWorkspaceVerify(
  targetDir: string,
  rawArgs = ""
): Promise<{ report: string; passed: boolean }> {
  const dir = assertSafeTargetDir(targetDir)
  if (!existsSync(join(dir, "Cargo.toml"))) {
    throw new Error(`No Cargo.toml found in ${dir}. oc-verify requires a Rust workspace or package.`)
  }
  const stateDir = join(dir, ".opencode", "state")
  mkdirSync(stateDir, { recursive: true })
  return withWorkerRegistryLock(join(stateDir, "workspace-verify.lock"), () =>
    runWorkspaceVerifyUnlocked(dir, rawArgs),
  )
}

async function runWorkspaceVerifyUnlocked(
  targetDir: string,
  rawArgs = ""
): Promise<{ report: string; passed: boolean }> {
  const tokens = rawArgs.trim().split(/\s+/).filter(Boolean)
  let offline = false
  let failFast = false
  let repeat = 1
  const packages: string[] = []
  const usage = "Usage: oc-verify [--offline] [--fail-fast] [--repeat <N>] [--package <NAME> ...]"
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i]
    if (tok === "-h" || tok === "--help" || tok === "help") {
      return {
        passed: true,
        report: `${usage}\nRun sequential verification gates on a Rust workspace.`,
      }
    } else if (tok === "--offline") {
      offline = true
    } else if (tok === "--fail-fast") {
      failFast = true
    } else if (tok === "--repeat" || tok.startsWith("--repeat=")) {
      const rawVal = tok === "--repeat" ? tokens[++i] : tok.slice("--repeat=".length)
      if (!rawVal || !/^[1-9]\d*$/.test(rawVal)) {
        throw new Error(`Invalid --repeat value '${rawVal ?? ""}'. ${usage}`)
      }
      repeat = Number.parseInt(rawVal, 10)
    } else if (tok === "--package" || tok.startsWith("--package=")) {
      const rawVal = tok === "--package" ? tokens[++i] : tok.slice("--package=".length)
      if (!rawVal || rawVal.startsWith("-")) throw new Error("Invalid --package value. " + usage)
      packages.push(rawVal)
    } else {
      throw new Error("Unknown option '" + tok + "'. " + usage)
    }
  }

  const dir = assertSafeTargetDir(targetDir)
  const cargoTomlPath = join(dir, "Cargo.toml")
  if (!existsSync(cargoTomlPath)) {
    throw new Error(`No Cargo.toml found in ${dir}. oc-verify requires a Rust workspace or package.`)
  }

  const rootCargoContent = readFileSync(cargoTomlPath, "utf8")
  const dioxusPkgs = detectDioxusPackages(dir, rootCargoContent)
  const cargoExtra = offline ? ["--locked", "--offline"] : ["--locked"]
  const scopeArgs = packages.length ? packages.flatMap((pkg) => ["--package", pkg]) : ["--workspace"]
  const scopeLabel = packages.length ? packages.join(", ") : "workspace"
  const gates: GateResult[] = []
  let aborted = false

  const gateFailed = (g: GateResult) => {
    if (!g.passed && failFast) aborted = true
  }
  const skipped = (name: string) => gates.push({
    name, passed: false, detail: "skipped (fail-fast)",
    durationMs: 0, errorOutput: "skipped because an earlier gate failed",
  })

  // Gate 1: cargo fmt --all -- --check
  {
    const fmtScope = packages.length ? scopeArgs : ["--all"]
    const fmtName = packages.length ? "cargo fmt --package " + packages.join(", ") + " -- --check" : "cargo fmt --all -- --check"
    const res = await runCmd("cargo", ["fmt", ...fmtScope, "--", "--check"], dir, 60_000)
    gates.push({
      name: fmtName,
      passed: res.code === 0,
      detail: res.code === 0 ? "clean" : `exit ${res.code}`,
      durationMs: res.durationMs,
      errorOutput: res.code === 0 ? undefined : conciseError(res.stdout, res.stderr),
    })
  }
  gateFailed(gates[gates.length - 1])

  // Gate 2: Dioxus checks if Dioxus is present (skip on fail-fast)
  if (aborted && dioxusPkgs.length > 0) {
    gates.push({ name: "dx fmt --check / dx check", passed: false, detail: "skipped (fail-fast)", durationMs: 0, errorOutput: "skipped due to earlier gate failure" })
  } else {
    for (const pkg of dioxusPkgs.filter((name) => !packages.length || packages.includes(name))) {
      const dxFlags = offline ? ["--package", pkg, "--locked", "--offline"] : ["--package", pkg, "--locked"]
      const fmtRes = await runCmd("dx", ["fmt", "--check", ...dxFlags], dir, 60_000)
      gates.push({
        name: `dx fmt --check (${pkg})`,
        passed: fmtRes.code === 0,
        detail: fmtRes.code === 0 ? "clean" : `exit ${fmtRes.code}`,
        durationMs: fmtRes.durationMs,
        errorOutput: fmtRes.code === 0 ? undefined : conciseError(fmtRes.stdout, fmtRes.stderr),
      })
      gateFailed(gates[gates.length - 1])
      if (aborted) break

      const chkRes = await runCmd("dx", ["check", ...dxFlags], dir, 180_000)
      gates.push({
        name: `dx check (${pkg})`,
        passed: chkRes.code === 0,
        detail: chkRes.code === 0 ? "clean" : `exit ${chkRes.code}`,
        durationMs: chkRes.durationMs,
        errorOutput: chkRes.code === 0 ? undefined : conciseError(chkRes.stdout, chkRes.stderr),
      })
      gateFailed(gates[gates.length - 1])
      if (aborted) break
    }
  }

  // Gate 3: production Clippy.
  if (aborted) skipped("cargo clippy (lib/bins)")
  else {
    const res = await runCmd(
      "cargo",
      ["clippy", ...scopeArgs, "--lib", "--bins", ...cargoExtra, "--", "-D", "warnings"],
      dir, 240_000
    )
    gates.push({
      name: "cargo clippy (lib/bins)", passed: res.code === 0,
      detail: res.code === 0 ? "0 warnings" : "exit " + res.code,
      durationMs: res.durationMs,
      errorOutput: res.code === 0 ? undefined : conciseError(res.stdout, res.stderr),
    })
    gateFailed(gates[gates.length - 1])
  }

  // Gate 4: test-target Clippy.
  if (aborted) skipped("cargo clippy (tests)")
  else {
    const res = await runCmd(
      "cargo",
      ["clippy", ...scopeArgs, "--tests", ...cargoExtra, "--", "-D", "warnings"],
      dir, 240_000
    )
    gates.push({
      name: "cargo clippy (tests)", passed: res.code === 0,
      detail: res.code === 0 ? "0 warnings" : "exit " + res.code,
      durationMs: res.durationMs,
      errorOutput: res.code === 0 ? undefined : conciseError(res.stdout, res.stderr),
    })
    gateFailed(gates[gates.length - 1])
  }

  // Gate 5: cargo nextest run --workspace --locked [--offline] (repeat N times)
  if (aborted) {
    gates.push({ name: "cargo nextest run", passed: false, detail: "skipped (fail-fast)", durationMs: 0, errorOutput: "skipped due to earlier gate failure" })
  } else {
    for (let runIdx = 1; runIdx <= repeat; runIdx++) {
      const res = await runCmd(
        "cargo",
        ["nextest", "run", ...scopeArgs, ...cargoExtra],
        dir,
        300_000
      )
      const summary = parseNextestCounts(`${res.stdout}\n${res.stderr}`)
      gates.push({
        name: repeat === 1 ? "cargo nextest run" : `cargo nextest run (${runIdx}/${repeat})`,
        passed: res.code === 0,
        detail: res.code === 0 ? summary : `exit ${res.code} (${summary})`,
        durationMs: res.durationMs,
        errorOutput: res.code === 0 ? undefined : conciseError(res.stdout, res.stderr, 35),
      })
      gateFailed(gates[gates.length - 1])
      if (aborted) break
    }
  }

  // Gate 6: cargo deny --config "$PWD/deny.toml" --locked [--offline] check all (if deny.toml exists)
  const denyTomlPath = join(dir, "deny.toml")
  if (aborted && existsSync(denyTomlPath)) {
    gates.push({ name: "cargo deny check all", passed: false, detail: "skipped (fail-fast)", durationMs: 0, errorOutput: "skipped due to earlier gate failure" })
  } else if (existsSync(denyTomlPath)) {
    const res = await runCmd(
      "cargo",
      ["deny", "--config", denyTomlPath, ...cargoExtra, "check", "all"],
      dir,
      180_000
    )
    gates.push({
      name: "cargo deny check all",
      passed: res.code === 0,
      detail: res.code === 0 ? parseDenySummary(res.stdout, res.stderr) : `exit ${res.code}`,
      durationMs: res.durationMs,
      errorOutput: res.code === 0 ? undefined : conciseDenyError(res.stdout, res.stderr, 30),
    })
  }

  // Static gates also honor fail-fast.
  if (aborted) skipped("500-line ratchet")
  else {
    gates.push(await run500LineRatchet(dir))
    gateFailed(gates[gates.length - 1])
  }
  if (aborted) skipped("production safety scan")
  else gates.push(await runProductionSafetyScan(dir))

  const allPassed = gates.every((g) => g.passed)
  const totalMs = gates.reduce((acc, g) => acc + g.durationMs, 0)
  const modeFlags: string[] = []
  if (offline) modeFlags.push("--offline")
  if (repeat > 1) modeFlags.push(`--repeat ${repeat}`)
  const modeTag = modeFlags.length > 0 ? ` (${modeFlags.join(" ")})` : ""

  const lines: string[] = [
    `# Workspace Verification: ${allPassed ? "PASS" : "FAIL"}${modeTag}`,
    `- Project: \`${basename(dir)}\` (\`${dir}\`)`,
    "- Compile/test scope: " + scopeLabel,
    `- Total runtime: ${fmtSec(totalMs)}`,
    `- Commit: ${await gitShortHead(dir)}`,
    `- Status: ${await gitStatusDirty(dir)}`,
    ...gates.map(
      (g) => `- [${g.passed ? "PASS" : "FAIL"}] **${g.name}**: ${g.detail} (${fmtSec(g.durationMs)})`
    ),
  ]

  const failedGates = gates.filter((g) => !g.passed && g.errorOutput)
  if (failedGates.length > 0) {
    lines.push("", "## Failure Details")
    for (const fg of failedGates) {
      lines.push(`### ${fg.name}`, "```text", fg.errorOutput!, "```")
    }
  }

  const report = lines.join("\n") + "\n"
  const stateDir = join(dir, ".opencode", "state")
  mkdirSync(stateDir, { recursive: true })
  writeFileSync(join(stateDir, "last-verify.txt"), report, "utf8")

  return { report: report.trimEnd(), passed: allPassed }
}

if (import.meta.main) {
  const args = process.argv.slice(2).join(" ")
  runWorkspaceVerify(process.cwd(), args)
    .then(({ report, passed }) => {
      console.log(report)
      if (!passed) process.exit(1)
    })
    .catch((err) => {
      console.error(err instanceof Error ? err.message : String(err))
      process.exit(1)
    })
}
