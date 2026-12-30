/**
 * External OS-isolation runner adapter (Gate 1 / Phase 10A).
 *
 * OpenCode permissions are a cooperative-tool gate, not an OS sandbox. Any
 * subprocess launched on behalf of a worker (formatter, linter, compiler, test
 * runner, Git inspection, verification pipeline) must run inside an external
 * isolation boundary that confines filesystem, process, credential and network
 * access to the assignment's approved scope.
 *
 * Linux adapter: bubblewrap (bwrap).
 * - Allow-list filesystem model: only the host trees a toolchain needs
 *   (`/usr`, `/lib*`, `/bin`, `/sbin`, `/etc`, plus caller-supplied read-only
 *   paths) are bound read-only. Everything else on the host (other users'
 *   homes, service state, session stores) is simply absent from the mount
 *   table, so nothing outside the allow list is reachable at all.
 * - The workspace directory is the only writable bind mount.
 * - Host service credentials (service.json, server.env, provider keys, session
 *   database) are masked with an empty read-only file. Masks are applied
 *   LAST, after every other mount, so a mask always wins over a previously
 *   mounted directory (e.g. a secret nested under $CARGO_HOME).
 * - The local OpenCode control plane is unreachable: network is unshared by
 *   default, and the loopback interface is namespaced away.
 *
 * The runner fails closed: if no supported isolation mechanism is available
 * the command does not run. Callers decide whether a missing runner disables a
 * capability (the required behavior for subprocess-capable worker paths).
 */
