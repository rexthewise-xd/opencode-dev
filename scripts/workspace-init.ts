#!/usr/bin/env bun
/**
 * Deterministic, zero-LLM-token workspace initializer for OpenCode v2.
 *
 * Works both inside OpenCode via `/init` (via plugins/workspace-init.ts)
 * and from the terminal via `oc-init`.
 *
 * Mode A (no args): Existing project initialization (strictly additive).
 * Mode B (<app|game|hybrid|lib> [name]): Fresh workspace scaffold.
 */

delete process.env.ARGV0

import { runIsolated } from "../lib/os-isolation-runner"
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs"
import { basename, join, resolve } from "node:path"
import { runWorkspaceMap } from "./workspace-map.ts"

const STACK_TOML_PATH = "/home/rex/Code/STACK.toml"
const TEMPLATES_DIR = "/home/rex/.config/opencode-dev/templates"
const CBM_CANDIDATES = [
  "/home/rex/.local/bin/codebase-memory-mcp",
  "/home/rex/.cache/.bun/bin/codebase-memory-mcp",
  "/home/rex/.local/share/cargo/bin/codebase-memory-mcp",
  "/usr/local/bin/codebase-memory-mcp",
]
const LOCKDOC_CANDIDATES = [
  "/home/rex/.local/share/cargo/bin/lockdoc",
  "/home/rex/.local/bin/lockdoc",
  "/home/rex/.cargo/bin/lockdoc",
  "/usr/local/bin/lockdoc",
]

function resolveBin(name: string, candidates: string[]): string | null {
  for (const p of candidates) {
    if (existsSync(p)) return p
  }
  const pathDirs = (process.env.PATH ?? "").split(":").filter(Boolean)
  for (const d of pathDirs) {
    const p = join(d, name)
    if (existsSync(p)) return p
  }
  return null
}

const FORBIDDEN_DIRS = new Set([
  "/",
  "/home",
  "/home/rex",
  "/home/rex/Code",
  "/home/rex/.config",
  "/home/rex/.config/opencode-dev",
])

type Archetype = "app" | "game" | "hybrid" | "lib"

interface StackConfig {
  channel: string
  rustVersion: string
  rustEdition: string
  cargoResolver: string
  dioxus: string
  bevy: string
  thiserror: string
}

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
  timeoutMs = 120_000,
  allowNetwork = false,
  readOnlyPaths: string[] = []
): Promise<ExecResult> {
  // Every command here is project-controlled (git, cargo, formatters), so it
  // runs inside the OS-isolation boundary; the runner fails closed.
  return runIsolated({ command: cmd, args, cwd, timeoutMs, env: cleanEnv(), allowNetwork, readOnlyPaths }).then((result) => ({
    code: result.code,
    stdout: result.stdout,
    stderr: result.stderr,
  }))
}

function parseStackToml(): StackConfig {
  const fallback: StackConfig = {
    channel: "1.100.0",
    rustVersion: "1.100",
    rustEdition: "2024",
    cargoResolver: "3",
    dioxus: "0.7.10",
    bevy: "0.20.1",
    thiserror: "2.0.21",
  }

  if (!existsSync(STACK_TOML_PATH)) return fallback

  try {
    const content = readFileSync(STACK_TOML_PATH, "utf8")
    const getVal = (key: string): string | undefined => {
      const m = content.match(new RegExp(`^\\s*${key}\\s*=\\s*"([^"]+)"`, "m"))
      return m?.[1]
    }
    const channel = getVal("channel") ?? fallback.channel
    const parts = channel.split(".")
    const rustVersion = parts.length >= 2 ? `${parts[0]}.${parts[1]}` : fallback.rustVersion
    return {
      channel,
      rustVersion,
      rustEdition: getVal("rust_edition") ?? fallback.rustEdition,
      cargoResolver: getVal("cargo_resolver") ?? fallback.cargoResolver,
      dioxus: getVal("dioxus") ?? fallback.dioxus,
      bevy: getVal("bevy") ?? fallback.bevy,
      thiserror: getVal("thiserror") ?? fallback.thiserror,
    }
  } catch {
    return fallback
  }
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
      `Refusing to run workspace-init inside protected/parent directory: ${real}\n` +
        `Please cd into a specific project directory (e.g. ~/Code/<project>) before running /init or oc-init.`
    )
  }
  return real
}

function usageText(): string {
  return [
    "Usage:",
    "  /init                       Initialize an existing Rust workspace (strictly additive)",
    "  /init <archetype> [name]    Scaffold a new workspace in an empty or .git-only directory",
    "",
    "Archetypes:",
    "  lib     Pure Rust library workspace (crates/<name>)",
    "  app     Dioxus desktop application (crates/<name>_core + crates/<name>_app)",
    "  game    Bevy simulation/game (crates/<name>_core + crates/<name>_game)",
    "  hybrid  Decoupled Bevy + Dioxus (crates/<name>_core + _game + _launcher)",
  ].join("\n")
}

