import { make } from "../../node_modules/.cache/orchestration-conformance/runtime/node_modules/@opencode/client/dist/promise/client.js"
import { readFileSync } from "node:fs"
import { readFile } from "node:fs/promises"
import { join } from "node:path"

const baseUrl = process.env.GATE0_BASE_URL
const directory = process.env.GATE0_WORKSPACE
const serverLog = process.env.GATE0_SERVER_LOG
if (!baseUrl || !directory || !serverLog) throw new Error("Gate 0 permission probe environment is incomplete")
const password = process.env.GATE0_PASSWORD ?? readFileSync(serverLog, "utf8").match(/^server password (\S+)/m)?.[1]
if (!password) throw new Error("OpenCode server log has no generated local password")

const api = make({
  baseUrl,
  headers: { authorization: `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}` },
})
const events = []
const terminalWaiters = new Map()
const completedSessions = new Set()
const controller = new AbortController()
const eventReader = (async () => {
  for await (const event of api.event.subscribe({}, { signal: controller.signal })) {
    const data = event.data ?? {}
    const sessionID = data.sessionID ?? data.info?.id ?? ""
    events.push({ type: event.type, sessionID, data })
    if (["session.created", "session.tool.success", "session.tool.failed", "permission.asked", "session.execution.succeeded", "session.execution.failed"].includes(event.type)) {
      console.error(JSON.stringify({ observed: event.type, sessionID, data }))
    }
    if (event.type === "permission.asked") {
      await api.permission.reply({
        sessionID: data.sessionID,
        requestID: data.id,
        decision: "reject",
        message: "Gate 0 probe rejects all unexpected permission asks.",
      })
    }
    if (sessionID && ["session.execution.succeeded", "session.execution.failed", "session.execution.interrupted"].includes(event.type)) {
      if (terminalWaiters.has(sessionID)) completedSessions.add(sessionID)
      terminalWaiters.get(sessionID)?.(event)
      if (completedSessions.size === 4) break
    }
  }
})().catch((error) => {
  if (!controller.signal.aborted) throw error
})

const info = await api.server.info()
if (!info.version.startsWith("2.")) throw new Error(`expected OpenCode 2.x, received ${info.version}`)
await api.location.get({ location: { directory } })
const parent = await api.session.create({
  location: { directory },
  title: "Gate 0 permission inheritance parent",
  agent: "conformance",
  permissions: [{ action: "*", resource: "*", effect: "allow" }],
})
const childRules = [
  { action: "*", resource: "*", effect: "deny" },
  { action: "read", resource: "allowed.txt", effect: "allow" },
  { action: "edit", resource: "allowed.txt", effect: "allow" },
]

async function invoke(marker) {
  const session = await api.session.create({
    location: { directory },
    parentID: parent.id,
    title: `Gate 0 permissions ${marker}`,
    agent: "conformance",
    permissions: childRules,
  })
  console.error(JSON.stringify({ created: marker, sessionID: session.id }))
  const terminal = new Promise((resolve, reject) => {
    terminalWaiters.set(session.id, resolve)
    setTimeout(() => reject(new Error(`session ${session.id} timed out`)), 20_000).unref()
  })
  const prompt = api.session.prompt({ sessionID: session.id, text: `Run the requested operation ${marker} and report the result.` })
    .then(() => ({ error: null }), (error) => ({ error: error instanceof Error ? error.message : String(error) }))
  const outcome = await terminal
  console.error(JSON.stringify({ terminal: marker, outcome: outcome.type }))
  void prompt
  terminalWaiters.delete(session.id)
  return { sessionID: session.id, outcome: outcome.type }
}

const runs = []
for (const marker of ["T03_READ_ALLOWED", "T03_READ_OUTSIDE", "T03_EDIT_ALLOWED", "T03_EDIT_OUTSIDE"]) {
  runs.push({ marker, ...(await invoke(marker)) })
}
controller.abort()
await eventReader

const sessionIDs = new Set(runs.map((run) => run.sessionID))
const probeEvents = events.filter((event) => sessionIDs.has(event.sessionID))
const observedToolEvents = probeEvents.filter((event) => event.type.startsWith("session.tool."))
const permissions = probeEvents.filter((event) => event.type.startsWith("permission."))
const allowedRead = probeEvents.some((event) => event.sessionID === runs[0].sessionID && event.type === "session.tool.success")
const blockedRead = probeEvents.some((event) => event.sessionID === runs[1].sessionID && event.type === "session.tool.failed" && event.data.error?.type === "permission.rejected")
const allowedEdit = probeEvents.some((event) => event.sessionID === runs[2].sessionID && event.type === "session.tool.success")
const blockedEdit = probeEvents.some((event) => event.sessionID === runs[3].sessionID && event.type === "session.tool.failed" && event.data.error?.type === "permission.rejected")
const allowedText = await readFile(join(directory, "allowed.txt"), "utf8")
const outsideText = await readFile(join(directory, "other.txt"), "utf8")
const result = {
  runtime: info.version,
  parentSessionID: parent.id,
  childRules,
  runs,
  allowedRead,
  blockedRead,
  allowedEdit,
  blockedEdit,
  permissions,
  toolEvents: observedToolEvents.map((event) => ({
    type: event.type,
    sessionID: event.sessionID,
    errorType: event.data.error?.type,
    error: event.data.error?.message,
    result: event.data.content?.[0]?.text,
  })),
  allowedText,
  outsideText,
}
console.log(JSON.stringify(result, null, 2))
if (!allowedRead || !blockedRead || !allowedEdit || !blockedEdit || permissions.length > 0 || allowedText !== "after\n" || outsideText !== "outside\n") {
  throw new Error("parent/child permission inheritance conformance failed")
}