import { accessSync, constants, copyFileSync, lstatSync, mkdirSync, mkdtempSync, readlinkSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { isAbsolute, join, relative as pathRelative } from "node:path"
import { spawn, spawnSync } from "node:child_process"

export interface OverlayMount {
  /** Canonical host lower-layer directory (read-only inside the overlay). */
  src: string
  /** Empty destination mountpoint inside the read-only runtime staging dir. */
  dest: string
}

export interface IsolationRequest {
  command: string
  args: string[]
  cwd: string
  env?: NodeJS.ProcessEnv
  timeoutMs?: number
  /** Extra read-only paths the command legitimately needs (e.g. tool caches). */
  readOnlyPaths?: string[]
  /** Extra writable paths outside the workspace (e.g. disposable CARGO_TARGET_DIR for read-only self-checks). */
  writablePaths?: string[]
  /** Bind `cwd` read-only (`--ro-bind cwd cwd`) instead of writable (`--bind cwd cwd`). */
  readOnlyWorkspace?: boolean
  /** Extra host credential/state file paths to mask with an empty read-only file. */
  extraMasks?: string[]
  /** Private per-run host directory (created by runIsolated) bound read-only
   * inside the sandbox for the generated Cargo config, permitted gate binaries,
   * and empty overlay mountpoint directories. Never a host tree. */
  runtimeDir?: string
  /** Isolated overlayfs mounts (`--overlay-src <src> --tmp-overlay <dest>`).
   * Applied after `runtimeDir` is bound read-only and before credential masks.
   * Lower layers are never exposed directly; writes go to private kernel tmpfs. */
  overlayMounts?: OverlayMount[]
  /** Allow network access. Default false: no host or local daemon reachability. */
  allowNetwork?: boolean
  /** Text piped to the command's stdin. */
  stdin?: string
  /** Abort the running command. */
  signal?: AbortSignal
}

export interface IsolationResult {
  code: number
  stdout: string
  stderr: string
  isolated: boolean
  runner: string | null
}

export type IsolationAvailability =
  | { available: true; runner: "bwrap"; path: string }
  | { available: false; reason: string }

// Host files a subprocess must never reach through the isolation boundary.
// Only existing paths are masked: bwrap cannot create a mount target under a
// read-only parent, and a missing secret file needs no mask.
function defaultCredentialMasks(): string[] {
  const home = homedir()
  const configDir = process.env.OPENCODE_CONFIG_DIR || join(home, ".config", "opencode-dev")
  const xdgData = process.env.XDG_DATA_HOME || join(home, ".local", "share")
  return Array.from(new Set([
    join(configDir, "service.json"),
    join(configDir, "server.env"),
    join(home, "key.txt"),
    join(xdgData, "opencode", "opencode.db"),
    join(home, ".config", "opencode", "service.json"),
  ]))
}

function findExecutable(candidates: string[]): string | null {
  for (const candidate of candidates) {
    try {
      accessSync(candidate, constants.X_OK)
      return candidate
    } catch {
      /* keep looking */
    }
  }
  return null
}

// Environment variables that carry host service credentials or control-plane
// access. They are removed from every isolated child, even when the caller
// passes the full parent environment by default.
const CREDENTIAL_ENV = /^(OPENCODE_PASSWORD|OPENCODE_API_KEY|OPENCODE_TOKEN|OPENCODE_CREDENTIAL|.*_API_KEY|.*_TOKEN|.*_SECRET)$/i

// Fallback executable search path for the isolated child. Kept to mounted
// system directories on purpose: entries inherited from the parent PATH point
// at host directories that are absent from the sandbox mount table, and leaking
// them makes shell tooling probe unreachable paths (and would silently widen the
// reachable surface if a future mount model exposes more of the host).
const CHILD_PATH = "/usr/bin:/bin:/usr/sbin:/sbin"

/** Sandbox-local Rust runtime layout. The host $RUSTUP_HOME and $CARGO_HOME
 * trees are NOT mounted wholesale: only the single pinned toolchain directory
 * is bound read-only, Cargo gets individually permitted executables plus a
 * generated (non-secret) config inside a read-only staging directory, and the
 * registry/git/advisory caches are exposed as read-only overlay lower layers
 * with private kernel tmpfs upper layers (`--overlay-src` + `--tmp-overlay`).
 * Full cache contents remain readable (cross-project cache confidentiality is
 * not solved by this boundary). */
export interface RustRuntimeMounts {
  toolchainDir: string
  cargoBinaries: string[]
  cargoCacheSources: string[]
  overlayMounts: OverlayMount[]
}

/** Resolve the exact Rust toolchain identity for a workspace on the HOST side
 * (outside the sandbox) using rustup's own resolution, so the project's
 * rust-toolchain.toml / rustup override wins and "stable" is never assumed.
 * Returns null when no toolchain can be resolved (fail closed at mount time). */
export function resolveRustToolchain(workspaceRoot: string): string | null {
  try {
    const result = spawnSync("rustup", ["show", "active-toolchain"], {
      cwd: workspaceRoot,
      encoding: "utf8",
      timeout: 10_000,
    })
    if (result.status !== 0) return null
    const identity = (result.stdout ?? "").trim().split(/\s+/)[0]
    return identity ? identity : null
  } catch {
    return null
  }
}

/** Toolchain identity for a mounted toolchain directory: the last path segment
 * under <rustupHome>/toolchains/<identity>. */
function toolchainIdentity(toolchainDir: string): string {
  return toolchainDir.split("/").pop() ?? ""
}

/** $RUSTUP_HOME for a mounted toolchain directory: the parent of `toolchains`,
 * so the rustup proxy can resolve the pinned toolchain without the whole home
 * being mounted. */
function rustupHomeOf(toolchainDir: string): string {
  const parts = toolchainDir.split("/")
  // <...>/toolchains/<identity> -> <...>
  return parts.slice(0, -2).join("/")
}

/** Non-secret sandbox Cargo configuration. Only settings proven necessary by
 * the offline verification gates (mold linker, worker cap); the host's real
 * config.toml is deliberately never mounted. */
const SANDBOX_CARGO_CONFIG = [
  "[build]",
  "jobs = 2",
  "",
  "[target.x86_64-unknown-linux-gnu]",
  "rustflags = [\"-C\", \"link-arg=-fuse-ld=mold\"]",
  "",
].join("\n")

/** Cargo executables the project's verification gates actually invoke. Everything
 * else in $CARGO_HOME/bin (rtk, lspmux, ukmm.bak, ...) stays unmounted. */
const SANDBOX_CARGO_BINARIES = ["cargo-nextest", "cargo-deny"]

/** True when `target` (a canonical path) is `root` itself or strictly inside it.
 * Uses `path.relative` so a sibling root with a shared prefix (e.g. `/a/bc` vs
 * `/a/b`) is not mistaken for containment. */
function isInsideRoot(root: string, target: string): boolean {
  if (target === root) return true
  const rel = pathRelative(root, target)
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel)
}

