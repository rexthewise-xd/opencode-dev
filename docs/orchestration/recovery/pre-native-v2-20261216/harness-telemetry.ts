import { createHash, randomUUID } from "node:crypto"
import { appendFile, chmod, mkdir, rename, stat, unlink } from "node:fs/promises"
import { homedir } from "node:os"
import { join } from "node:path"
import { createOpencodeClient } from "@opencode-ai/sdk/v2"
import {
  addToolMetric,
  boundedName,
  createSessionMetrics,
  payloadBytes,
  summarizeSessionMetrics,
} from "../lib/telemetry-core"
import {
  JsonlSpool,
  normalizeOpenCodeEvent,
  openCodeStepContext,
  serviceInstanceId,
  stableId,
  type StepRequestContext,
} from "../observability/collector/opencode-events"
import { collectOpenCodeConfiguration, openCodeSessionLocation } from "../observability/collector/opencode-discovery"

type Loose = Record<string, any>
interface PendingCall {
  sessionID: string
  agent: string
  tool: string
  startedAt: number
  inputBytes: number
  eventID: string
}

function discoveryContextWithClient(context: Loose): { context: Loose; source: string } {
  if (context?.client && typeof context.client === "object") return { context, source: "injected_sdk_client" }
  let serverUrl: URL | null = null
  try {
    if (context?.serverUrl instanceof URL) serverUrl = context.serverUrl
    else if (typeof context?.serverUrl === "string") serverUrl = new URL(context.serverUrl)
  } catch {
    serverUrl = null
  }
  if (!serverUrl) return { context, source: "runtime_context_facades" }

  const username = process.env.OPENCODE_SERVER_USERNAME
  const password = process.env.OPENCODE_SERVER_PASSWORD
  const headers = username && password
    ? { Authorization: `Basic ${Buffer.from(`${username}:${password}`).toString("base64")}` }
    : undefined
  const client = createOpencodeClient({ baseUrl: serverUrl.href, headers })
  return {
    context: Object.assign(Object.create(context), { client }),
    source: "server_url_sdk_client",
  }
}

const MAX_LOG_BYTES = 5 * 1024 * 1024
const MAX_PENDING = 2048
const MAX_SESSIONS = 256
const ROTATIONS = 3

function sessionTag(sessionID: string): string {
  return createHash("sha256").update(sessionID).digest("hex").slice(0, 12)
}

async function* openCodeEventStream(ctx: Loose, signal: AbortSignal): AsyncGenerator<Loose> {
  const v2EventApi = ctx?.client?.v2?.event
  if (typeof v2EventApi?.subscribe === "function") {
    const result = await v2EventApi.subscribe({ signal })
    const stream = result?.stream
    if (stream && typeof stream[Symbol.asyncIterator] === "function") {
      for await (const event of stream) if (event && typeof event === "object") yield event as Loose
      return
    }
    throw new TypeError("OpenCode v2 SDK event.subscribe returned no async stream")
  }

  const clientSubscribe = ctx?.client?.event?.subscribe
  if (typeof clientSubscribe === "function") {
    const result = await clientSubscribe.call(ctx.client.event,
      { directory: typeof ctx.directory === "string" ? ctx.directory : undefined },
      { signal },
    )
    const stream = result?.stream
    if (stream && typeof stream[Symbol.asyncIterator] === "function") {
      for await (const event of stream) if (event && typeof event === "object") yield event as Loose
      return
    }
    throw new TypeError("OpenCode SDK event.subscribe returned no async stream")
  }

  // Compatibility fallback for hosts that provide the plugin-context wrapper.
  const subscribe = ctx?.event?.subscribe
  if (typeof subscribe !== "function") throw new TypeError("OpenCode event stream API unavailable")
  for await (const event of subscribe.call(ctx.event, { signal })) {
    if (event && typeof event === "object") yield event as Loose
  }
}

async function rotateIfNeeded(file: string, incomingBytes: number): Promise<void> {
  let size = 0
  try { size = (await stat(file)).size } catch { /* file not created */ }
  if (size + incomingBytes <= MAX_LOG_BYTES) return

  for (let index = ROTATIONS; index >= 1; index--) {
    const from = index === 1 ? file : `${file}.${index - 1}`
    const to = `${file}.${index}`
    try {
      if (index === ROTATIONS) await unlink(to)
    } catch { /* old rotation absent */ }
    try { await rename(from, to) } catch { /* source absent */ }
  }
}

