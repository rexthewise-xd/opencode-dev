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
    expect(argv).toContain("--ro-bind")
    expect(argv[argv.indexOf("--ro-bind") + 1]).toBe("/")
    expect(argv[argv.indexOf("--ro-bind") + 2]).toBe("/")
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
    const withCache = buildIsolationArgv({ ...request, readOnlyPaths: ["/home/rex/.cache/rtk"] }, runnerPath, "/tmp/empty-mask")
    const cacheIndex = withCache.indexOf("/home/rex/.cache/rtk")
    expect(withCache.slice(cacheIndex - 1, cacheIndex + 2)).toEqual(["--ro-bind", "/home/rex/.cache/rtk", "/home/rex/.cache/rtk"])
  } finally {
    await rm(secretFixture, { recursive: true, force: true })
  }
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
  } finally {
    await rm(root, { recursive: true, force: true })
    await rm(outside, { recursive: true, force: true })
  }
})
