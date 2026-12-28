import { spawn } from "node:child_process"
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { createServer } from "node:net"
import { randomBytes } from "node:crypto"
import { basename } from "node:path"

const root = resolve(new URL("../..", import.meta.url).pathname)
const cacheRoot = join(root, "node_modules/.cache/orchestration-conformance/runs")
const runID = `gate0-permissions-${new Date().toISOString().replaceAll(":", "-")}`
const runtimeRoot = join(cacheRoot, runID)
const workspace = await mkdtemp(join(tmpdir(), "opencode-gate0-permissions-"))
const logFile = join(runtimeRoot, "server.log")
const mockLogFile = join(runtimeRoot, "mock.log")
const mockBLogFile = join(runtimeRoot, "mock-b.log")
const candidate = process.env.GATE0_CANDIDATE ?? join(root, "node_modules/.cache/orchestration-conformance/bin/opencode")
const clientScript = resolve(process.argv[2] ?? join(root, "scripts/conformance/gate0-permissions-client.mjs"))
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
  child.stdout.on("data", (chunk) => chunks.push(chunk))
  child.stderr.on("data", (chunk) => chunks.push(chunk))
  child.on("close", async () => writeFile(logPath, Buffer.concat(chunks)))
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
await writeFile(join(workspace, "allowed.txt"), "before\n")
await writeFile(join(workspace, "other.txt"), "outside\n")
await mkdir(join(workspace, "src"), { recursive: true })
await writeFile(join(workspace, "src/allowed.ts"), "export const before = true\n")
await writeFile(join(workspace, "opencode.json"), JSON.stringify({
  model: "mock/mock-tool-model",
  providers: {
    mock: {
      package: "@opencode/ai/providers/openai-compatible",
      settings: { baseURL: "http://127.0.0.1:0/v1" },
      models: {
        "mock-tool-model": {
          name: "Local Gate 0 Permission Fixture",
          limit: { context: 8192, output: 512 },
          capabilities: { toolCall: true, inputText: true, outputText: true },
        },
      },
      env: ["MOCK_API_KEY"],
    },
  },
  agents: {
    conformance: {
      description: "Isolated permission contract probe",
      mode: "primary",
      model: "mock/mock-tool-model",
      system: "Use the requested built-in file tool once, then report its result.",
    },
  },
  mcp: { servers: {} },
}, null, 2))