/** True when two canonical paths overlap (equal or one is nested inside the other). */
function pathsOverlap(a: string, b: string): boolean {
  return isInsideRoot(a, b) || isInsideRoot(b, a)
}

/** Preflight symlink scan for an overlay lower-layer cache tree.
 * Never reads or copies regular file contents, and never follows symlinked
 * directories during traversal.
 * - Relative symlinks are allowed only when their canonical target stays inside
 *   `realSourceRoot`.
 * - Absolute symlinks are rejected (even when pointing inside `sourceRoot`),
 *   because raw overlay lower layers do not relocate absolute links.
 * - Broken, cyclic, and escaping symlinks are rejected. */
export function validateOverlayCacheTree(sourceRoot: string): string {
  const realSourceRoot = realpathSync(sourceRoot)
  const visitedLinks = new Set<string>()
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const entryPath = join(dir, entry.name)
      if (entry.isSymbolicLink()) {
        const stats = lstatSync(entryPath)
        if (!stats.isSymbolicLink()) continue
        const target = readlinkSync(entryPath)
        if (isAbsolute(target)) {
          throw new Error("cache symlink is absolute (disallowed for overlay lower layer): " + entryPath + " -> " + target)
        }
        // Detect cycles explicitly by walking link hops with lstat/readlink.
        const chain = new Set<string>()
        let cursor = entryPath
        while (true) {
          if (chain.has(cursor)) {
            throw new Error("cache symlink cycle: " + entryPath)
          }
          chain.add(cursor)
          let cursorStats
          try {
            cursorStats = lstatSync(cursor)
          } catch {
            throw new Error("cache symlink is broken: " + entryPath)
          }
          if (!cursorStats.isSymbolicLink()) break
          const hop = readlinkSync(cursor)
          if (isAbsolute(hop)) {
            throw new Error("cache symlink target is absolute (disallowed for overlay lower layer): " + entryPath + " -> " + hop)
          }
          cursor = join(join(cursor, ".."), hop)
        }
        let resolved: string
        try {
          resolved = realpathSync(entryPath)
        } catch {
          throw new Error("cache symlink is broken: " + entryPath)
        }
        if (!isInsideRoot(realSourceRoot, resolved)) {
          throw new Error("cache symlink escapes source root: " + entryPath + " -> " + resolved)
        }
        // Reject two symlinks forming a shared-target cycle or re-entry if already seen as a link path.
        if (visitedLinks.has(entryPath)) {
          throw new Error("cache symlink cycle: " + entryPath)
        }
        visitedLinks.add(entryPath)
        continue
      }
      if (entry.isDirectory()) {
        walk(entryPath)
      }
    }
  }
  walk(realSourceRoot)
  return realSourceRoot
}

const CARGO_CACHE_DIRS = ["registry", "git", "advisory-dbs"] as const

/** Build the narrowed Rust runtime mount set for one request. Throws when the
 * host cannot provide a usable Rust runtime (no RUSTUP_HOME/CARGO_HOME, no
 * resolvable toolchain, missing toolchain directory, overlapping cache paths,
 * or an unsafe cache tree): the caller must not spawn the command in that case.
 * `runtimeDir` is the private staging root (bound read-only) that holds the
 * generated config, permitted gate binaries, and empty overlay mountpoints. */
