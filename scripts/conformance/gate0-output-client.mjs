import { make } from "../../node_modules/.cache/orchestration-conformance/runtime/node_modules/@opencode/client/dist/promise/client.js"
import { readFileSync } from "node:fs"
import {
  applyWorkerEvent,
  claimWorkerFiles,
  dispatchWorkPackage,
  emptyWorkerRegistry,
  registerWorkPackage,
  submitWorkPackageResult,
} from "../../lib/worker-registry-core.ts"

const baseUrl = process.env.GATE0_BASE_URL
const directory = process.env.GATE0_WORKSPACE
const password = process.env.GATE0_PASSWORD ?? readFileSync(process.env.GATE0_SERVER_LOG ?? "", "utf8").match(/^server password (\S+)/m)?.[1]
if (!baseUrl || !directory || !password) throw new Error("Gate 0 output probe environment is incomplete")

const api = make({ baseUrl, headers: { authorization: `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}` } })
const events = []
const terminalWaiters = new Map()
const completed = new Set()
const controller = new AbortController()
const eventReader = (async () => {
  for await (const event of api.event.subscribe({}, { signal: controller.signal })) {
    const data = event.data ?? {}
    const sessionID = data.sessionID ?? ""
    if (!sessionID || !terminalWaiters.has(sessionID)) continue
    events.push({ type: event.type, data })
    if (["session.execution.succeeded", "session.execution.failed", "session.execution.interrupted"].includes(event.type)) {
      completed.add(sessionID)
      terminalWaiters.get(sessionID)?.(event)
      if (completed.size === 4) break
    }
  }
})().catch((error) => {
  if (!controller.signal.aborted) throw error
})

const info = await api.server.info()
if (!info.version.startsWith("2.")) throw new Error(`expected OpenCode 2.x, received ${info.version}`)
await api.location.get({ location: { directory } })
const slice = { sliceId: "slice-gate0", filesByScope: { assigned_files: ["src/allowed.ts"] } }
const now = "2026-12-16T00:00:00.000Z"

function prepareAssignment(registry, assignmentID, sessionID, withResult) {
  registry = registerWorkPackage(registry, {
    assignment_id: assignmentID,
    target_agent: "coder",
    objective: "Exercise runtime final-output failure handling.",
    slice_id: slice.sliceId,
    input_paths: [],
    writable_paths: ["src/allowed.ts"],
    expected_outputs: ["A complete final assistant response"],
    acceptance_criteria: ["Incomplete output cannot enter verification"],
    verification_agent: "verifier",
  }, now)
  registry = dispatchWorkPackage(registry, { assignmentID, agent: "coder", sessionID }, now)
  registry = claimWorkerFiles(registry, { sessionID, agent: "coder", slice, files: ["src/allowed.ts"], assignmentID }, now)
  if (withResult) {
    registry = submitWorkPackageResult(registry, {
      assignmentID,
      agent: "coder",
      sessionID,
      summary: "The worker persisted its structured result.",
      changedPaths: ["src/allowed.ts"],
      decisions: [],
      blockers: [],
      checksRun: [],
    }, now)
  }
  return registry
}

async function invoke(marker) {
  const session = await api.session.create({
    location: { directory },
    title: `Gate 0 output ${marker}`,
    agent: "conformance",
  })
  const terminal = new Promise((resolve, reject) => {
    terminalWaiters.set(session.id, resolve)
    setTimeout(() => reject(new Error(`session ${session.id} timed out`)), 20_000).unref()
  })
  const prompt = api.session.prompt({ sessionID: session.id, text: `Invoke the conformance echo tool, then finish this case ${marker}.` })
    .then(() => null, (error) => ({ error: error instanceof Error ? error.message : String(error) }))
  const outcome = await terminal
  void prompt
  terminalWaiters.delete(session.id)
  const captured = events.filter((event) => event.data.sessionID === session.id)
  let registry = prepareAssignment(emptyWorkerRegistry(now), `assignment-${marker.toLowerCase()}`, session.id, marker !== "T05_NO_RESULT")
  for (const event of captured) {
    if (["session.text.ended", "session.step.ended", "session.execution.succeeded", "session.execution.failed", "session.execution.interrupted"].includes(event.type)) {
      registry = applyWorkerEvent(registry, event, null, now)
    }
  }
  const assignment = registry.assignments[0]
  return {
    marker,
    sessionID: session.id,
    runtimeOutcome: outcome.type,
    finishes: captured.filter((event) => event.type === "session.step.ended").map((event) => event.data.finish),
    finalTextSeen: captured.some((event) => event.type === "session.text.ended" && event.data.text?.trim()),
    assignmentStatus: assignment.status,
    closeReason: assignment.close_reason,
    rawPartialTextPersisted: JSON.stringify(registry).includes("PARTIAL_OUTPUT"),
  }
}

const runs = []
for (const marker of ["T05_GOOD", "T05_LENGTH", "T05_EMPTY", "T05_NO_RESULT"]) {
  runs.push(await invoke(marker))
}
controller.abort()
await eventReader
console.log(JSON.stringify({ runtime: info.version, runs }, null, 2))

const byMarker = Object.fromEntries(runs.map((run) => [run.marker, run]))
if (byMarker.T05_GOOD.assignmentStatus !== "ready_for_verification"
  || byMarker.T05_LENGTH.assignmentStatus !== "blocked"
  || !byMarker.T05_LENGTH.finishes.includes("length")
  || byMarker.T05_LENGTH.rawPartialTextPersisted
  || byMarker.T05_EMPTY.assignmentStatus !== "blocked"
  || byMarker.T05_NO_RESULT.assignmentStatus !== "blocked") {
  throw new Error("runtime incomplete-output handling did not satisfy Gate 0 T-05")
}
