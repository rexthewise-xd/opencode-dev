import { make } from "../../node_modules/.cache/orchestration-conformance/runtime/node_modules/@opencode/client/dist/promise/client.js"
import { readFileSync } from "node:fs"

const baseUrl = process.env.GATE0_BASE_URL
const directory = process.env.GATE0_WORKSPACE
const serverLog = process.env.GATE0_SERVER_LOG
if (!baseUrl || !directory || !serverLog) throw new Error("Gate 0 routing environment is incomplete")
const password = process.env.GATE0_PASSWORD ?? readFileSync(serverLog, "utf8").match(/^server password (\S+)/m)?.[1]
if (!password) throw new Error("OpenCode server log has no generated local password")

const api = make({
  baseUrl,
  headers: { authorization: `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}` },
})
const events = []
const terminalWaiters = new Map()
const controller = new AbortController()
let closeAfterSessionID = ""
const eventReader = (async () => {
  for await (const event of api.event.subscribe({}, { signal: controller.signal })) {
    const sessionID = event.data?.sessionID ?? ""
    events.push({ type: event.type, sessionID, data: event.data ?? null })
    if (sessionID && ["session.execution.succeeded", "session.execution.failed", "session.execution.interrupted"].includes(event.type)) {
      terminalWaiters.get(sessionID)?.(event)
      if (sessionID === closeAfterSessionID) break
    }
  }
})().catch((error) => {
  if (!controller.signal.aborted) throw error
})

const info = await api.server.info()
if (!info.version.startsWith("2.")) throw new Error(`expected OpenCode 2.x, received ${info.version}`)
await api.location.get({ location: { directory } })

async function invoke(route) {
  const assignmentID = route.assignmentID ?? "assignment-" + route.providerID + "-" + route.id
  const session = await api.session.create({
    location: { directory },
    title: `[${assignmentID}] Gate 0 model route ${route.providerID}/${route.id}#${route.variant}`,
    agent: "conformance",
    model: { providerID: route.providerID, id: route.id, variant: route.variant },
    metadata: { opencodeDevAssignmentID: assignmentID },
  })
  const terminal = new Promise((resolve, reject) => {
    terminalWaiters.set(session.id, resolve)
    setTimeout(() => reject(new Error(`session ${session.id} did not reach a terminal event`)), 30_000).unref()
  })
  await api.session.prompt({ sessionID: session.id, text: "Invoke the conformance echo tool and report its result." })
  const outcome = await terminal
  terminalWaiters.delete(session.id)
  const actualModels = events.filter((event) => event.sessionID === session.id && event.type === "session.step.started")
    .map((event) => event.data.model)
  const createdEvent = events.find((event) => event.sessionID === session.id && event.type === "session.created")
  return {
    assignmentID,
    assignmentLinked: createdEvent?.data.metadata?.opencodeDevAssignmentID === assignmentID,
    providerID: route.providerID,
    id: route.id,
    variant: route.variant,
    sessionID: session.id,
    terminalEvent: outcome.type,
    terminalData: outcome.data,
    actualModels,
  }
}

const routes = [
  { assignmentID: "assignment-mock-a-fast", providerID: "mock-a", id: "route", variant: "fast" },
  { assignmentID: "assignment-mock-b-deep", providerID: "mock-b", id: "route", variant: "deep" },
]
const results = []
for (const route of routes) results.push({ route, ...(await invoke(route)) })

let unavailableError = ""
try {
  const unavailable = await api.session.create({
    location: { directory },
    title: "Gate 0 unavailable route",
    agent: "conformance",
    model: { providerID: "mock-missing", id: "absent", variant: "unknown" },
  })
  closeAfterSessionID = unavailable.id
  const terminal = new Promise((resolve) => terminalWaiters.set(unavailable.id, resolve))
  const promptController = new AbortController()
  const prompt = api.session.prompt(
    { sessionID: unavailable.id, text: "This route must be rejected before inference." },
    { signal: promptController.signal },
  ).then(() => ({ type: "prompt.returned" }), (error) => ({ type: "prompt.error", error: error instanceof Error ? error.message : String(error) }))
  const result = await Promise.race([
    terminal,
    prompt,
    new Promise((resolve) => setTimeout(() => resolve({ type: "watchdog.timeout" }), 8_000)),
  ])
  if (result?.type === "session.execution.failed") unavailableError = "session.execution.failed"
  else if (result?.type === "prompt.error") unavailableError = result.error
  else if (result?.type === "watchdog.timeout") unavailableError = "unavailable route did not reach a terminal result within 8 seconds"
  else {
    const terminalResult = await Promise.race([terminal, new Promise((resolve) => setTimeout(() => resolve({ type: "watchdog.timeout" }), 8_000))])
    if (terminalResult?.type === "session.execution.failed") unavailableError = "session.execution.failed"
    else unavailableError = `unexpected unavailable route outcome: ${terminalResult?.type}`
  }
  promptController.abort()
  terminalWaiters.delete(unavailable.id)
} catch (error) {
  unavailableError = error instanceof Error ? error.message : String(error)
}

controller.abort()
await eventReader
const permissionAsk = events.some((event) => event.type === "permission.asked")
const failed = results.some((result) => result.terminalEvent !== "session.execution.succeeded")
console.log(JSON.stringify({ runtime: info.version, results, unavailableError, permissionAsk, failed }, null, 2))
const modelRoutesMatch = results.every((result) => result.actualModels.length > 0
  && result.assignmentLinked
  && result.actualModels.every((model) => model.providerID === result.providerID && model.id === result.id && model.variant === result.variant))
if (!unavailableError || permissionAsk || failed || !modelRoutesMatch) throw new Error("model route conformance failed")
