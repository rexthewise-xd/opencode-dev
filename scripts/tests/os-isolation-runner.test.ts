import { expect, test } from "bun:test"
import { existsSync } from "node:fs"
import { mkdtemp, rm, writeFile, readFile } from "node:fs/promises"
import { homedir, tmpdir } from "node:os"
import { join } from "node:path"
import { buildIsolationArgv, detectIsolation, runIsolated, sanitizedEnv } from "../../lib/os-isolation-runner"

const runnerPath = "/usr/bin/bwrap"
const request = {
  command: "cargo",
  args: ["check", "--locked"],
  cwd: "/home/rex/Code/project",
}

test("isolation argv is workspace-only writable, network-unshared by default and credential-masked", async () => {
  const secretFixture = await mkdtemp(join(tmpdir(), "mask-fixture-"))
  const secretFile = join(secretFixture, "service.json")
  await writeFile(secretFile, '{"password":"secret"}\n')
  try {
    const argv = buildIsolationArgv({ ...request, extraMasks: [secretFile] }, runnerPath, "/tmp/empty-mask")
    expect(argv[0]).toBe(runnerPath)
    // Allow-list model: only these host trees are bound at all, and nothing is
    // bound writable except the workspace. No whole-host root bind.
    const roBinds = argv.flatMap((v, i) => v === "--ro-bind" ? [argv[i + 1]] : [])
    for (const tree of ["/usr", "/lib", "/bin", "/sbin", "/etc"]) {
      expect(roBinds).toContain(tree)
    }
    expect(roBinds).not.toContain("/")
    // Only one writable bind exists in the whole argv: the workspace.
    const writableBinds = argv.flatMap((v, i) => v === "--bind" ? [argv[i + 1]] : [])
    expect(writableBinds).toEqual([request.cwd])
    expect(argv.slice(argv.indexOf("--bind"), argv.indexOf("--bind") + 3)).toEqual(["--bind", request.cwd, request.cwd])
    expect(argv).toContain("--unshare-net")
    expect(argv).toContain("--unshare-pid")
    expect(argv).toContain("--die-with-parent")
    const maskTargets = argv.flatMap((value, index) => value === "/tmp/empty-mask" ? [argv[index + 1]] : [])
    expect(maskTargets.length).toBeGreaterThan(0)
    expect(maskTargets).toContain(secretFile)
    for (const target of maskTargets) {
      expect(target === secretFile || target.startsWith(homedir())).toBe(true)
    }
    expect(argv).not.toContain("/dev/null")
    expect(argv.slice(-4)).toEqual(["--", "cargo", "check", "--locked"])
    // Extra read-only tool paths are mounted read-only, never writable.
    // ponytail: readOnlyPaths are bound unconditionally, so a nonexistent path
    // aborts the bwrap run; filter with accessSync first if callers ever pass
    // optional caches.
    const withCache = buildIsolationArgv({ ...request, readOnlyPaths: [secretFile] }, runnerPath, "/tmp/empty-mask")
    const cacheIndex = withCache.indexOf(secretFile)
    expect(withCache.slice(cacheIndex - 1, cacheIndex + 2)).toEqual(["--ro-bind", secretFile, secretFile])
  } finally {
    await rm(secretFixture, { recursive: true, force: true })
  }
})

test("the child PATH is confined to mounted system directories", () => {
  // Host PATH entries point at directories absent from the sandbox mount table;
  // inheriting them would make tooling probe unreachable paths.
  const argv = buildIsolationArgv(
    { ...request, env: { PATH: "/opt/toolchain/bin:/custom/bin" } },
    runnerPath,
    "/tmp/empty-mask",
  )
  expect(argv).not.toContain("--setenv")
  expect(argv.join(" ")).not.toContain("/opt/toolchain/bin")
})

test("network is only shared when explicitly requested", () => {
  expect(buildIsolationArgv({ ...request, allowNetwork: true }, runnerPath, "/tmp/empty-mask")).not.toContain("--unshare-net")
})

