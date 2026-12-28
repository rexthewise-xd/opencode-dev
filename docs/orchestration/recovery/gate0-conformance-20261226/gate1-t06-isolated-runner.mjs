import { spawn } from "node:child_process"
import { appendFileSync, writeFileSync } from "node:fs"
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { createServer } from "node:net"
import { randomBytes } from "node:crypto"

const root = resolve(new URL("../..", import.meta.url).pathname)
const cacheRoot = join(root, "node_modules/.cache/orchestration-conformance/runs")
const scenario = String(process.env.GATE0_T06_SCENARIO ?? "fail-closed")
const runID = `gate1-t06-${scenario}-${new Date().toISOString().replaceAll(":", "-")}`
const runtimeRoot = join(cacheRoot, runID)
const workspace = await mkdtemp(join(tmpdir(), `opencode-gate1-t06-${scenario}-`))
const logFile = join(runtimeRoot, "server.log")
const mockLogFile = join(runtimeRoot, "mock.log")
const candidate = process.env.GATE0_CANDIDATE ?? join(root, "node_modules/.cache/orchestration-conformance/bin/opencode")
const clientScript = resolve(process.argv[2] ?? join(root, "scripts/conformance/gate1-t06-canary-client.mjs"))
const mockScript = join(root, "scripts/conformance/gate0-mock-server.mjs")

async function freePort() {
  const server = createServer()
  await new Promise((resolvePromise, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolvePromise))
  const port = server.address().port
  await new Promise((resolvePromise, reject) => server.close((error) => error ? reject(error) : resolvePromise()))
  return port
}

function spawnLogged(command, args, env, logPath) {
  const child = spawn(command, args, { cwd: workspace, env, stdio: ["ignore", "pipe", "pipe"] })
  const chunks = []
  // Stream to disk as output arrives: the probe client reads this log while the
  // server is still running, so a close-time snapshot would be stale.
  const append = (chunk) => {
    chunks.push(chunk)
    appendFileSync(logPath, chunk)
  }
  writeFileSync(logPath, "")
  child.stdout.on("data", append)
  child.stderr.on("data", append)
  return { child, chunks }
}

async function waitUntil(predicate, milliseconds, label) {
  const deadline = Date.now() + milliseconds
  while (Date.now() < deadline) {
    if (await predicate()) return
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 100))
  }
  throw new Error(`${label} did not become ready`)
}

await mkdir(runtimeRoot, { recursive: true })
for (const path of ["home", "config/opencode", "data/opencode", "cache/opencode", "state/opencode"]) {
  await mkdir(join(runtimeRoot, path), { recursive: true })
}
const pluginRoot = join(root, "node_modules/.cache/orchestration-conformance/runtime/plugins")
// Absolute plugin paths match the proven Gate 0 conformance workspace shape.
const absolutePlugin = (name) => join(pluginRoot, name)
const [apiPort, mockPort] = await Promise.all([freePort(), freePort()])
const baseUrl = `http://127.0.0.1:${apiPort}`
const password = randomBytes(32).toString("base64url")
const projectConfig = {
  model: "mock/mock-tool-model",
  providers: {
    mock: {
      package: "@opencode/ai/providers/openai-compatible",
      settings: { baseURL: `http://127.0.0.1:${mockPort}/v1`, apiKey: "local-conformance-only" },
      models: {
        "mock-tool-model": {
          name: "Local Gate 1 T-06 Fixture",
          modelID: "mock-tool-model",
          limit: { context: 8192, output: 512 },
          capabilities: { tools: true, input: ["text"], output: ["text"] },
        },
      },
      env: ["MOCK_API_KEY"],
    },
  },
  agents: {
    conformance: {
      description: "Isolated T-06 canary contract probe",
      mode: "primary",
      model: "mock/mock-tool-model",
      system: "Run the probe and report.",
    },
  },
  mcp: { servers: {} },
}