function sanitizeSnakeName(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .replace(/_+/g, "_")
}

function templateDirFor(arch: Archetype): string {
  switch (arch) {
    case "app":
      return join(TEMPLATES_DIR, "dioxus-app")
    case "game":
      return join(TEMPLATES_DIR, "bevy-game")
    case "hybrid":
      return join(TEMPLATES_DIR, "hybrid-bevy-dioxus")
    case "lib":
      return join(TEMPLATES_DIR, "rust-workspace")
  }
}

function buildLibAgentsMd(crates: string[]): string {
  const crateList = crates.length ? crates.map((c) => `\`${c}\``).join(", ") : "workspace crates"
  const pkgFlags = crates.length === 1 ? `-p ${crates[0]}` : "--workspace"
  return `# Rust Library Project Rules

1. **Stack & Domain Scope**:
   - Pure Rust library workspace (${crateList}). Standard library first.
   - Domain logic in \`src/\`. Return typed errors via \`thiserror\`.

2. **Minimal-Dependency Invariant**:
   - Exhaust Rust \`std\` before proposing any external crate.
   - Adding or modifying dependencies requires escalation to user / Root. Neither Builder nor Coder may edit \`Cargo.toml\` or \`Cargo.lock\`.

3. **Separate Test Files & TDD Discipline**:
   - Tests reside in \`tests/**\` or \`*_tests.rs\`, never inline in production modules.
   - Zero \`.unwrap()\`, \`.expect()\`, or \`panic!\` in production code.

4. **Target Platforms & Scoping**:
   - Supported: Linux (\`x86_64-unknown-linux-gnu\`), Windows (\`x86_64-pc-windows-msvc\`), Android (\`aarch64\`, \`armv7\`, \`x86_64\`).
   - macOS, iOS, Apple SDKs, Metal, and Apple \`cfg\` branches are forbidden.

5. **Verification Workflow**:
   - Per-slice: \`cargo fmt --all -- --check\`, \`cargo clippy ${pkgFlags} --all-targets --locked -- -D warnings\`, \`cargo nextest run ${pkgFlags} --locked\`, \`cargo workspace-lints\`, \`cargo hack check --each-feature --locked\`.
   - Cross-target: \`cargo xwin check ${pkgFlags} --locked\` (Windows), \`cargo ndk check ${pkgFlags} --locked\` (Android).
`
}

function generateAgentsMd(arch: Archetype, crates: string[]): string {
  if (arch === "lib") {
    return buildLibAgentsMd(crates)
  }
  const tplPath = join(templateDirFor(arch), "AGENTS.md")
  let base = existsSync(tplPath) ? readFileSync(tplPath, "utf8") : buildLibAgentsMd(crates)
  if (crates.length > 0) {
    const pkgCmds = crates.map((c) => `cargo test -p ${c} --locked`).join(" && ")
    base = base.trimEnd() + `\n\n## Detected Workspace Crates\n- Crates: ${crates.map((c) => `\`${c}\``).join(", ")}\n- Scoped Test Command: \`${pkgCmds}\`\n`
  }
  return base
}

function ensureGitignore(dir: string): "created" | "updated" | "unchanged" {
  const targetPath = join(dir, ".gitignore")
  const tplPath = join(TEMPLATES_DIR, "rust-workspace", ".gitignore")
  const defaultContent = existsSync(tplPath)
    ? readFileSync(tplPath, "utf8")
    : "/target\n.codebase-memory/\n.dx/\n.opencode/state/\n"

  if (!existsSync(targetPath)) {
    writeFileSync(targetPath, defaultContent, "utf8")
    return "created"
  }

  const existing = readFileSync(targetPath, "utf8")
  const lines = existing.split(/\r?\n/).map((l) => l.trim())
  const needed: string[] = []

  if (!lines.some((l) => l === ".opencode/state/" || l === ".opencode/state" || l === ".opencode/")) {
    needed.push(".opencode/state/")
  }
  if (!lines.some((l) => l === "/target" || l === "target" || l === "target/")) {
    needed.push("/target")
  }

  if (needed.length === 0) return "unchanged"

  const prefix = existing.endsWith("\n") || existing.length === 0 ? "" : "\n"
  writeFileSync(targetPath, `${existing}${prefix}${needed.join("\n")}\n`, "utf8")
  return "updated"
}