export function rustRuntimeMounts(
  workspaceRoot: string,
  runtimeDir: string,
  env: NodeJS.ProcessEnv = process.env,
): RustRuntimeMounts {
  const rustupHome = env.RUSTUP_HOME
  const cargoHome = env.CARGO_HOME
  if (!rustupHome || !cargoHome) throw new Error("RUSTUP_HOME and CARGO_HOME must be set to prepare the Rust runtime")
  const toolchain = resolveRustToolchain(workspaceRoot)
  if (!toolchain) throw new Error("no Rust toolchain resolves for this workspace; refusing to run without a pinned runtime")
  const toolchainDir = join(rustupHome, "toolchains", toolchain)
  try {
    accessSync(toolchainDir)
  } catch {
    throw new Error("resolved Rust toolchain is not installed: " + toolchainDir)
  }
  mkdirSync(join(runtimeDir, "cargo", "bin"), { recursive: true })
  for (const rel of CARGO_CACHE_DIRS) {
    mkdirSync(join(runtimeDir, "cargo", rel), { recursive: true })
  }
  writeFileSync(join(runtimeDir, "cargo", "config.toml"), SANDBOX_CARGO_CONFIG, { mode: 0o600 })
  const cargoBinaries: string[] = []
  for (const bin of SANDBOX_CARGO_BINARIES) {
    const source = join(cargoHome, "bin", bin)
    try {
      accessSync(source, constants.X_OK)
      copyFileSync(source, join(runtimeDir, "cargo", "bin", bin))
      cargoBinaries.push(bin)
    } catch {
      /* gate binary absent on this host: that gate will fail closed */
    }
  }
  let realWorkspace: string | null = null
  try {
    realWorkspace = realpathSync(workspaceRoot)
  } catch {
    /* workspace may not exist in synthetic unit tests */
  }
  const cargoCacheSources: string[] = []
  const overlayMounts: OverlayMount[] = []
  const canonicalSources: string[] = []
  for (const rel of CARGO_CACHE_DIRS) {
    const source = join(cargoHome, rel)
    try {
      accessSync(source)
    } catch {
      /* cache absent on this host */
      continue
    }
    const realSource = validateOverlayCacheTree(source)
    if (realWorkspace && pathsOverlap(realSource, realWorkspace)) {
      throw new Error("cache source overlaps writable workspace: " + realSource + " <-> " + realWorkspace)
    }
    for (const prev of canonicalSources) {
      if (pathsOverlap(realSource, prev)) {
        throw new Error("cache sources are not distinct/non-overlapping: " + realSource + " <-> " + prev)
      }
    }
    canonicalSources.push(realSource)
    cargoCacheSources.push(rel)
    overlayMounts.push({ src: realSource, dest: join(runtimeDir, "cargo", rel) })
  }
  return { toolchainDir, cargoBinaries, cargoCacheSources, overlayMounts }
}

/** True when the command is a Rust toolchain driver whose runtime layout the
 * runner narrows (cargo/rustc/rustup family). Other commands (git, ast-grep,
 * shell probes) keep the plain allow-list mounts. */
function isRustCommand(command: string): boolean {
  const base = command.split("/").pop() ?? command
  return ["cargo", "cargo-nextest", "cargo-deny", "rustc", "rustup", "rustfmt", "clippy-driver"].includes(base)
}

export function sanitizedEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return Object.fromEntries(
    Object.entries(env).filter(([key]) => !CREDENTIAL_ENV.test(key)),
  )
}

function supportsTmpOverlay(bwrapPath: string): boolean {
  try {
    const res = spawnSync(bwrapPath, ["--help"], { encoding: "utf8", timeout: 5_000 })
    const text = (res.stdout ?? "") + (res.stderr ?? "")
    return text.includes("--overlay-src") && text.includes("--tmp-overlay")
  } catch {
    return false
  }
}

export function detectIsolation(): IsolationAvailability {
  if (process.platform !== "linux") {
    return { available: false, reason: "unsupported platform " + process.platform + ": only the Linux bubblewrap adapter is implemented" }
  }
  const bwrap = findExecutable(["/usr/bin/bwrap", "/usr/local/bin/bwrap"])
  if (!bwrap) return { available: false, reason: "bubblewrap (bwrap) is not installed" }
  return { available: true, runner: "bwrap", path: bwrap }
}

/** Build the bwrap argv for one isolated command. `emptyMaskPath` is a
 * private empty file bound read-only over every existing secret target.
 * `readOnlyPaths` on the request are host paths bound read-only before the
 * masks; `runtimeDir` is the private per-run staging dir bound read-only;
 * `overlayMounts` expose cache lower layers with private tmpfs upper layers.
 * Exported for exact testing. */