if (scenario === "fail-closed") {
  // Malformed permission configuration: the conformance agent's profile is
  // unreadable, so the guard canary must fail closed and register no tools and
  // dispatch no session.
  projectConfig.plugins = [absolutePlugin("harness-tools")]
  projectConfig.agents.conformance.permissions = "this is not a valid array"
} else {
  // Healthy control: the same plugin with readable declared permissions.
  // Deny first, specific allows after: this runtime applies last-match
  // precedence, so a trailing catch-all deny would win.
  projectConfig.plugins = [absolutePlugin("harness-tools"), absolutePlugin("canary")]
  projectConfig.agents.conformance.permissions = [
    { action: "*", resource: "*", effect: "deny" },
    { action: "harness_context", resource: "*", effect: "allow" },
    { action: "harness_inspect", resource: "*", effect: "allow" },
  ]
}
await writeFile(join(workspace, "opencode.json"), JSON.stringify(projectConfig, null, 2))
// The guard canary reads Markdown profiles from <configRoot>/agents. The
// conformance agent profile is the policy source it must accept or reject.
await mkdir(join(workspace, "agents"), { recursive: true })
await writeFile(join(workspace, "agents", "conformance.md"), scenario === "fail-closed"
// Malformed permission configuration: no readable permission rules.
? ["---", "description: broken conformance profile", "---", "# Conformance"].join("\n")
: [
    "---",
    "description: isolated conformance profile",
    "permissions:",
    "  - action: \"harness_context\"",
    "    resource: \"*\"",
    "    effect: allow",
    "  - action: \"harness_inspect\"",
    "    resource: \"*\"",
    "    effect: allow",
    "---",
    "# Conformance",
  ].join("\n"))

let server
let mock
let succeeded = false
try {
mock = spawnLogged(process.execPath, [mockScript], { ...process.env, GATE0_MOCK_PORT: String(mockPort) }, mockLogFile)
  server = spawnLogged(candidate, ["serve", "--hostname", "127.0.0.1", "--port", String(apiPort)], {
    PATH: process.env.PATH,
    HOME: join(runtimeRoot, "home"),
    XDG_CONFIG_HOME: join(runtimeRoot, "config"),
    XDG_DATA_HOME: join(runtimeRoot, "data"),
    XDG_CACHE_HOME: join(runtimeRoot, "cache"),
    XDG_STATE_HOME: join(runtimeRoot, "state"),
    OPENCODE_DB: join(runtimeRoot, "data/opencode/gate1-t06.sqlite"),
    OPENCODE_CONFIG_DIR: workspace,
    OPENCODE_PASSWORD: password,
    MOCK_API_KEY: "local-conformance-only",
    GATE0_MOCK_PORT: String(mockPort),
  }, logFile)
  await waitUntil(async () => {
    const mockText = Buffer.concat(mock.chunks).toString()
    const serverText = Buffer.concat(server.chunks).toString()
    // The harness-tools plugin may throw at setup; the server must still bind.
    // The canary's decision is asserted by the client from the saved log; here
    // only the listener and mock provider readiness are required, so a plugin
    // that stays silent cannot deadlock startup.
    return mockText.includes("mock.listening") && serverText.includes("server listening on")
  }, 20_000, "isolated candidate API and provider")
  // Give asynchronous plugin setup a bounded window to log its decision.
  await new Promise((resolvePromise) => setTimeout(resolvePromise, 3_000))
  await writeFile(logFile, Buffer.concat(server.chunks))
  const client = spawn("bun", [clientScript], {
    cwd: root,
    env: {
      ...process.env,
      GATE0_BASE_URL: baseUrl,
      GATE0_WORKSPACE: workspace,
      GATE0_SERVER_LOG: logFile,
      GATE0_PASSWORD: password,
      GATE0_T06_EXPECT: scenario === "fail-closed" ? "fail-closed" : "healthy",
    },
    stdio: ["ignore", "inherit", "pipe"],
  })
  client.stderr.on("data", (chunk) => process.stderr.write(chunk))
  const result = await new Promise((resolvePromise, reject) => {
    const timer = setTimeout(() => {
      client.kill("SIGTERM")
      reject(new Error("T-06 probe client exceeded 60-second watchdog"))
    }, 60_000)
    client.once("error", reject)
    client.once("close", (code, signal) => {
      clearTimeout(timer)
      if (code === 0) resolvePromise({ code, signal })
      else reject(new Error(`T-06 probe client exited code=${code} signal=${signal}`))
    })
  })
  succeeded = result.code === 0
  console.info(JSON.stringify({ runtimeRoot, workspace, scenario, result }))
} finally {
  for (const processInfo of [server, mock]) {
    if (!processInfo?.child || processInfo.child.exitCode !== null) continue
    processInfo.child.kill("SIGTERM")
  }
  for (const processInfo of [server, mock]) {
    if (!processInfo?.child || processInfo.child.exitCode !== null) continue
    await new Promise((resolvePromise) => processInfo.child.once("close", resolvePromise))
  }
  for (const processInfo of [server, mock]) {
    if (processInfo?.chunks) {
      // Logs are written incrementally by spawnLogged; only scrub the saved copy.
      const target = processInfo === server ? logFile : mockLogFile
      await writeFile(target, Buffer.concat(processInfo.chunks).toString().replace(/server password \S+/g, "server password [scrubbed]"))
    }
  }
  if (succeeded) await rm(workspace, { recursive: true, force: true })
  else console.error(`Preserved failed T-06 fixture at ${workspace}; runtime logs at ${runtimeRoot}`)
}
