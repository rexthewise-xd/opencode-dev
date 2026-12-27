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
 * - The host filesystem is mounted read-only so toolchains remain reachable.
 * - The workspace directory is the only writable bind mount.
 * - Host service credentials (service.json, server.env, provider keys, session
 *   database) are masked with an empty read-only file.
 * - The local OpenCode control plane is unreachable: network is unshared by
 *   default, and the loopback interface is namespaced away.
 *
 * The runner fails closed: if no supported isolation mechanism is available
 * the command does not run. Callers decide whether a missing runner disables a
 * capability (the required behavior for subprocess-capable worker paths).
 */
import { accessSync, constants, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { join } from "node:path"
import { spawn } from "node:child_process"

export interface IsolationRequest {
  command: string
  args: string[]
  cwd: string
  env?: NodeJS.ProcessEnv
  timeoutMs?: number
  /** Extra read-only paths the command legitimately needs (e.g. tool caches). */
  readOnlyPaths?: string[]
  /** Extra host credential/state file paths to mask with an empty read-only file. */
  extraMasks?: string[]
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

export function sanitizedEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return Object.fromEntries(
    Object.entries(env).filter(([key]) => !CREDENTIAL_ENV.test(key)),
  )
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
 * Exported for exact testing. */
export function buildIsolationArgv(request: IsolationRequest, runnerPath: string, emptyMaskPath: string): string[] {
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
    "--setenv", "PATH", "/usr/bin:/bin:/usr/sbin:/sbin",
    "--bind", cwd, cwd,
    "--chdir", cwd,
    "--unshare-pid",
    "--unshare-ipc",
    "--unshare-uts",
    "--unshare-user",
    "--die-with-parent",
    "--new-session",
  ]
  // Add PATH to sanitized env just in case.
  const env = { ...sanitizedEnv(request.env ?? process.env), PATH: "/usr/bin:/bin:/usr/sbin:/sbin" }
  if (!request.allowNetwork) argv.push("--unshare-net")
  // Mask host service credentials after the workspace bind so the mask wins
  // even when the workspace contains the secret file. An empty regular file is
  // bound read-only: it creates the mount point itself (unlike a /dev/null
  // bind, which hits device permissions) and reads as an empty file.
  for (const secret of [...defaultCredentialMasks(), ...(request.extraMasks ?? [])]) {
    try {
      accessSync(secret)
      argv.push("--ro-bind", emptyMaskPath, secret)
    } catch {
      /* nothing to mask */
    }
  }
  for (const extra of request.readOnlyPaths ?? []) {
    argv.push("--ro-bind", extra, extra)
  }
  argv.push("--", request.command, ...request.args)
  return argv
}

/** Run one command inside the isolation boundary. Fails closed without a runner. */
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
  const argv = buildIsolationArgv(request, availability.path, emptyMaskPath)
  const env = { ...sanitizedEnv(request.env ?? process.env), PATH: "/usr/bin:/bin:/usr/sbin:/sbin" }
  return new Promise((resolvePromise) => {
    let settled = false
    const finish = (result: Omit<IsolationResult, "isolated" | "runner">) => {
      if (settled) return
      settled = true
      rmSync(maskDir, { recursive: true, force: true })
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
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL")
      } catch {
        /* already gone */
      }
      finish({ code: -1, stdout, stderr: stderr + "\n[timed out after " + Math.round((request.timeoutMs ?? 300_000) / 1000) + "s]" })
    }, request.timeoutMs ?? 300_000)
    child.on("error", (error: Error) => {
      clearTimeout(timer)
      finish({ code: -1, stdout, stderr: error.message })
    })
    child.on("close", (code: number | null) => {
      clearTimeout(timer)
      finish({ code: typeof code === "number" ? code : -1, stdout, stderr })
    })
  })
}
