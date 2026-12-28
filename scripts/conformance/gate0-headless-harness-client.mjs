import { make } from "../../node_modules/.cache/orchestration-conformance/runtime/node_modules/@opencode/client/dist/promise/client.js"

const baseUrl = process.env.GATE0_BASE_URL
const directory = process.env.GATE0_WORKSPACE
const password = process.env.GATE0_PASSWORD
if (!baseUrl || !directory || !password) throw new Error("Gate 0 headless harness probe environment is incomplete")

const api = make({ baseUrl, headers: { authorization: `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}` } })
const unauthenticatedAPI = make({ baseUrl })
const unauthenticatedInfo = await unauthenticatedAPI.server.info().then(
  (value) => ({ accepted: true, version: value.version }),
  (error) => ({ accepted: false, error: error?.name ?? "request rejected" }),
)
const sessionListResponse = await fetch(`${baseUrl}/session?directory=${encodeURIComponent(directory)}`)
const sessionListContentType = sessionListResponse.headers.get("content-type")
const sessionListHTMLFallback = sessionListContentType?.includes("text/html") ?? false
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

const info = await api.server.info()
if (!info.version.startsWith("2.")) throw new Error(`expected OpenCode 2.x, received ${info.version}`)
await api.location.get({ location: { directory } })
const session = await api.session.create({
  location: { directory },
  title: "Gate 0 actual harness tool headless conformance",
  agent: "conformance",
})
sessionID = session.id
const prompt = api.session.prompt({
  sessionID,
  text: "Call harness_context once and report the available agent names. Probe marker T02_HARNESS_CONTEXT.",
}).then(() => null, (error) => ({ error: error instanceof Error ? error.message : String(error) }))
const outcome = await Promise.race([
  terminal,
  new Promise((_, reject) => setTimeout(() => reject(new Error("headless harness tool watchdog expired")), 30_000)),
])
void prompt
controller.abort()
await eventReader

const toolSuccess = events.some((event) => event.type === "session.tool.success")
const promptDelivered = events.some((event) => event.type === "session.inbox.delivered")
const permissionAsk = events.some((event) => event.type === "permission.asked")
const mcpActivity = events.some((event) => ["mcp.status.changed", "experimental.mcp.event"].includes(event.type))
const failed = outcome.type !== "session.execution.succeeded"
const harnessContextReported = JSON.stringify(events).includes("available_agents")
console.log(JSON.stringify({
  runtime: info.version,
  unauthenticatedServerInfoAccepted: unauthenticatedInfo.accepted,
  unauthenticatedServerInfoError: unauthenticatedInfo.error,
  sessionListHTMLFallback,
  sessionID,
  eventTypes: events.map((event) => event.type),
  toolSuccess,
  promptDelivered,
  permissionAsk,
  mcpActivity,
  terminalEvent: outcome.type,
  harnessContextReported,
}, null, 2))
if (unauthenticatedInfo.accepted || !toolSuccess || !promptDelivered || permissionAsk || mcpActivity || failed || !harnessContextReported) {
  throw new Error("headless harness tool lifecycle did not meet Gate 0 T-02")
}
