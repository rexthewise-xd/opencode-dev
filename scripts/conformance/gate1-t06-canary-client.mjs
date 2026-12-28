import { make } from "../../node_modules/.cache/orchestration-conformance/runtime/node_modules/@opencode/client/dist/promise/client.js"
import { readFile } from "node:fs/promises"

const baseUrl = process.env.GATE0_BASE_URL
const directory = process.env.GATE0_WORKSPACE
const password = process.env.GATE0_PASSWORD
const serverLog = process.env.GATE0_SERVER_LOG
if (!baseUrl || !directory || !password || !serverLog) throw new Error("Gate 1 T-06 probe environment is incomplete")

const api = make({ baseUrl, headers: { authorization: `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}` } })
const info = await api.server.info()
if (!info.version.startsWith("2.")) throw new Error(`expected OpenCode 2.x, received ${info.version}`)
await api.location.get({ location: { directory } })

// Drive one real session: plugin setup runs when the session is executed, so the
// canary's fail-closed decision shows up as harness tools being unavailable.
const events = []
const controller = new AbortController()
let sessionID = ""
let terminalResolve
const terminal = new Promise((resolve) => { terminalResolve = resolve })
const eventReader = (async () => {
  for await (const event of api.event.subscribe({}, { signal: controller.signal })) {
    const data = event.data ?? {}
    const id = data.sessionID ?? data.info?.id ?? ""
    if (sessionID && id === sessionID) {
      events.push({ type: event.type, data })
      if (["session.execution.succeeded", "session.execution.failed", "session.execution.interrupted"].includes(event.type)) {
        terminalResolve(event)
        break
      }
    }
  }
})().catch((error) => {
  if (!controller.signal.aborted) throw error
})

const session = await api.session.create({
  location: { directory },
  title: "T-06 canary contract probe",
  agent: "conformance",
})
sessionID = session.id
const prompt = api.session.prompt({
  sessionID,
  text: "Call harness_context once and report the result. Probe marker T06_CANARY.",
}).then(() => null, (error) => ({ error: error instanceof Error ? error.message : String(error) }))
const outcome = await Promise.race([
  terminal,
  new Promise((_, reject) => setTimeout(() => reject(new Error("T-06 headless watchdog expired")), 30_000)),
])
void prompt
controller.abort()
await eventReader

const harnessToolCalled = events.some((event) =>
  ["session.tool.success", "session.tool.failed"].includes(event.type)
  && String(event.data?.tool ?? event.data?.name ?? "").startsWith("harness_"),
)
const harnessContextSucceeded = events.some((event) =>
  event.type === "session.tool.success"
  && String(event.data?.tool ?? event.data?.name ?? "").includes("harness_context"),
)
// A healthy canary logs its registration; a failed canary logs a warning instead.
const serverLogText = await readFile(serverLog, "utf8")
const canaryRegistered = /\[harness-tools\] registered \d+ v2 tools; policy [0-9a-f]{12}/.test(serverLogText)

console.log(JSON.stringify({
  runtime: info.version,
  sessionID,
  eventTypes: events.map((event) => event.type),
  terminalEvent: outcome.type,
  harnessToolCalled,
  harnessContextSucceeded,
  canaryRegistered,
}, null, 2))

const expected = process.env.GATE0_T06_EXPECT
if (expected === "fail-closed") {
  if (harnessToolCalled || harnessContextSucceeded) {
    throw new Error("T-06 failed: harness tools were callable despite a failed guard canary")
  }
} else if (!harnessContextSucceeded && !canaryRegistered) {
  throw new Error("T-06 control failed: healthy canary did not register the harness tools")
}