async function indexCodebaseMemory(dir: string): Promise<{ ok: boolean; detail: string }> {
  const cbmBin = resolveBin("codebase-memory-mcp", CBM_CANDIDATES)
  if (!cbmBin) {
    return { ok: false, detail: `codebase-memory-mcp binary not found in standard paths or PATH` }
  }
  const res = await runCmd(cbmBin, ["cli", "--quiet", "index_repository", "--repo-path", dir], dir, 120_000, false, [cbmBin])
  if (res.code !== 0) {
    return { ok: false, detail: (res.stderr || res.stdout || res.error || "unknown error").trim() }
  }
  return { ok: true, detail: "indexed" }
}

async function warmLockdoc(dir: string): Promise<{ ok: boolean; detail: string }> {
  if (!existsSync(join(dir, "Cargo.lock"))) {
    return { ok: false, detail: "skipped (no Cargo.lock)" }
  }
  const lockdocBin = resolveBin("lockdoc", LOCKDOC_CANDIDATES)
  if (!lockdocBin) {
    return { ok: false, detail: `lockdoc binary not found in standard paths or PATH` }
  }
  const res = await runCmd(lockdocBin, ["-C", dir, "deps"], dir, 180_000, false, [lockdocBin])
  if (res.code !== 0) {
    return { ok: false, detail: (res.stderr || res.stdout || res.error || "unknown error").trim() }
  }
  return { ok: true, detail: "warmed" }
}