export function buildIsolationArgv(
  request: IsolationRequest,
  runnerPath: string,
  emptyMaskPath: string,
): string[] {
  const cwd = request.cwd
  const argv = [
    runnerPath,
    "--ro-bind", "/usr", "/usr",
    "--ro-bind", "/lib", "/lib",
    "--ro-bind", "/lib64", "/lib64",
    "--ro-bind", "/bin", "/bin",
    "--ro-bind", "/sbin", "/sbin",
    "--ro-bind", "/etc", "/etc",
    "--dev", "/dev",
    "--proc", "/proc",
    "--tmpfs", "/tmp",
    "--tmpfs", "/run",
    request.readOnlyWorkspace ? "--ro-bind" : "--bind", cwd, cwd,
    "--chdir", cwd,
    "--unshare-pid",
    "--unshare-ipc",
    "--unshare-uts",
    "--unshare-user",
    "--die-with-parent",
    "--new-session",
  ]
  if (!request.allowNetwork) argv.push("--unshare-net")
  // Extra writable directories (e.g. disposable isolated CARGO_TARGET_DIR when
  // the workspace source tree is bound read-only).
  for (const path of request.writablePaths ?? []) {
    try {
      accessSync(path)
      argv.push("--bind", path, path)
    } catch {
      /* not present on this host */
    }
  }
  // Read-only host mounts (toolchain, mask file) come before the masks so the
  // masks always win.
  for (const path of request.readOnlyPaths ?? []) {
    try {
      accessSync(path)
      argv.push("--ro-bind", path, path)
    } catch {
      /* not present on this host */
    }
  }
  // The sandbox-local Rust runtime staging directory (generated config,
  // permitted gate binaries, empty cache mountpoints) is bound READ-ONLY.
  if (request.runtimeDir) {
    try {
      accessSync(request.runtimeDir)
      argv.push("--ro-bind", request.runtimeDir, request.runtimeDir)
    } catch {
      /* runtime not staged for this command */
    }
  }
  // Each cache view is mounted as one isolated overlay: exactly one
  // `--overlay-src` immediately followed by one `--tmp-overlay` so sources
  // never accumulate into a single overlay. Writes go to a private kernel
  // tmpfs upper layer reclaimed automatically when the sandbox exits.
  for (const mount of request.overlayMounts ?? []) {
    argv.push("--overlay-src", mount.src, "--tmp-overlay", mount.dest)
  }
  // Credential masks are applied LAST, after every workspace/toolchain/Cargo
  // and overlay mount, so a mask always wins over a previously mounted
  // directory. An empty regular file is bound read-only: it creates the mount
  // point itself (unlike a /dev/null bind, which hits device permissions) and
  // reads as an empty file.
  // For overlay destinations, the mountpoint directory is empty on the host,
  // so check the corresponding lower-layer source path as well.
  const overlays = request.overlayMounts ?? []
  const maskTargetExists = (secret: string): boolean => {
    try {
      accessSync(secret)
      return true
    } catch {
      for (const mount of overlays) {
        if (isInsideRoot(mount.dest, secret)) {
          const rel = pathRelative(mount.dest, secret)
          try {
            accessSync(join(mount.src, rel))
            return true
          } catch {
            /* keep checking */
          }
        }
      }
      return false
    }
  }
  for (const secret of [...defaultCredentialMasks(), ...(request.extraMasks ?? [])]) {
    if (maskTargetExists(secret)) {
      argv.push("--ro-bind", emptyMaskPath, secret)
    }
  }
  argv.push("--", request.command, ...request.args)
  return argv
}

// --- Process-level lifecycle coordinator -------------------------------------
// One coordinated SIGINT/SIGTERM handler per process. Tracks every active
// invocation (mask dir, optional runtime staging dir, spawned child). On a
// signal: stop accepting new invocations, terminate all active children, wait
// (bounded) for them to exit, remove all staging/mask dirs, then exit.
// Pre-existing application handlers are preserved (we only add our own and
// never removeListener on them). Our handler always calls process.exit last,
// so the runner's exit status (130/143) wins on the signal path.

interface ActiveInvocation {
  maskDir: string
  runtimeDir: string | null
  child: ReturnType<typeof spawn> | null
  /** Set once finish() has run (normal completion or abort). */
  settled: boolean
}

const activeInvocations = new Set<ActiveInvocation>()
let coordinatorRegistered = false
let shuttingDown = false