export default {
  id: "harness-telemetry",
  async setup(ctx: Loose, options: Loose = {}) {
    if (!ctx?.tool?.hook || (!ctx?.client?.event?.subscribe && !ctx?.event?.subscribe)) {
      console.warn("[harness-telemetry] tool hooks or event stream unavailable; plugin disabled")
      return
    }

    const stateHome = process.env.XDG_STATE_HOME || join(homedir(), ".local", "state", "opencode-dev")
    const directory = typeof options.directory === "string" && options.directory
      ? options.directory
      : process.env.OPENCODE_TELEMETRY_DIR || join(stateHome, "telemetry")
    const observabilityDirectory = typeof options.observabilityDirectory === "string" && options.observabilityDirectory
      ? options.observabilityDirectory
      : process.env.OPENCODE_OBSERVABILITY_DIR || (typeof options.directory === "string" && options.directory
        ? join(directory, "observability")
        : join(stateHome, "observability"))
    const file = join(directory, "tool-calls.jsonl")
    const inferenceSpool = new JsonlSpool(join(observabilityDirectory, "spool", "inference-events.jsonl"))
    const instanceID = serviceInstanceId()
    const pending = new Map<string, PendingCall>()
    const sessions = new Map<string, ReturnType<typeof createSessionMetrics>>()
    const requestContexts = new Map<string, StepRequestContext>()
    const stepContexts = new Map<string, StepRequestContext>()
    const discoveryClient = discoveryContextWithClient(ctx)
    let writeQueue = Promise.resolve()
    let warned = false
    let lastDiscoveryAt = 0
    let discoveryTask = Promise.resolve()

    const enqueue = (record: Record<string, unknown>) => {
      const line = JSON.stringify(record) + "\n"
      writeQueue = writeQueue.then(async () => {
        await mkdir(directory, { recursive: true, mode: 0o700 })
        await chmod(directory, 0o700).catch(() => {})
        await rotateIfNeeded(file, Buffer.byteLength(line, "utf8"))
        await appendFile(file, line, { encoding: "utf8", mode: 0o600 })
        await chmod(file, 0o600).catch(() => {})
      }).catch((error) => {
        if (!warned) {
          warned = true
          console.warn("[harness-telemetry] local metadata write failed:", error instanceof Error ? error.message : String(error))
        }
      })
      return writeQueue
    }

    const keyFor = (event: Loose) => {
      const callID = String(event?.callID ?? "")
      if (callID) return "call:" + callID
      return [event?.sessionID ?? "", event?.messageID ?? "", event?.tool ?? "unknown"].join(":")
    }

    await ctx.tool.hook("execute.before", async (event: Loose) => {
      const sessionID = String(event?.sessionID ?? "")
      if (!sessionID) return
      const key = keyFor(event)
      pending.set(key, {
        sessionID,
        agent: boundedName(event?.agent),
        tool: boundedName(event?.tool),
        startedAt: Date.now(),
        inputBytes: payloadBytes(event?.input ?? event?.args),
        eventID: stableId(`${instanceID}\u0000${randomUUID()}`),
      })
      while (pending.size > MAX_PENDING) {
        const oldest = pending.keys().next().value
        if (oldest === undefined) break
        pending.delete(oldest)
      }
    })

    await ctx.tool.hook("execute.after", async (event: Loose) => {
      const key = keyFor(event)
      const start = pending.get(key)
      if (!start) return
      pending.delete(key)

      const status = event?.status === "error" ? "error" : "success"
      const durationMs = Math.max(0, Date.now() - start.startedAt)
      const outputBytes = payloadBytes(event?.output ?? event?.result)
      const metrics = sessions.get(start.sessionID) ?? createSessionMetrics()
      addToolMetric(metrics, start.tool, status, durationMs, start.inputBytes, outputBytes)
      sessions.delete(start.sessionID)
      sessions.set(start.sessionID, metrics)
      while (sessions.size > MAX_SESSIONS) {
        const oldest = sessions.keys().next().value
        if (oldest === undefined) break
        sessions.delete(oldest)
      }

      const at = new Date().toISOString()
      const toolExecution = {
        type: "tool_execution" as const,
        event_id: start.eventID,
        service_instance_id: instanceID,
        session_id: stableId(start.sessionID),
        agent_name_snapshot: start.agent,
        tool_name_snapshot: start.tool,
        status,
        duration_ms: durationMs,
        input_bytes: start.inputBytes,
        output_bytes: outputBytes,
        at,
      }
      await enqueue({
        type: "tool_call",
        event_id: toolExecution.event_id,
        at,
        session: sessionTag(start.sessionID),
        agent: start.agent,
        tool: start.tool,
        status,
        duration_ms: durationMs,
        input_bytes: start.inputBytes,
        output_bytes: outputBytes,
      })
      await inferenceSpool.append(toolExecution)
    })

    const controller = new AbortController()
    const registrations: Array<{ dispose?: () => Promise<void> | void }> = []
    if (typeof ctx?.session?.hook === "function") {
      try {
        registrations.push(await ctx.session.hook("context", (event: Loose) => {
          const sessionID = typeof event?.sessionID === "string" ? event.sessionID : ""
          if (!sessionID) return
          const model = event?.model && typeof event.model === "object" ? event.model : {}
          requestContexts.set(sessionID, {
            agentName: typeof event.agent === "string" ? event.agent : null,
            providerId: typeof model.providerID === "string" ? model.providerID : null,
            modelId: typeof model.id === "string" ? model.id : typeof model.modelID === "string" ? model.modelID : null,
            startedAt: null,
          })
          while (requestContexts.size > MAX_SESSIONS) requestContexts.delete(requestContexts.keys().next().value!)
        }))
      } catch (error) {
        console.warn("[harness-telemetry] session context hook unavailable:", error instanceof Error ? error.name : "unknown")
      }
    }
    const discoveredDirectories = new Set<string>()
    if (typeof ctx.directory === "string" && ctx.directory.startsWith("/")) discoveredDirectories.add(ctx.directory)
    const discoverConfiguration = (location?: unknown) => {
      lastDiscoveryAt = Date.now()
      discoveryTask = collectOpenCodeConfiguration(discoveryClient.context, inferenceSpool, new Date().toISOString(), location).then((snapshot) => {
        console.info("[harness-telemetry] discovery snapshot", JSON.stringify({
          complete: snapshot.complete,
          agents: snapshot.entities.filter((entity) => entity.kind === "agent").length,
          providers: snapshot.entities.filter((entity) => entity.kind === "provider").length,
          models: snapshot.entities.filter((entity) => entity.kind === "model").length,
        }))
      }).catch((error) => {
        console.warn("[harness-telemetry] configuration discovery unavailable:", error instanceof Error ? error.name : "unknown")
      })
      return discoveryTask
    }
    void discoverConfiguration()
    const discoveryTimer = setInterval(() => void discoverConfiguration(), 10 * 60_000)
    const eventTask = (async () => {
      try {
        // Subscribe to the runtime's event stream without an explicit type
        // filter. OpenCode v2.5 accepts only a subset of SDK event names in
        // this filter; unsupported names are silently omitted by the host.
        // Filter the supported event stream locally instead.
        for await (const event of openCodeEventStream(ctx, controller.signal)) {
          const type = String(event?.type ?? "")
          const data = event?.data && typeof event.data === "object"
            ? event.data as Loose
            : event?.properties && typeof event.properties === "object" ? event.properties as Loose : {}
          if (type === "session.created") {
            const location = openCodeSessionLocation(event)
            const directory = typeof (location as Loose | undefined)?.directory === "string"
              ? (location as Loose).directory as string
              : undefined
            const isNewDirectory = Boolean(directory && !discoveredDirectories.has(directory))
            if (directory) discoveredDirectories.add(directory)
            if (isNewDirectory || Date.now() - lastDiscoveryAt >= 5 * 60_000) {
              void discoverConfiguration(location)
            }
          }
          const streamSessionID = typeof data.sessionID === "string" ? data.sessionID : ""
          const messageID = typeof data.assistantMessageID === "string" ? data.assistantMessageID : ""
          const stepKey = streamSessionID && messageID ? `${streamSessionID}\u0000${messageID}` : ""
          const fallbackContext = streamSessionID ? requestContexts.get(streamSessionID) : undefined
          const startedContext = openCodeStepContext(event, fallbackContext)
          if (startedContext && stepKey) {
            stepContexts.set(stepKey, startedContext)
            while (stepContexts.size > MAX_PENDING) stepContexts.delete(stepContexts.keys().next().value!)
          }
          const requestContext = stepKey ? stepContexts.get(stepKey) ?? fallbackContext : fallbackContext
          const usageEvent = normalizeOpenCodeEvent(event, instanceID, new Date().toISOString(), requestContext)
          if (usageEvent) {
            await inferenceSpool.append(usageEvent)
            if (usageEvent.type === "inference_request" && stepKey) stepContexts.delete(stepKey)
          }

          const properties = event?.properties ?? {}
          if (!["session.idle", "session.error", "session.deleted", "session.execution.succeeded", "session.execution.failed", "session.execution.interrupted"].includes(type)) continue
          const sessionID = String(
            properties.sessionID
              ?? properties.info?.id
              ?? data.sessionID
              ?? data.session?.id
              ?? data.info?.id
              ?? event?.sessionID
              ?? "",
          )
          if (!sessionID) continue
          const metrics = sessions.get(sessionID)
          if (!metrics) continue
          sessions.delete(sessionID)
          await enqueue({
            type: "session_summary",
            at: new Date().toISOString(),
            session: sessionTag(sessionID),
            ...summarizeSessionMetrics(metrics),
          })
        }
      } catch (error) {
        if (!controller.signal.aborted) {
          console.warn("[harness-telemetry] idle event stream ended:", error instanceof Error ? error.message : String(error))
        }
      }
    })()

    console.info("[harness-telemetry] tool metadata and inference usage event listener active")
    console.info("[harness-telemetry] discovery compatibility client", JSON.stringify({ source: discoveryClient.source }))
    return async () => {
      clearInterval(discoveryTimer)
      controller.abort()
      await eventTask.catch(() => {})
      await discoveryTask
      await Promise.all(registrations.map((registration) => registration.dispose?.()))
      await inferenceSpool.flush()
      await writeQueue
    }
  },
}