async function runModeAExisting(dir: string): Promise<string> {
  const entries = readdirSync(dir)
  if (entries.length === 0 || (entries.length === 1 && entries[0] === ".git")) {
    return "Directory is empty. Run `/init app | game | hybrid | lib [name]` (or `oc-init <archetype> [name]`) to scaffold a new workspace."
  }

  const cargoTomlPath = join(dir, "Cargo.toml")
  if (!existsSync(cargoTomlPath)) {
    throw new Error(
      `No Cargo.toml found in ${dir}. Existing-project mode requires a Rust package or Cargo workspace.`
    )
  }

  const cargoContent = readFileSync(cargoTomlPath, "utf8")
  let metadata: any = null
  const metaRes = await runCmd("cargo", ["metadata", "--no-deps", "--format-version", "1"], dir, 60_000)
  if (metaRes.code === 0 && metaRes.stdout.trim()) {
    try {
      metadata = JSON.parse(metaRes.stdout)
    } catch {
      metadata = null
    }
  }

  const crateNames: string[] = []
  const depNames = new Set<string>()
  let allEdition2024 = true

  if (metadata && Array.isArray(metadata.packages)) {
    const memberIds = new Set(Array.isArray(metadata.workspace_members) ? metadata.workspace_members : [])
    for (const pkg of metadata.packages) {
      if (memberIds.size === 0 || memberIds.has(pkg.id)) {
        if (pkg.name) crateNames.push(String(pkg.name))
        if (pkg.edition && String(pkg.edition) !== "2024") {
          allEdition2024 = false
        }
        for (const dep of pkg.dependencies ?? []) {
          if (dep?.name) depNames.add(String(dep.name))
        }
      }
    }
  }

  // Fallback parse from Cargo.toml if metadata didn't catch workspace deps
  if (/^\s*bevy\s*=/m.test(cargoContent)) depNames.add("bevy")
  if (/^\s*dioxus\s*=/m.test(cargoContent)) depNames.add("dioxus")

  const hasBevy = depNames.has("bevy")
  const hasDioxus = depNames.has("dioxus")
  const stack: Archetype =
    hasBevy && hasDioxus ? "hybrid" : hasBevy ? "game" : hasDioxus ? "app" : "lib"

  const actions: string[] = []

  // 1. .gitignore
  const giStatus = ensureGitignore(dir)
  actions.push(`.gitignore: ${giStatus}`)

  // 2. .cbmignore
  const cbmDest = join(dir, ".cbmignore")
  const cbmTpl = join(TEMPLATES_DIR, "rust-workspace", ".cbmignore")
  if (!existsSync(cbmDest)) {
    if (existsSync(cbmTpl)) {
      copyFileSync(cbmTpl, cbmDest)
    } else {
      writeFileSync(cbmDest, "target/\n.dx/\n.codebase-memory/\nandroid/**/build/\ndist/\n.git/\n", "utf8")
    }
    actions.push(".cbmignore: created")
  } else {
    actions.push(".cbmignore: kept existing")
  }

  // 3. AGENTS.md
  const agentsDest = join(dir, "AGENTS.md")
  if (!existsSync(agentsDest)) {
    writeFileSync(agentsDest, generateAgentsMd(stack, crateNames), "utf8")
    actions.push(`AGENTS.md: generated (${stack})`)
  } else {
    actions.push("AGENTS.md: kept existing")
  }

  // 4. Project-local opencode.json (only for game or hybrid if absent)
  const ocDest = join(dir, "opencode.json")
  let addedLocalOpencode = false
  if ((stack === "game" || stack === "hybrid") && !existsSync(ocDest)) {
    const ocTpl = join(templateDirFor(stack), "opencode.json")
    if (existsSync(ocTpl)) {
      copyFileSync(ocTpl, ocDest)
      addedLocalOpencode = true
      actions.push("opencode.json: created (scoped bevy_brp_mcp)")
    }
  } else if (existsSync(ocDest)) {
    actions.push("opencode.json: kept existing")
  }

  // 5. Index, warm, and generate REPO_MAP.md
  const cbmRes = await indexCodebaseMemory(dir)
  const lockdocRes = await warmLockdoc(dir)
  let repoMapStatus = "skipped"
  try {
    repoMapStatus = await runWorkspaceMap(dir)
  } catch (err) {
    repoMapStatus = `WARN (${err instanceof Error ? err.message : String(err)})`
  }

  // 6. Read-only harness readiness audit
  const gaps: string[] = []
  if (!existsSync(join(dir, "Cargo.lock"))) {
    gaps.push("Missing Cargo.lock (run `cargo generate-lockfile` via root)")
  }
  if (!allEdition2024 || (!metadata && !/edition\s*=\s*"2024"/.test(cargoContent))) {
    gaps.push("Rust edition is not 2024 across all workspace crates")
  }
  if (!/\[workspace\.lints/m.test(cargoContent) && !/\[lints/m.test(cargoContent)) {
    gaps.push("Missing [workspace.lints] / [lints] guardrails in Cargo.toml")
  }
  if (!existsSync(join(dir, "rustfmt.toml"))) {
    gaps.push("Missing rustfmt.toml (`edition = \"2024\"`)")
  }
  if (!existsSync(join(dir, "clippy.toml"))) {
    gaps.push("Missing clippy.toml (`allow-unwrap-in-tests = true`)")
  }

  const lines: string[] = [
    `# Workspace Init (Existing Project: ${basename(dir)})`,
    `- Detected stack: **${stack}**`,
    `- Crates: ${crateNames.length ? crateNames.join(", ") : "(root package)"}`,
    "",
    "## Plumbing Applied (Additive Only)",
    ...actions.map((a) => `- ${a}`),
    "",
    "## Indexing & Documentation",
    `- codebase-memory: ${cbmRes.ok ? "OK (indexed)" : `WARN (${cbmRes.detail})`}`,
    `- lockdoc deps: ${lockdocRes.ok ? "OK (warmed)" : lockdocRes.detail}`,
    `- repo map: ${repoMapStatus}`,
  ]

  if (gaps.length > 0) {
    lines.push("", "## Readiness Audit Gaps (Read-Only Check)")
    for (const g of gaps) lines.push(`- [ ] ${g}`)
    lines.push("", "Switch to `root` only if you want these manifest/config gaps upgraded.")
  } else {
    lines.push("", "## Readiness Audit: PASS (All harness requirements met)")
  }

  if (addedLocalOpencode) {
    lines.push("", "Note: Project-local `opencode.json` (`bevy_brp_mcp`) was added; reload/reopen OpenCode to activate project MCP config.")
  }

  return lines.join("\n")
}

function writeFileEnsureDir(filePath: string, content: string): void {
  mkdirSync(resolve(filePath, ".."), { recursive: true })
  writeFileSync(filePath, content, "utf8")
}

function scaffoldLib(dir: string, name: string, stack: StackConfig): string[] {
  const rootCargo = `[workspace]
members = ["crates/${name}"]
resolver = "${stack.cargoResolver}"

[workspace.package]
edition = "${stack.rustEdition}"
rust-version = "${stack.rustVersion}"

[workspace.lints.rust]
unsafe_code = "forbid"

[workspace.lints.clippy]
pedantic = { level = "warn", priority = -1 }
unwrap_used = "deny"
expect_used = "deny"

[workspace.dependencies]
thiserror = "${stack.thiserror}"
`
  writeFileEnsureDir(join(dir, "Cargo.toml"), rootCargo)

  const crateCargo = `[package]
name = "${name}"
version = "0.1.0"
edition.workspace = true
rust-version.workspace = true

[lints]
workspace = true

[dependencies]
thiserror = { workspace = true }
`
  writeFileEnsureDir(join(dir, "crates", name, "Cargo.toml"), crateCargo)

  const libRs = `//! Core domain library for \`${name}\`.

use thiserror::Error;

/// Domain errors returned by \`${name}\`.
#[derive(Debug, Error, PartialEq, Eq)]
pub enum DomainError {
    /// Raised when an input value is empty.
    #[error("input must not be empty")]
    EmptyInput,
}

/// Validates a non-empty label.
///
/// # Errors
/// Returns \`DomainError::EmptyInput\` if the trimmed input is empty.
pub fn validate_label(input: &str) -> Result<&str, DomainError> {
    let trimmed = input.trim();
    if trimmed.is_empty() {
        return Err(DomainError::EmptyInput);
    }
    Ok(trimmed)
}
`
  writeFileEnsureDir(join(dir, "crates", name, "src", "lib.rs"), libRs)

  const testRs = `use ${name}::{DomainError, validate_label};

#[test]
fn test_validate_label_accepts_non_empty() {
    assert_eq!(validate_label("  hello  "), Ok("hello"));
}

#[test]
fn test_validate_label_rejects_empty() {
    assert_eq!(validate_label("   "), Err(DomainError::EmptyInput));
}
`
  writeFileEnsureDir(join(dir, "crates", name, "tests", `${name}_tests.rs`), testRs)

  return [name]
}

function scaffoldCoreCrate(dir: string, coreName: string): void {
  const crateCargo = `[package]
name = "${coreName}"
version = "0.1.0"
edition.workspace = true
rust-version.workspace = true

[lints]
workspace = true

[dependencies]
thiserror = { workspace = true }
`
  writeFileEnsureDir(join(dir, "crates", coreName, "Cargo.toml"), crateCargo)

  const libRs = `//! Shared framework-free domain crate \`${coreName}\`.

use thiserror::Error;

/// Domain errors for \`${coreName}\`.
#[derive(Debug, Error, PartialEq, Eq)]
pub enum CoreError {
    /// Raised when an invalid state transition is requested.
    #[error("invalid state transition: {reason}")]
    InvalidTransition {
        /// Reason for failure.
        reason: &'static str,
    },
}

/// Domain greeting helper.
#[must_use]
pub fn greeting() -> &'static str {
    "ready"
}
`
  writeFileEnsureDir(join(dir, "crates", coreName, "src", "lib.rs"), libRs)

  const testRs = `use ${coreName}::{CoreError, greeting};

#[test]
fn test_greeting_returns_ready() {
    assert_eq!(greeting(), "ready");
}

#[test]
fn test_error_displays_reason() {
    let err = CoreError::InvalidTransition { reason: "test" };
    assert!(err.to_string().contains("test"));
}
`
  writeFileEnsureDir(join(dir, "crates", coreName, "tests", "core_tests.rs"), testRs)
}

function scaffoldDioxusCrate(dir: string, crateName: string, coreName: string): void {
  const crateCargo = `[package]
name = "${crateName}"
version = "0.1.0"
edition.workspace = true
rust-version.workspace = true

[lints]
workspace = true

[features]
default = ["desktop"]
desktop = ["dioxus/desktop"]

[dependencies]
${coreName} = { workspace = true }
dioxus = { workspace = true }

[dev-dependencies]
dioxus-ssr = { workspace = true }
`
  writeFileEnsureDir(join(dir, "crates", crateName, "Cargo.toml"), crateCargo)

  const dioxusToml = `[application]
name = "${crateName}"
default_platform = "desktop"
out_dir = "dist"
asset_dir = "assets"
`
  writeFileEnsureDir(join(dir, "crates", crateName, "Dioxus.toml"), dioxusToml)

  const libRs = `//! Dioxus UI crate \`${crateName}\`.

use ${coreName}::greeting;
use dioxus::prelude::*;

/// Root Dioxus component.
#[component]
pub fn App() -> Element {
    let status = greeting();
    rsx! {
        main {
            h1 { "${crateName}" }
            p { "Status: {status}" }
        }
    }
}
`
  writeFileEnsureDir(join(dir, "crates", crateName, "src", "lib.rs"), libRs)

  const mainRs = `//! Desktop application entrypoint for \`${crateName}\`.

#[cfg(feature = "desktop")]
fn main() {
    dioxus::launch(${crateName}::App);
}

#[cfg(not(feature = "desktop"))]
fn main() {}
`
  writeFileEnsureDir(join(dir, "crates", crateName, "src", "main.rs"), mainRs)

  const testRs = `use dioxus::prelude::{VirtualDom, dioxus_core::Element};
use ${crateName}::App;

#[test]
fn test_app_renders_status() {
    fn root() -> Element {
        App()
    }
    let mut dom = VirtualDom::new(root);
    dom.rebuild_in_place();
    let html = dioxus_ssr::render(&dom);
    assert!(html.contains("Status: ready"));
}
`
  writeFileEnsureDir(join(dir, "crates", crateName, "tests", "app_tests.rs"), testRs)
}

function scaffoldBevyCrate(dir: string, gameName: string, coreName: string, includeMain: boolean): void {
  const crateCargo = `[package]
name = "${gameName}"
version = "0.1.0"
edition.workspace = true
rust-version.workspace = true

[lints]
workspace = true

[features]
default = []
brp = ["bevy/bevy_remote"]
dev = ["brp", "bevy/dynamic_linking"]

[dependencies]
${coreName} = { workspace = true }
bevy = { workspace = true, default-features = false }
`
  writeFileEnsureDir(join(dir, "crates", gameName, "Cargo.toml"), crateCargo)

  const libRs = `//! Bevy simulation/game plugin \`${gameName}\`.

use ${coreName}::greeting;
use bevy::prelude::*;

/// Resource tracking game initialization status.
#[derive(Resource, Debug, Clone, Copy, PartialEq, Eq)]
pub struct SimulationStatus {
    /// Static readiness label.
    pub label: &'static str,
}

/// Primary simulation plugin.
pub struct GamePlugin;

impl Plugin for GamePlugin {
    fn build(&self, app: &mut App) {
        app.insert_resource(SimulationStatus { label: greeting() });

        #[cfg(feature = "brp")]
        {
            app.add_plugins((
                bevy::remote::RemotePlugin::default(),
                bevy::remote::http::RemoteHttpPlugin::default(),
            ));
        }
    }
}
`
  writeFileEnsureDir(join(dir, "crates", gameName, "src", "lib.rs"), libRs)

  if (includeMain) {
    const mainRs = `//! Application entrypoint for \`${gameName}\`.

use bevy::app::ScheduleRunnerPlugin;
use bevy::prelude::*;
use ${gameName}::GamePlugin;

fn main() {
    App::new()
        .add_plugins(MinimalPlugins.set(ScheduleRunnerPlugin::run_once()))
        .add_plugins(GamePlugin)
        .run();
}
`
    writeFileEnsureDir(join(dir, "crates", gameName, "src", "main.rs"), mainRs)
  }

  const testRs = `use bevy::app::ScheduleRunnerPlugin;
use bevy::prelude::*;
use ${gameName}::{GamePlugin, SimulationStatus};

#[test]
fn test_game_plugin_initializes_status() {
    let mut app = App::new();
    app.add_plugins(MinimalPlugins.set(ScheduleRunnerPlugin::run_once()));
    app.add_plugins(GamePlugin);
    app.update();

    let status = app.world().resource::<SimulationStatus>();
    assert_eq!(status.label, "ready");
}
`
  writeFileEnsureDir(join(dir, "crates", gameName, "tests", "game_tests.rs"), testRs)
}

function scaffoldApp(dir: string, name: string, stack: StackConfig): string[] {
  const coreName = `${name}_core`
  const appName = `${name}_app`

  const rootCargo = `[workspace]
members = [
    "crates/${coreName}",
    "crates/${appName}",
]
resolver = "${stack.cargoResolver}"

[workspace.package]
edition = "${stack.rustEdition}"
rust-version = "${stack.rustVersion}"

[workspace.lints.rust]
unsafe_code = "forbid"

[workspace.lints.clippy]
pedantic = { level = "warn", priority = -1 }
unwrap_used = "deny"
expect_used = "deny"

[workspace.dependencies]
${coreName} = { path = "crates/${coreName}" }
dioxus = "=${stack.dioxus}"
dioxus-ssr = "=${stack.dioxus}"
thiserror = "${stack.thiserror}"
`
  writeFileEnsureDir(join(dir, "Cargo.toml"), rootCargo)
  scaffoldCoreCrate(dir, coreName)
  scaffoldDioxusCrate(dir, appName, coreName)
  return [coreName, appName]
}

function scaffoldGame(dir: string, name: string, stack: StackConfig): string[] {
  const coreName = `${name}_core`
  const gameName = `${name}_game`

  const rootCargo = `[workspace]
members = [
    "crates/${coreName}",
    "crates/${gameName}",
]
resolver = "${stack.cargoResolver}"

[workspace.package]
edition = "${stack.rustEdition}"
rust-version = "${stack.rustVersion}"

[workspace.lints.rust]
unsafe_code = "forbid"

[workspace.lints.clippy]
pedantic = { level = "warn", priority = -1 }
unwrap_used = "deny"
expect_used = "deny"

[workspace.dependencies]
${coreName} = { path = "crates/${coreName}" }
bevy = "=${stack.bevy}"
thiserror = "${stack.thiserror}"
`
  writeFileEnsureDir(join(dir, "Cargo.toml"), rootCargo)
  scaffoldCoreCrate(dir, coreName)
  scaffoldBevyCrate(dir, gameName, coreName, true)
  return [coreName, gameName]
}

function scaffoldHybrid(dir: string, name: string, stack: StackConfig): string[] {
  const coreName = `${name}_core`
  const gameName = `${name}_game`
  const launcherName = `${name}_launcher`

  const rootCargo = `[workspace]
members = [
    "crates/${coreName}",
    "crates/${gameName}",
    "crates/${launcherName}",
]
resolver = "${stack.cargoResolver}"

[workspace.package]
edition = "${stack.rustEdition}"
rust-version = "${stack.rustVersion}"

[workspace.lints.rust]
unsafe_code = "forbid"

[workspace.lints.clippy]
pedantic = { level = "warn", priority = -1 }
unwrap_used = "deny"
expect_used = "deny"

[workspace.dependencies]
${coreName} = { path = "crates/${coreName}" }
bevy = "=${stack.bevy}"
dioxus = "=${stack.dioxus}"
dioxus-ssr = "=${stack.dioxus}"
thiserror = "${stack.thiserror}"
`
  writeFileEnsureDir(join(dir, "Cargo.toml"), rootCargo)
  scaffoldCoreCrate(dir, coreName)
  scaffoldBevyCrate(dir, gameName, coreName, false)
  scaffoldDioxusCrate(dir, launcherName, coreName)
  return [coreName, gameName, launcherName]
}

async function runModeBScaffold(dir: string, arch: Archetype, explicitName?: string): Promise<string> {
  // 1. Empty-shell check (only empty or .git-only allowed)
  const entries = readdirSync(dir)
  const nonGit = entries.filter((e) => e !== ".git")
  if (nonGit.length > 0) {
    throw new Error(
      `Directory ${dir} is not empty (found: ${nonGit.slice(0, 10).join(", ")}${nonGit.length > 10 ? ", ..." : ""}).\n` +
        `Fresh scaffold mode requires an empty or .git-only directory. Run \`/init\` with no arguments to initialize an existing project.`
    )
  }

  // 2. Derive <name>
  const rawName = explicitName ?? basename(dir)
  const name = explicitName ? rawName.trim() : sanitizeSnakeName(rawName)
  if (!/^[a-z][a-z0-9_]*$/.test(name)) {
    throw new Error(
      `Invalid crate base name '${name}' (derived from '${rawName}'). Name must match ^[a-z][a-z0-9_]*$ (lowercase snake_case starting with a letter). Pass an explicit valid name: /init ${arch} my_project`
    )
  }

  const stack = parseStackToml()
  const tplBase = join(TEMPLATES_DIR, "rust-workspace")
  const tplArch = templateDirFor(arch)

  // 3. Generate Cargo.toml and crate sources
  let crates: string[] = []
  if (arch === "lib") crates = scaffoldLib(dir, name, stack)
  else if (arch === "app") crates = scaffoldApp(dir, name, stack)
  else if (arch === "game") crates = scaffoldGame(dir, name, stack)
  else if (arch === "hybrid") crates = scaffoldHybrid(dir, name, stack)

  // 4. Copy baseline harness files
  writeFileSync(join(dir, "AGENTS.md"), generateAgentsMd(arch, crates), "utf8")
  ensureGitignore(dir)

  const cbmTpl = existsSync(join(tplArch, ".cbmignore")) ? join(tplArch, ".cbmignore") : join(tplBase, ".cbmignore")
  if (existsSync(cbmTpl)) copyFileSync(cbmTpl, join(dir, ".cbmignore"))

  writeFileSync(join(dir, "rustfmt.toml"), `edition = "${stack.rustEdition}"\n`, "utf8")

  // Ensure rust-toolchain.toml is available for the isolated cargo command
  const toolchainSrc = STACK_TOML_PATH
  const toolchainDst = join(dir, "rust-toolchain.toml")
  if (existsSync(toolchainSrc) && !existsSync(toolchainDst)) {
    try {
      symlinkSync(toolchainSrc, toolchainDst)
    } catch (e) {
      // Fallback if symlink fails (e.g. Windows), write a copy
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') {
        copyFileSync(toolchainSrc, toolchainDst)
      }
    }
  }

  const clippyTpl = join(tplBase, "clippy.toml")
  if (existsSync(clippyTpl)) copyFileSync(clippyTpl, join(dir, "clippy.toml"))

  const railTpl = join(tplBase, "rail.toml")
  if (existsSync(railTpl)) copyFileSync(railTpl, join(dir, "rail.toml"))

  let addedLocalOpencode = false
  if (arch === "game" || arch === "hybrid") {
    const ocTpl = join(tplArch, "opencode.json")
    if (existsSync(ocTpl)) {
      copyFileSync(ocTpl, join(dir, "opencode.json"))
      addedLocalOpencode = true
    }
  }

  // 5. Bootstrap git if needed
  const hadGit = existsSync(join(dir, ".git"))
  if (!hadGit) {
    const gitInit = await runCmd("git", ["init", "-b", "main"], dir, 30_000)
    if (gitInit.code !== 0) {
      throw new Error(`git init failed: ${gitInit.stderr || gitInit.stdout}\nSwitch to \`root\` to diagnose.`)
    }
  }

  // 6. Generate Cargo.lock & verify compilation (600s timeout; needs index network access on fresh scaffold)
  const checkRes = await runCmd("cargo", ["check", "--workspace"], dir, 600_000, true)
  if (checkRes.code !== 0) {
    throw new Error(
      `cargo check --workspace failed:\n${checkRes.stderr || checkRes.stdout}\nSwitch to \`root\` to diagnose.`
    )
  }

  // Ensure exact rustfmt conformity
  await runCmd("cargo", ["fmt", "--all"], dir, 60_000)
  const fmtRes = await runCmd("cargo", ["fmt", "--all", "--", "--check"], dir, 60_000)
  if (fmtRes.code !== 0) {
    throw new Error(`cargo fmt --all -- --check failed:\n${fmtRes.stderr || fmtRes.stdout}`)
  }

  // 7. Index in codebase-memory, warm lockdoc deps, and generate REPO_MAP.md
  const cbmRes = await indexCodebaseMemory(dir)
  const lockdocRes = await warmLockdoc(dir)
  let repoMapStatus = "skipped"
  try {
    repoMapStatus = await runWorkspaceMap(dir)
  } catch (err) {
    repoMapStatus = `WARN (${err instanceof Error ? err.message : String(err)})`
  }

  // 8. Initial bootstrap commit if git identity is configured
  let commitStatus = "skipped (git user.name/email not configured)"
  const gitUser = await runCmd("git", ["config", "user.name"], dir, 10_000)
  const gitEmail = await runCmd("git", ["config", "user.email"], dir, 10_000)
  if (gitUser.code === 0 && gitUser.stdout.trim() && gitEmail.code === 0 && gitEmail.stdout.trim()) {
    const addRes = await runCmd("git", ["add", "-A"], dir, 30_000)
    if (addRes.code === 0) {
      const commitRes = await runCmd("git", ["commit", "-m", `chore: bootstrap ${arch} workspace`], dir, 30_000)
      commitStatus = commitRes.code === 0 ? `committed (chore: bootstrap ${arch} workspace)` : `failed (${commitRes.stderr.trim()})`
    }
  }

  const lines: string[] = [
    `# Workspace Scaffolded (${arch}: ${name})`,
    `- Crates created: ${crates.map((c) => `\`crates/${c}\``).join(", ")}`,
    `- Pinned versions: Rust ${stack.channel} (edition ${stack.rustEdition}, resolver ${stack.cargoResolver}), thiserror ${stack.thiserror}` +
      (arch === "app" || arch === "hybrid" ? `, dioxus =${stack.dioxus}` : "") +
      (arch === "game" || arch === "hybrid" ? `, bevy =${stack.bevy}` : ""),
    `- cargo check --workspace: PASS`,
    `- cargo fmt --all -- --check: PASS`,
    `- codebase-memory: ${cbmRes.ok ? "OK (indexed)" : `WARN (${cbmRes.detail})`}`,
    `- lockdoc deps: ${lockdocRes.ok ? "OK (warmed)" : `WARN (${lockdocRes.detail})`}`,
    `- repo map: ${repoMapStatus}`,
    `- Git bootstrap: ${commitStatus}`,
  ]

  if (addedLocalOpencode) {
    lines.push("- Project-local `opencode.json` (`bevy_brp_mcp`): created — reload/reopen OpenCode to activate project MCP config.")
  }

  lines.push("", "Workspace is ready for `orchestrator`.")
  return lines.join("\n")
}

export async function runWorkspaceInit(targetDir: string, rawArgs = ""): Promise<string> {
  const tokens = rawArgs
    .trim()
    .split(/\s+/)
    .filter(Boolean)

  if (tokens.length > 0) {
    const first = tokens[0].toLowerCase()
    if (first === "-h" || first === "--help" || first === "help") {
      return usageText()
    }
  }

  const dir = assertSafeTargetDir(targetDir)

  if (tokens.length === 0) {
    return await runModeAExisting(dir)
  }

  const first = tokens[0].toLowerCase()

  if (first !== "app" && first !== "game" && first !== "hybrid" && first !== "lib") {
    throw new Error(`Unknown archetype '${tokens[0]}'.\n\n${usageText()}`)
  }

  if (tokens.length > 2) {
    throw new Error(`Too many arguments.\n\n${usageText()}`)
  }

  return await runModeBScaffold(dir, first as Archetype, tokens[1])
}

if (import.meta.main) {
  const args = process.argv.slice(2).join(" ")
  runWorkspaceInit(process.cwd(), args)
    .then((report) => {
      console.log(report)
    })
    .catch((err) => {
      console.error(err instanceof Error ? err.message : String(err))
      process.exit(1)
    })
}