function ensureCoordinator(): void {
  if (coordinatorRegistered) return
  coordinatorRegistered = true
  const handler = (signal: NodeJS.Signals) => {
    if (shuttingDown) return
    shuttingDown = true
    // Terminate all active children (SIGTERM first).
    for (const inv of activeInvocations) {
      if (inv.child && !inv.settled) {
        try { inv.child.kill("SIGTERM") } catch { /* already gone */ }
      }
    }
    // Bounded wait for children to exit, then SIGKILL stragglers.
    const deadline = Date.now() + 5000
    const poll = () => {
      const allGone = [...activeInvocations].every((inv) => {
        if (!inv.child || inv.settled) return true
        try { inv.child.kill(0); return false } catch { return true }
      })
      if (allGone || Date.now() > deadline) {
        // SIGKILL any remaining children.
        for (const inv of activeInvocations) {
          if (inv.child && !inv.settled) {
            try { inv.child.kill("SIGKILL") } catch { /* already gone */ }
          }
        }
        // Remove all staging/mask dirs.
        for (const inv of activeInvocations) {
          rmSync(inv.maskDir, { recursive: true, force: true })
          if (inv.runtimeDir) rmSync(inv.runtimeDir, { recursive: true, force: true })
        }
        activeInvocations.clear()
        process.exit(signal === "SIGINT" ? 130 : 143)
      }
      setTimeout(poll, 50)
    }
    poll()
  }
  process.on("SIGINT", handler)
  process.on("SIGTERM", handler)
}

function removeCoordinatorIfIdle(): void {
  if (activeInvocations.size === 0 && coordinatorRegistered) {
    // Keep the coordinator registered for future invocations; removing and
    // re-adding would race with concurrent in-flight requests. The handler
    // is cheap (iterates an empty set) and only fires on signals.
  }
}

/** Run one command inside the isolation boundary. Fails closed without a runner.
 *
 * Signal semantics: the runner registers ONE coordinated SIGINT and ONE
 * coordinated SIGTERM handler per process (lazily, on the first invocation).
 * On a signal it stops accepting new invocations, terminates every active
 * isolated child, waits (bounded) for them to exit, removes every active
 * invocation's staging/mask directories, then exits with 130 (SIGINT) or 143
 * (SIGTERM). Pre-existing application handlers are NOT removed or replaced;
 * they keep running, but the runner's handler always calls process.exit last,
 * so the runner's exit status wins on the signal path. SIGKILL cannot be
 * handled; an abrupt kill leaves staging behind (documented limitation, no
 * broad startup cleanup).
 *
 * Signal exit semantics: the runner exits with 130/143 on SIGINT/SIGTERM.
 * This is the runner's documented behavior; applications that need custom
 * signal handling must account for this.
 */