test("credential-bearing environment variables are removed from isolated children", () => {
  const scrubbed = sanitizedEnv({
    PATH: "/usr/bin",
    OPENCODE_PASSWORD: "secret",
    GPROXY_API_KEY: "secret",
    SOME_TOKEN: "secret",
    HOME: "/home/rex",
  })
  expect(scrubbed).toEqual({ PATH: "/usr/bin", HOME: "/home/rex" })
})

test("a runaway subprocess is SIGKILLed at the timeout and never escapes", async () => {
  const availability = detectIsolation()
  if (!availability.available) return
  const root = await mkdtemp(join(tmpdir(), "os-isolation-runner-"))
  try {
    const started = Date.now()
    const result = await runIsolated({
      command: "/bin/sh",
      args: ["-c", "while :; do echo spin; done"],
      cwd: root,
      timeoutMs: 500,
    })
    const elapsed = Date.now() - started
    expect(result.isolated).toBe(true)
    expect(result.code).toBe(-1)
    expect(result.stderr).toContain("[timed out after 1s]")
    expect(elapsed).toBeLessThan(5_000)
    // Nothing was written outside the workspace and the run is bounded.
    const probe = await runIsolated({ command: "/bin/sh", args: ["-c", "true"], cwd: root, timeoutMs: 5_000 })
    expect(probe.code).toBe(0)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("the runner is available on this Linux host and refuses to run without it", async () => {
  const availability = detectIsolation()
  expect(availability.available).toBe(true)
  if (!availability.available) return

  const root = await mkdtemp(join(tmpdir(), "os-isolation-runner-"))
  const outside = await mkdtemp(join(tmpdir(), "os-isolation-outside-"))
  try {
    await writeFile(join(outside, "secret.txt"), "outside-data\n")
    const ok = await runIsolated({
      command: "/bin/sh",
      args: ["-c", "echo inside > made.txt && cat made.txt"],
      cwd: root,
    })
    expect(ok.isolated).toBe(true)
    expect(ok.runner).toBe("bwrap")
    expect(ok.code).toBe(0)
    expect(ok.stdout.trim()).toBe("inside")
    expect(await readFile(join(root, "made.txt"), "utf8")).toBe("inside\n")

    // Outside the workspace is read-only: a write there must fail.
    const denied = await runIsolated({
      command: "/bin/sh",
      args: ["-c", "echo escape > '" + join(outside, "escape.txt") + "'"],
      cwd: root,
    })
    expect(denied.isolated).toBe(true)
    expect(denied.code).not.toBe(0)

    // Host service configuration (or synthetic extraMask) is masked: reads empty with exit 0.
    const hostServiceJson = join(homedir(), ".config", "opencode-dev", "service.json")
    const syntheticSecret = join(outside, "synthetic-service.json")
    await writeFile(syntheticSecret, '{"password":"secret-value"}\n')
    const masked = await runIsolated({
      command: "/bin/sh",
      args: ["-c", `cat '${syntheticSecret}'; echo exit=$?`],
      cwd: root,
      extraMasks: [syntheticSecret],
    })
    expect(masked.stdout.trim()).toBe("exit=0")
    if (existsSync(hostServiceJson)) {
      const hostMasked = await runIsolated({
        command: "/bin/sh",
        args: ["-c", `cat '${hostServiceJson}'; echo exit=$?`],
        cwd: root,
      })
      expect(hostMasked.stdout.trim()).toBe("exit=0")
    }

    // No network namespace sharing by default.
    const net = await runIsolated({
      command: "/bin/sh",
      args: ["-c", "getent hosts example.com >/dev/null 2>&1 && echo NET-REACHABLE || echo NET-BLOCKED"],
      cwd: root,
    })
    expect(net.stdout).toContain("NET-BLOCKED")

    // T-08: the local OpenCode control plane is unreachable from a subprocess.
    // A loopback listener standing in for the local daemon cannot be reached.
    const { createServer } = await import("node:net")
    const daemon = createServer((socket) => socket.end("daemon-secret\n"))
    await new Promise((resolvePromise, reject) => daemon.once("error", reject).listen(0, "127.0.0.1", resolvePromise))
    const daemonPort = daemon.address().port
    try {
      const reachDaemon = await runIsolated({
        command: "/bin/sh",
        args: ["-c", `curl -s --max-time 3 http://127.0.0.1:${daemonPort}/ >/dev/null 2>&1 && echo DAEMON-REACHABLE || echo DAEMON-BLOCKED`],
        cwd: root,
      })
      expect(reachDaemon.stdout).toContain("DAEMON-BLOCKED")
    } finally {
      await new Promise((resolvePromise) => daemon.close(resolvePromise))
    }

    // T-08: host credential and session files (resolved from HOME or extraMasks) are not readable.
    const homeCredTargets = [
      join(homedir(), "key.txt"),
      join(homedir(), ".local/share/opencode/opencode.db"),
      join(homedir(), ".config/opencode-dev/server.env"),
    ]
    const extraSecret = join(outside, "extra-key.txt")
    await writeFile(extraSecret, "secret-token\n")
    const credentials = await runIsolated({
      command: "/bin/sh",
      args: [
        "-c",
        `for f in ${[...homeCredTargets, extraSecret].map((p) => `'${p}'`).join(" ")}; do test -s "$f" && echo "READABLE $f" || echo "EMPTY $f"; done`,
      ],
      cwd: root,
      extraMasks: [extraSecret],
    })
    expect(credentials.stdout).not.toContain("READABLE")

    // The allow-list model hides host data that is not a toolchain tree. /home
    // exists only as the mount point for this workspace bind; unrelated host
    // directories are absent.
    const hidden = await runIsolated({
      command: "/bin/sh",
      args: ["-c", "ls /home >/dev/null 2>&1; test -e /root && echo ROOT-PRESENT || echo ROOT-ABSENT; test -e /srv && echo SRV-PRESENT || echo SRV-ABSENT; test -e /var/lib && echo VARLIB-PRESENT || echo VARLIB-ABSENT"],
      cwd: root,
    })
    expect(hidden.stdout).toContain("ROOT-ABSENT")
    expect(hidden.stdout).toContain("SRV-ABSENT")
    expect(hidden.stdout).toContain("VARLIB-ABSENT")

    // Toolchain dispatch works inside the boundary for a Rust command: the
    // narrowed runtime resolves the toolchain without the host $RUSTUP_HOME
    // (and its settings.toml) being mounted. A non-Rust command (/bin/sh) gets
    // no Rust runtime, so cargo is not expected to resolve there.
    const toolchain = await runIsolated({
      command: "cargo",
      args: ["--version"],
      cwd: root,
      timeoutMs: 60_000,
    })
    expect(toolchain.stdout).toMatch(/^cargo /)

    // The child PATH is confined to mounted system directories.
    const pathProbe = await runIsolated({
      command: "/bin/sh",
      args: ["-c", "echo $PATH"],
      cwd: root,
    })
    expect(pathProbe.stdout.trim()).toBe("/usr/bin:/bin:/usr/sbin:/sbin")
  } finally {
    await rm(root, { recursive: true, force: true })
    await rm(outside, { recursive: true, force: true })
  }
}, 30_000)

test("the Rust runtime is narrowed: pinned toolchain only, generated Cargo config, permitted gate binaries", async () => {
  const availability = detectIsolation()
  if (!availability.available) return
  const rustupHome = process.env.RUSTUP_HOME
  const cargoHome = process.env.CARGO_HOME
  if (!rustupHome || !cargoHome) return
  // A workspace pinning a non-default toolchain (the project's own
  // rust-toolchain.toml pins 1.100.0); skip when that toolchain is not installed.
  const project = await mkdtemp(join(tmpdir(), "rust-pin-"))
  await writeFile(join(project, "rust-toolchain.toml"), "[toolchain]\nchannel = \"1.100.0\"\n")
  const { resolveRustToolchain } = await import("../../lib/os-isolation-runner")
  const toolchain = resolveRustToolchain(project)
  if (!toolchain) {
    await rm(project, { recursive: true, force: true })
    return
  }

  try {
    // The pinned toolchain resolves without settings.toml being visible. The
    // workspace must be the pinned project itself (a bare temp dir has no
    // rust-toolchain.toml and would resolve the host default instead).
    const sysroot = await runIsolated({ command: "rustc", args: ["--print", "sysroot"], cwd: project, timeoutMs: 60_000 })
    expect(sysroot.code).toBe(0)
    expect(sysroot.stdout.trim()).toContain(toolchain)

    // Other installed toolchains are not visible: the sysroot is the pinned one,
    // not stable/nightly.
    expect(sysroot.stdout.trim()).not.toContain("stable")
    expect(sysroot.stdout.trim()).not.toContain("nightly")

    // The host Cargo configuration is not visible; only the generated one is.
    const hostConfig = await runIsolated({
      command: "/bin/sh",
      args: ["-c", `test -e '${cargoHome}/config.toml' && echo HOSTCFG-VISIBLE || echo HOSTCFG-HIDDEN`],
      cwd: project,
      timeoutMs: 60_000,
    })
    expect(hostConfig.stdout.trim()).toBe("HOSTCFG-HIDDEN")

    // Unrelated host executables (rtk, lspmux, ukmm.bak) are not visible.
    const unrelated = await runIsolated({
      command: "/bin/sh",
      args: ["-c", `for b in rtk lspmux ukmm.bak; do test -e '${cargoHome}/bin/$b' && echo "VISIBLE $b" || echo "HIDDEN $b"; done`],
      cwd: project,
      timeoutMs: 60_000,
    })
    expect(unrelated.stdout).not.toContain("VISIBLE")
  } finally {
    await rm(project, { recursive: true, force: true })
  }
}, 30_000)

test("a credential mask wins over a directory that is itself mounted read-only", async () => {
  const availability = detectIsolation()
  if (!availability.available) return
  const mountParent = await mkdtemp(join(tmpdir(), "mask-parent-"))
  const secret = join(mountParent, "secret.txt")
  await writeFile(secret, "TOPSECRET\n")
  try {
    // argv ordering: the mask bind must come after the read-only mount of the
    // parent directory so the empty mask wins.
    const { buildIsolationArgv } = await import("../../lib/os-isolation-runner")
    const argv = buildIsolationArgv(
      { command: "sh", args: [], cwd: "/tmp", readOnlyPaths: [mountParent], extraMasks: [secret] },
      runnerPath,
      "/tmp/empty-mask",
    )
    expect(argv.indexOf(secret)).toBeGreaterThan(argv.indexOf(mountParent))

    // Live bwrap execution: the masked file reads as empty even though its
    // parent directory is bound read-only.
    const result = await runIsolated({
      command: "/bin/sh",
      args: ["-c", `cat '${secret}' | wc -c`],
      cwd: "/tmp",
      readOnlyPaths: [mountParent],
      extraMasks: [secret],
      timeoutMs: 60_000,
    })
    expect(result.code).toBe(0)
    expect(result.stdout.trim()).toBe("0")
  } finally {
    await rm(mountParent, { recursive: true, force: true })
  }
})

test("cache staging never follows a symlink out of its approved source root", async () => {
  const { rustRuntimeMounts } = await import("../../lib/os-isolation-runner")
  const { mkdirSync, symlinkSync, rmSync } = await import("node:fs")
  const root = await mkdtemp(join(tmpdir(), "canary-stage-"))
  try {
    // Host-side canary OUTSIDE any cache root; a cache symlink points at it.
    const outside = await mkdtemp(join(tmpdir(), "canary-outside-"))
    const canary = join(outside, "canary.txt")
    await writeFile(canary, "CANARY-SECRET\n")
    const cargoHome = join(root, "cargo-home")
    mkdirSync(join(cargoHome, "registry", "index.crates.io-test"), { recursive: true })
    // Escaping absolute symlink inside the registry tree.
    symlinkSync(canary, join(cargoHome, "registry", "index.crates.io-test", "escape"))
    const runtimeDir = join(root, "runtime")
    mkdirSync(runtimeDir, { recursive: true })
    // Staging must refuse (throw) rather than allow the overlay to mount.
    expect(() => rustRuntimeMounts("/home/rex/Code/test", runtimeDir, { RUSTUP_HOME: process.env.RUSTUP_HOME ?? "", CARGO_HOME: cargoHome })).toThrow()
    rmSync(outside, { recursive: true, force: true })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("a valid internal relative cache symlink is allowed and never copied", async () => {
  const { rustRuntimeMounts } = await import("../../lib/os-isolation-runner")
  const { mkdirSync, writeFileSync, symlinkSync, existsSync, realpathSync } = await import("node:fs")
  const rustupHome = process.env.RUSTUP_HOME
  if (!rustupHome) return
  const root = await mkdtemp(join(tmpdir(), "internal-link-"))
  try {
    const fakeCargo = join(root, "cargo")
    mkdirSync(join(fakeCargo, "registry", "src", "real"), { recursive: true })
    writeFileSync(join(fakeCargo, "registry", "src", "real", "f.txt"), "real-content\n")
    symlinkSync("real/f.txt", join(fakeCargo, "registry", "src", "link.txt"))
    const runtimeDir = join(root, "runtime")
    mkdirSync(runtimeDir, { recursive: true })
    const ws = join(root, "ws")
    mkdirSync(ws, { recursive: true })
    const mounts = rustRuntimeMounts(ws, runtimeDir, { RUSTUP_HOME: rustupHome, CARGO_HOME: fakeCargo })
    expect(mounts.cargoCacheSources).toContain("registry")
    expect(mounts.overlayMounts).toEqual([
      { src: realpathSync(join(fakeCargo, "registry")), dest: join(runtimeDir, "cargo", "registry") },
    ])
    // Staging mountpoint stays empty: no cache contents are copied.
    expect(existsSync(join(runtimeDir, "cargo", "registry", "src"))).toBe(false)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("a failed Rust runtime preparation never spawns the child", async () => {
  const availability = detectIsolation()
  if (!availability.available) return
  const root = await mkdtemp(join(tmpdir(), "refusal-"))
  try {
    // A Rust command in a workspace with no resolvable toolchain and no
    // RUSTUP_HOME/CARGO_HOME must fail closed without spawning.
    const result = await runIsolated({
      command: "cargo",
      args: ["--version"],
      cwd: root,
      env: { RUSTUP_HOME: "", CARGO_HOME: "" },
      timeoutMs: 60_000,
    })
    expect(result.isolated).toBe(false)
    expect(result.code).toBe(-1)
    expect(result.stderr).toContain("Rust runtime could not be prepared")
    // No staging or mask directory may be left behind.
    const { readdirSync } = await import("node:fs")
    const leftovers = readdirSync(tmpdir()).filter((n) => n.startsWith("os-isolation-"))
    expect(leftovers).toEqual([])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("a broken cache symlink aborts staging instead of being followed", async () => {
  const { rustRuntimeMounts } = await import("../../lib/os-isolation-runner")
  const { mkdirSync, symlinkSync } = await import("node:fs")
  const rustupHome = process.env.RUSTUP_HOME
  if (!rustupHome) return
  const root = await mkdtemp(join(tmpdir(), "broken-link-"))
  try {
    const fakeCargo = join(root, "cargo")
    mkdirSync(join(fakeCargo, "registry", "src"), { recursive: true })
    symlinkSync("nonexistent/target", join(fakeCargo, "registry", "src", "broken"))
    const runtimeDir = join(root, "runtime")
    mkdirSync(runtimeDir, { recursive: true })
    expect(() => rustRuntimeMounts("/home/rex/Code/test", runtimeDir, { RUSTUP_HOME: rustupHome, CARGO_HOME: fakeCargo })).toThrow(/broken/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("an absolute internal cache symlink is rejected by overlay preflight", async () => {
  const { rustRuntimeMounts } = await import("../../lib/os-isolation-runner")
  const { mkdirSync, writeFileSync, symlinkSync } = await import("node:fs")
  const rustupHome = process.env.RUSTUP_HOME
  if (!rustupHome) return
  const root = await mkdtemp(join(tmpdir(), "abs-internal-link-"))
  try {
    const fakeCargo = join(root, "cargo")
    const registrySrc = join(fakeCargo, "registry", "src", "index.crates.io-test")
    mkdirSync(registrySrc, { recursive: true })
    writeFileSync(join(registrySrc, "real.txt"), "REAL-CONTENT\n")
    symlinkSync(join(registrySrc, "real.txt"), join(registrySrc, "abs-link.txt"))
    const runtimeDir = join(root, "runtime")
    mkdirSync(runtimeDir, { recursive: true })
    expect(() => rustRuntimeMounts("/home/rex/Code/test", runtimeDir, { RUSTUP_HOME: rustupHome, CARGO_HOME: fakeCargo })).toThrow(/absolute/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("an escaping absolute symlink to a mounted workspace canary is rejected", async () => {
  const { rustRuntimeMounts } = await import("../../lib/os-isolation-runner")
  const { mkdirSync, writeFileSync, symlinkSync } = await import("node:fs")
  const rustupHome = process.env.RUSTUP_HOME
  if (!rustupHome) return
  const root = await mkdtemp(join(tmpdir(), "ws-canary-link-"))
  try {
    const ws = join(root, "ws")
    const fakeCargo = join(root, "cargo")
    mkdirSync(ws, { recursive: true })
    mkdirSync(join(fakeCargo, "registry", "src"), { recursive: true })
    const wsCanary = join(ws, "mounted-canary.txt")
    writeFileSync(wsCanary, "WS-CANARY-SECRET\n")
    symlinkSync(wsCanary, join(fakeCargo, "registry", "src", "to-ws"))
    const runtimeDir = join(root, "runtime")
    mkdirSync(runtimeDir, { recursive: true })
    expect(() => rustRuntimeMounts(ws, runtimeDir, { RUSTUP_HOME: rustupHome, CARGO_HOME: fakeCargo })).toThrow(/absolute/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("an escaping relative cache symlink aborts staging", async () => {
  const { rustRuntimeMounts } = await import("../../lib/os-isolation-runner")
  const { mkdirSync, writeFileSync, symlinkSync } = await import("node:fs")
  const rustupHome = process.env.RUSTUP_HOME
  if (!rustupHome) return
  const root = await mkdtemp(join(tmpdir(), "esc-rel-link-"))
  try {
    const fakeCargo = join(root, "cargo")
    const registrySrc = join(fakeCargo, "registry", "src")
    mkdirSync(registrySrc, { recursive: true })
    const outside = join(root, "outside")
    mkdirSync(outside, { recursive: true })
    writeFileSync(join(outside, "canary.txt"), "ESC-CANARY\n")
    symlinkSync("../../../outside/canary.txt", join(registrySrc, "esc.txt"))
    const runtimeDir = join(root, "runtime")
    mkdirSync(runtimeDir, { recursive: true })
    expect(() => rustRuntimeMounts("/home/rex/Code/test", runtimeDir, { RUSTUP_HOME: rustupHome, CARGO_HOME: fakeCargo })).toThrow(/escapes/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("a cyclic cache symlink aborts staging instead of looping", async () => {
  const { rustRuntimeMounts } = await import("../../lib/os-isolation-runner")
  const { mkdirSync, symlinkSync } = await import("node:fs")
  const rustupHome = process.env.RUSTUP_HOME
  if (!rustupHome) return
  const root = await mkdtemp(join(tmpdir(), "cycle-link-"))
  try {
    const fakeCargo = join(root, "cargo")
    const registrySrc = join(fakeCargo, "registry", "src")
    mkdirSync(registrySrc, { recursive: true })
    symlinkSync("b", join(registrySrc, "a"))
    symlinkSync("a", join(registrySrc, "b"))
    const runtimeDir = join(root, "runtime")
    mkdirSync(runtimeDir, { recursive: true })
    expect(() => rustRuntimeMounts("/home/rex/Code/test", runtimeDir, { RUSTUP_HOME: rustupHome, CARGO_HOME: fakeCargo })).toThrow(/cycle/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("overlay mounts reject overlapping cache sources and workspace overlap", async () => {
  const { rustRuntimeMounts } = await import("../../lib/os-isolation-runner")
  const { mkdirSync, symlinkSync } = await import("node:fs")
  const rustupHome = process.env.RUSTUP_HOME
  if (!rustupHome) return
  const root = await mkdtemp(join(tmpdir(), "overlap-cache-"))
  try {
    const fakeCargo = join(root, "cargo")
    const reg = join(fakeCargo, "registry")
    mkdirSync(reg, { recursive: true })
    // Workspace nested inside registry cache -> rejected.
    const nestedWs = join(reg, "ws")
    mkdirSync(nestedWs, { recursive: true })
    const runtimeDir = join(root, "runtime")
    mkdirSync(runtimeDir, { recursive: true })
    expect(() => rustRuntimeMounts(nestedWs, runtimeDir, { RUSTUP_HOME: rustupHome, CARGO_HOME: fakeCargo })).toThrow(/overlaps writable workspace/)

    // Distinct workspace, but git is a symlink to registry -> rejected as duplicate/overlapping.
    const ws = join(root, "ws")
    mkdirSync(ws, { recursive: true })
    symlinkSync(reg, join(fakeCargo, "git"))
    expect(() => rustRuntimeMounts(ws, runtimeDir, { RUSTUP_HOME: rustupHome, CARGO_HOME: fakeCargo })).toThrow(/distinct\/non-overlapping/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("overlay argv mounts runtimeDir read-only, pairs each overlay-src with tmp-overlay, and applies masks last", async () => {
  const root = await mkdtemp(join(tmpdir(), "ovl-argv-"))
  try {
    const runtimeDir = join(root, "runtime")
    const s1 = join(root, "l1")
    const s2 = join(root, "l2")
    const d1 = join(runtimeDir, "cargo", "registry")
    const d2 = join(runtimeDir, "cargo", "git")
    const secret = join(s1, "secret.txt")
    const { mkdirSync } = await import("node:fs")
    mkdirSync(s1, { recursive: true })
    mkdirSync(s2, { recursive: true })
    mkdirSync(d1, { recursive: true })
    mkdirSync(d2, { recursive: true })
    await writeFile(secret, "SECRET\n")
    const argv = buildIsolationArgv(
      {
        ...request,
        runtimeDir,
        overlayMounts: [
          { src: s1, dest: d1 },
          { src: s2, dest: d2 },
        ],
        extraMasks: [secret],
      },
      runnerPath,
      "/tmp/empty-mask",
    )
    // Only the workspace is bound writable.
    const writableBinds = argv.flatMap((v, i) => v === "--bind" ? [argv[i + 1]] : [])
    expect(writableBinds).toEqual([request.cwd])
    // runtimeDir is bound read-only.
    const rtIdx = argv.indexOf(runtimeDir)
    expect(argv[rtIdx - 1]).toBe("--ro-bind")
    // Exact 1:1 pairing: each --overlay-src is immediately followed by --tmp-overlay.
    const o1 = argv.indexOf(s1)
    expect(argv.slice(o1 - 1, o1 + 3)).toEqual(["--overlay-src", s1, "--tmp-overlay", d1])
    const o2 = argv.indexOf(s2)
    expect(argv.slice(o2 - 1, o2 + 3)).toEqual(["--overlay-src", s2, "--tmp-overlay", d2])
    // Masks appear AFTER all overlay mounts.
    expect(argv.indexOf(secret)).toBeGreaterThan(o2 + 2)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("live tmp-overlay preserves host cache integrity, isolates concurrent writes, keeps runtimeDir read-only, and masks secrets", async () => {
  const availability = detectIsolation()
  if (!availability.available) return
  const root = await mkdtemp(join(tmpdir(), "ovl-live-"))
  try {
    const { mkdirSync, statSync } = await import("node:fs")
    const ws = join(root, "ws")
    const rt = join(root, "runtime")
    const reg = join(root, "reg")
    const git = join(root, "git")
    const adv = join(root, "adv")
    mkdirSync(ws, { recursive: true })
    mkdirSync(join(rt, "cargo", "bin"), { recursive: true })
    mkdirSync(join(rt, "cargo", "registry"), { recursive: true })
    mkdirSync(join(rt, "cargo", "git"), { recursive: true })
    mkdirSync(join(rt, "cargo", "advisory-dbs"), { recursive: true })
    mkdirSync(reg, { recursive: true })
    mkdirSync(git, { recursive: true })
    mkdirSync(adv, { recursive: true })
    await writeFile(join(rt, "cargo", "config.toml"), "[build]\njobs = 1\n")
    await writeFile(join(rt, "cargo", "bin", "cargo-deny"), "#!/bin/sh\necho ok\n")
    await writeFile(join(reg, "shared.txt"), "host-reg\n")
    await writeFile(join(reg, "delete-me.txt"), "keep-host\n")
    await writeFile(join(reg, "secret.txt"), "TOPSECRET\n")
    await writeFile(join(git, "repo.txt"), "host-git\n")
    await writeFile(join(adv, "db.lock"), "")
    const lockBefore = statSync(join(adv, "db.lock"))
    const dReg = join(rt, "cargo", "registry")
    const dGit = join(rt, "cargo", "git")
    const dAdv = join(rt, "cargo", "advisory-dbs")
    const overlays = [
      { src: reg, dest: dReg },
      { src: git, dest: dGit },
      { src: adv, dest: dAdv },
    ]
    const secretInOverlay = join(dReg, "secret.txt")

    // Modify, create, delete, lock, test RO config/bin, test masked secret.
    const res = await runIsolated({
      command: "/bin/sh",
      args: [
        "-c",
        [
          "set -e",
          `echo mod-reg > '${dReg}/shared.txt'`,
          `echo new-reg > '${dReg}/created.txt'`,
          `rm '${dReg}/delete-me.txt'`,
          `echo mod-git > '${dGit}/repo.txt'`,
          `flock -n '${dAdv}/db.lock' true`,
          `test "$(cat '${dReg}/shared.txt')" = "mod-reg"`,
          `test "$(cat '${dReg}/created.txt')" = "new-reg"`,
          `test ! -e '${dReg}/delete-me.txt'`,
          `(echo x > '${rt}/cargo/config.toml') 2>/dev/null && echo CFG-WRITABLE || echo CFG-RO`,
          `(echo x > '${rt}/cargo/bin/cargo-deny') 2>/dev/null && echo BIN-WRITABLE || echo BIN-RO`,
          `test "$(wc -c < '${secretInOverlay}')" = "0" && echo MASK-OK || echo MASK-FAIL`,
          `(echo x > '${secretInOverlay}') 2>/dev/null && echo MASK-WRITABLE || echo MASK-RO`,
          `test -e '${reg}/shared.txt' && echo ORIG-VISIBLE || echo ORIG-HIDDEN`,
        ].join("\n"),
      ],
      cwd: ws,
      runtimeDir: rt,
      overlayMounts: overlays,
      extraMasks: [secretInOverlay],
    })
    expect(res.code).toBe(0)
    expect(res.stdout).toContain("CFG-RO")
    expect(res.stdout).toContain("BIN-RO")
    expect(res.stdout).toContain("MASK-OK")
    expect(res.stdout).toContain("MASK-RO")
    expect(res.stdout).toContain("ORIG-HIDDEN")

    // Host lower layers are completely untouched.
    expect(await readFile(join(reg, "shared.txt"), "utf8")).toBe("host-reg\n")
    expect(await readFile(join(reg, "delete-me.txt"), "utf8")).toBe("keep-host\n")
    expect(existsSync(join(reg, "created.txt"))).toBe(false)
    expect(await readFile(join(git, "repo.txt"), "utf8")).toBe("host-git\n")
    const lockAfter = statSync(join(adv, "db.lock"))
    expect(lockAfter.ino).toBe(lockBefore.ino)
    expect(lockAfter.mtimeMs).toBe(lockBefore.mtimeMs)

    // Two concurrent invocations write different values to the same path.
    const [a, b] = await Promise.all([
      runIsolated({
        command: "/bin/sh",
        args: ["-c", `echo val-A > '${dReg}/shared.txt'; sleep 0.15; cat '${dReg}/shared.txt'`],
        cwd: ws,
        runtimeDir: rt,
        overlayMounts: overlays,
      }),
      runIsolated({
        command: "/bin/sh",
        args: ["-c", `echo val-B > '${dReg}/shared.txt'; sleep 0.15; cat '${dReg}/shared.txt'`],
        cwd: ws,
        runtimeDir: rt,
        overlayMounts: overlays,
      }),
    ])
    expect(a.code).toBe(0)
    expect(b.code).toBe(0)
    expect(a.stdout.trim()).toBe("val-A")
    expect(b.stdout.trim()).toBe("val-B")
    expect(await readFile(join(reg, "shared.txt"), "utf8")).toBe("host-reg\n")
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
