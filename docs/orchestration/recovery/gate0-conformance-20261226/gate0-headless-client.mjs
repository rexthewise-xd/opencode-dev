import { make } from "../../node_modules/.cache/orchestration-conformance/runtime/node_modules/@opencode/client/dist/promise/client.js"
import { readFileSync } from "node:fs"

const baseUrl = process.env.GATE0_BASE_URL
const directory = process.env.GATE0_WORKSPACE
const serverLog = process.env.GATE0_SERVER_LOG
if (!baseUrl || !directory || !serverLog) {
  throw new Error("GATE0_BASE_URL, GATE0_WORKSPACE, and GATE0_SERVER_LOG are required")
}
const password = process.env.GATE0_PASSWORD ?? readFileSync(serverLog, "utf8").match(/^server password (\S+)/m)?.[1]
if (!password) throw new Error("OpenCode server log has no generated local password")

const api = make({
  baseUrl,
  headers: { authorization: `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}` },
})
const events = []
let sessionID = ""
let terminal = false
const controller = new AbortController()

const eventReader = (async () => {
  for await (const event of api.event.subscribe({}, { signal: controller.signal })) {
    const id = event.data?.sessionID ?? event.data?.info?.id ?? ""
    events.push({ type: event.type, sessionID: id, data: event.data ?? null })
    if (event.type === "permission.asked" || event.type === "mcp.status.changed") {
      console.info(JSON.stringify({ observed: event.type, data: event.data ?? null }))
    }
    if (sessionID && id === sessionID && ["session.idle", "session.execution.succeeded", "session.execution.failed", "session.execution.interrupted"].includes(event.type)) {
      terminal = true
      break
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
  title: "Gate 0 headless tool conformance",
  agent: "conformance",
})
sessionID = session.id
await api.session.prompt({
  sessionID,
  text: "Use orchestration_conformance_echo with value probe-ok, then report the returned value.",
})

const deadline = Date.now() + 30_000
while (!terminal && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 50))
if (!terminal) controller.abort()
await eventReader

const forSession = events.filter((event) => event.sessionID === sessionID)
const toolSuccess = forSession.some((event) => event.type === "session.tool.success")
const created = forSession.some((event) => event.type === "session.created")
const promptDelivered = forSession.some((event) => event.type === "session.inbox.delivered")
const succeeded = forSession.some((event) => event.type === "session.execution.succeeded")
const permissionAsk = events.some((event) => event.type === "permission.asked" && event.sessionID === sessionID)
const mcpActivity = events.some((event) => event.type === "mcp.status.changed" || event.type === "experimental.mcp.event")
const failed = forSession.some((event) => ["session.execution.failed", "session.execution.interrupted"].includes(event.type))
const eventText = JSON.stringify(forSession)
const toolResultReported = eventText.includes("probe-ok")
const finalResponseReported = eventText.includes("CONFORMANCE_TOOL_RESULT_OK")

console.log(JSON.stringify({
  runtime: info.version,
  sessionID,
  eventTypes: forSession.map((event) => event.type),
  toolSuccess,
  created,
  promptDelivered,
  succeeded,
  permissionAsk,
  mcpActivity,
  failed,
  toolResultReported,
  finalResponseReported,
  terminal,
}, null, 2))

if (!terminal || !toolSuccess || !created || !promptDelivered || !succeeded || permissionAsk || mcpActivity || failed || !toolResultReported || !finalResponseReported) {
  throw new Error("Gate 0 headless lifecycle did not satisfy the expected event contract")
}