export function runIsolated(request: IsolationRequest): Promise<IsolationResult> {
  const availability = detectIsolation()
  if (!availability.available) {
    return Promise.resolve({
      code: -1,
      stdout: "",
      stderr: "os-isolation-runner: refusing to run without isolation: " + availability.reason,
      isolated: false,
      runner: null,
    })
  }
  const maskDir = mkdtempSync(join(tmpdir(), "os-isolation-mask-"))
  const emptyMaskPath = join(maskDir, "empty")
  writeFileSync(emptyMaskPath, "", { mode: 0o600 })
  const env = { ...sanitizedEnv(request.env ?? process.env), PATH: CHILD_PATH }
  // Narrowed Rust runtime: resolve the exact toolchain for this workspace and
  // stage a sandbox-local Cargo runtime (generated config, permitted gate
  // executables, copied registry/git/advisory caches). The runtime lives in its
  // own private per-run host directory bound WRITABLE (cargo unpacks .crate
  // files on demand and cargo-deny writes its advisory-db lock); the host
  // $RUSTUP_HOME and $CARGO_HOME trees are never bound wholesale.
  //
  // Preparation is fail-closed: any resolution/staging failure removes the
  // mask directory and returns an explicit failed result WITHOUT spawning the
  // command, so there is no fallback to a system Rust or another toolchain.
  const readOnlyPaths: string[] = [maskDir]
  let runtimeDir: string | null = null
  if (isRustCommand(request.command)) {
    if (!supportsTmpOverlay(availability.path)) {
      rmSync(maskDir, { recursive: true, force: true })
      return Promise.resolve({
        code: -1,
        stdout: "",
        stderr: "os-isolation-runner: refusing to run: bubblewrap does not support --overlay-src/--tmp-overlay",
        isolated: false,
        runner: null,
      })
    }
    runtimeDir = mkdtempSync(join(tmpdir(), "os-isolation-runtime-"))
    try {
      const runtime = rustRuntimeMounts(request.cwd, runtimeDir, env)
      readOnlyPaths.push(runtime.toolchainDir)
      // rustup resolves toolchains under $RUSTUP_HOME/toolchains/<identity>; the
      // parent must be set (but only the pinned toolchain dir is mounted) so the
      // rustup proxy in /usr/bin can find it without exposing settings.toml or
      // sibling toolchains.
      env.RUSTUP_HOME = rustupHomeOf(runtime.toolchainDir)
      env.RUSTUP_TOOLCHAIN = toolchainIdentity(runtime.toolchainDir)
      env.CARGO_HOME = join(runtimeDir, "cargo")
      env.PATH = `${join(runtimeDir, "cargo", "bin")}:${CHILD_PATH}`
      request = { ...request, runtimeDir, overlayMounts: runtime.overlayMounts }
    } catch (error) {
      rmSync(maskDir, { recursive: true, force: true })
      rmSync(runtimeDir, { recursive: true, force: true })
      // Not yet registered in activeInvocations (we return before ensureCoordinator),
      // so nothing to deregister.
      return Promise.resolve({
        code: -1,
        stdout: "",
        stderr: "os-isolation-runner: refusing to run: Rust runtime could not be prepared: " + (error instanceof Error ? error.message : String(error)),
        isolated: false,
        runner: null,
      })
    }
  }
  const argv = buildIsolationArgv({ ...request, readOnlyPaths }, availability.path, emptyMaskPath)
  // Register the process-level coordinator (idempotent) and track this invocation.
  ensureCoordinator()
  const invocation: ActiveInvocation = { maskDir, runtimeDir, child: null, settled: false }
  activeInvocations.add(invocation)
  return new Promise((resolvePromise) => {
    let timer: ReturnType<typeof setTimeout> | null = null
    const finish = (result: Omit<IsolationResult, "isolated" | "runner">) => {
      if (invocation.settled) return
      invocation.settled = true
      if (timer) clearTimeout(timer)
      rmSync(maskDir, { recursive: true, force: true })
      if (runtimeDir) rmSync(runtimeDir, { recursive: true, force: true })
      activeInvocations.delete(invocation)
      removeCoordinatorIfIdle()
      resolvePromise({ ...result, isolated: true, runner: availability.runner })
    }
    let child: ReturnType<typeof spawn>
    try {
      child = spawn(argv[0], argv.slice(1), {
        cwd: request.cwd,
        env,
        windowsHide: true,
        ...(request.signal ? { signal: request.signal } : {}),
      })
      invocation.child = child
    } catch (error) {
      finish({ code: -1, stdout: "", stderr: error instanceof Error ? error.message : String(error) })
      return
    }
    if (request.stdin !== undefined) {
      child.stdin?.write(request.stdin)
    }
    child.stdin?.end()
    let stdout = ""
    let stderr = ""
    child.stdout?.on("data", (chunk: Buffer) => {
      if (stdout.length < 30_000) stdout += chunk.toString("utf8")
    })
    child.stderr?.on("data", (chunk: Buffer) => {
      if (stderr.length < 30_000) stderr += chunk.toString("utf8")
    })
    timer = setTimeout(() => {
      try {
        child.kill("SIGKILL")
      } catch {
        /* already gone */
      }
      finish({ code: -1, stdout, stderr: stderr + "\n[timed out after " + Math.round((request.timeoutMs ?? 300_000) / 1000) + "s]" })
    }, request.timeoutMs ?? 300_000)
    child.on("error", (error: Error) => {
      finish({ code: -1, stdout, stderr: error.message })
    })
    child.on("close", (code: number | null) => {
      finish({ code: typeof code === "number" ? code : -1, stdout, stderr })
    })
  })
}