const [apiPort, mockPort] = await Promise.all([freePort(), freePort()])
const routePort = await freePort()
const baseUrl = `http://127.0.0.1:${apiPort}`
const password = randomBytes(32).toString("base64url")
const projectConfig = JSON.parse(await readFile(join(workspace, "opencode.json"), "utf8"))
projectConfig.providers.mock.settings.baseURL = `http://127.0.0.1:${mockPort}/v1`
if (["gate0-output-client.mjs", "gate0-routing-client.mjs", "gate0-headless-client.mjs", "gate0-headless-harness-client.mjs"].includes(basename(clientScript))) {
  const pluginRoot = join(root, "node_modules/.cache/orchestration-conformance/runtime/plugins")
  projectConfig.plugins = [join(pluginRoot, "harness-tools"), join(pluginRoot, "canary")]
  projectConfig.agents.conformance.permissions = [
    { action: "*", resource: "*", effect: "deny" },
    ...(basename(clientScript) === "gate0-headless-harness-client.mjs"
      ? [{ action: "harness_context", resource: "*", effect: "allow" }]
      : [{ action: "orchestration_conformance_echo", resource: "*", effect: "allow" }]),
  ]
}
if (basename(clientScript) === "gate0-routing-client.mjs") {
  const model = (baseURL, variant, modelID) => ({
    package: "@opencode/ai/providers/openai-compatible",
    settings: { baseURL },
    models: {
      route: {
        modelID,
        name: "Local Gate 0 Routing Fixture",
        limit: { context: 8192, output: 512 },
        capabilities: { toolCall: true, inputText: true, outputText: true },
        variants: [{ id: variant }],
      },
    },
    env: ["MOCK_API_KEY"],
  })
  projectConfig.model = "mock-a/route"
  projectConfig.providers = {
    "mock-a": model(`http://127.0.0.1:${mockPort}/v1`, "fast", "wire-a"),
    "mock-b": model(`http://127.0.0.1:${routePort}/v1`, "deep", "wire-b"),
  }
  projectConfig.agents.conformance.model = "mock-a/route"
}
await writeFile(join(workspace, "opencode.json"), JSON.stringify(projectConfig, null, 2))
let mock
let mockB
let server
let succeeded = false
try {
  mock = spawnLogged(process.execPath, [mockScript], {
    ...process.env,
    GATE0_MOCK_PORT: String(mockPort),
  }, mockLogFile)
  if (basename(clientScript) === "gate0-routing-client.mjs") {
    mockB = spawnLogged(process.execPath, [mockScript], {
      ...process.env,
      GATE0_MOCK_PORT: String(routePort),
    }, mockBLogFile)
  }
  server = spawnLogged(candidate, ["serve", "--hostname", "127.0.0.1", "--port", String(apiPort)], {
    PATH: process.env.PATH,
    HOME: join(runtimeRoot, "home"),
    XDG_CONFIG_HOME: join(runtimeRoot, "config"),
    XDG_DATA_HOME: join(runtimeRoot, "data"),
    XDG_CACHE_HOME: join(runtimeRoot, "cache"),
    XDG_STATE_HOME: join(runtimeRoot, "state"),
    OPENCODE_DB: join(runtimeRoot, "data/opencode/gate0-permissions.sqlite"),
    OPENCODE_CONFIG_DIR: workspace,
    OPENCODE_PASSWORD: password,
    MOCK_API_KEY: "local-conformance-only",
    GATE0_MOCK_PORT: String(mockPort),
  }, logFile)
  await waitUntil(async () => {
    const mockText = Buffer.concat(mock.chunks).toString()
    const serverText = Buffer.concat(server.chunks).toString()
    const mockBReady = !mockB || Buffer.concat(mockB.chunks).toString().includes("mock.listening")
    return mockText.includes("mock.listening") && mockBReady && serverText.includes("server listening on")
  }, 20_000, "isolated candidate API and provider")
  await writeFile(logFile, Buffer.concat(server.chunks))
  const client = spawn("bun", [clientScript], {
    cwd: root,
    env: {
      ...process.env,
      GATE0_BASE_URL: baseUrl,
      GATE0_WORKSPACE: workspace,
      GATE0_SERVER_LOG: logFile,
      GATE0_PASSWORD: password,
    },
    stdio: "inherit",
  })
  const result = await new Promise((resolvePromise, reject) => {
    const timer = setTimeout(() => {
      client.kill("SIGTERM")
      reject(new Error("permission probe client exceeded 100-second watchdog"))
    }, 100_000)
    client.once("error", reject)
    client.once("close", (code, signal) => {
      clearTimeout(timer)
      if (code === 0) resolvePromise({ code, signal })
      else reject(new Error(`permission probe client exited code=${code} signal=${signal}`))
    })
  })
  succeeded = result.code === 0
  console.info(JSON.stringify({ runtimeRoot, workspace, result }))
} finally {
  for (const processInfo of [server, mock, mockB]) {
    if (!processInfo?.child || processInfo.child.exitCode !== null) continue
    processInfo.child.kill("SIGTERM")
  }
  for (const processInfo of [server, mock, mockB]) {
    if (!processInfo?.child || processInfo.child.exitCode !== null) continue
    await new Promise((resolvePromise) => processInfo.child.once("close", resolvePromise))
  }
  for (const processInfo of [server, mock, mockB]) {
    if (processInfo?.chunks) {
      const target = processInfo === server ? logFile : processInfo === mockB ? mockBLogFile : mockLogFile
      await writeFile(target, Buffer.concat(processInfo.chunks).toString().replace(/server password \S+/g, "server password [scrubbed]"))
    }
  }
  if (succeeded) await rm(workspace, { recursive: true, force: true })
  else console.error(`Preserved failed permission fixture at ${workspace}; runtime logs at ${runtimeRoot}`)
}
