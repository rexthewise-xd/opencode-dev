import {
  discoverConfiguredAgents,
  discoverConfiguredModels,
  discoverConfiguredProviders,
  type DiscoveredEntity,
} from "../discovery/entities"
import { discoverAgentSourceKeys } from "../discovery/agent-source-keys"
import { homedir } from "node:os"
import { dirname, isAbsolute, join, resolve } from "node:path"
import type { DiscoverySnapshotEvent, JsonlSpool } from "./opencode-events"

type UnknownRecord = Record<string, unknown>

function record(value: unknown): UnknownRecord | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as UnknownRecord
    : null
}

function arrayPayload(value: unknown): unknown[] | null {
  let current = value
  for (let depth = 0; depth < 4; depth += 1) {
    if (Array.isArray(current)) return current
    const object = record(current)
    if (!object) return null
    if (Array.isArray(object.all)) return object.all
    if (Array.isArray(object.data)) return object.data
    current = object.data
  }
  return null
}

function connectedProviderIds(value: unknown): Set<string> {
  let current = value
  for (let depth = 0; depth < 4; depth += 1) {
    const object = record(current)
    if (!object) break
    if (Array.isArray(object.connected)) {
      return new Set(object.connected.filter((entry): entry is string => typeof entry === "string"))
    }
    current = object.data
  }
  return new Set()
}

interface InventoryCall {
  owner: UnknownRecord | null
  method: unknown
  args: unknown
}

interface InventoryResult {
  rows: unknown[]
  response: unknown
}

async function firstInventory(calls: InventoryCall[]): Promise<InventoryResult | null> {
  for (const call of calls) {
    if (typeof call.method !== "function") continue
    try {
      const response = await call.method.call(call.owner, call.args)
      const rows = arrayPayload(response)
      if (rows !== null) return { rows, response }
    } catch {
      // An unavailable or stale compatibility route must not block another
      // supported SDK/runtime inventory surface.
    }
  }
  return null
}

function directoryFrom(context: UnknownRecord | null, locationOverride?: unknown): string | undefined {
  const explicit = record(locationOverride)
  const overrideProject = record(explicit?.project)
  const location = record(context?.location)
  const project = record(location?.project)
  for (const candidate of [explicit?.directory, overrideProject?.directory, location?.directory, project?.directory, context?.directory]) {
    if (typeof candidate === "string" && isAbsolute(candidate)) return resolve(candidate)
  }
  return undefined
}

/** Extracts project location from the supported session-created event shapes. */
export function openCodeSessionLocation(value: unknown): unknown {
  const event = record(value)
  if (event?.type !== "session.created") return undefined
  const payload = record(event.data) ?? record(event.properties)
  const info = record(payload?.info)
  const location = record(event.location) ?? record(payload?.location) ?? record(info?.location)
  if (location && (
    typeof location.directory === "string"
    || typeof record(location.project)?.directory === "string"
  )) return location
  if (typeof info?.directory === "string" && isAbsolute(info.directory)) {
    return { directory: resolve(info.directory) }
  }
  return undefined
}

function configurationRoots(context: UnknownRecord | null, directory?: string): string[] {
  const roots = new Set<string>()
  const location = record(context?.location)
  const project = record(location?.project)
  const starting = [directory, location?.directory, project?.directory, project?.canonical, context?.directory]
  for (const candidate of starting) {
    if (typeof candidate !== "string" || !isAbsolute(candidate)) continue
    let current = resolve(candidate)
    for (let depth = 0; depth < 32; depth += 1) {
      roots.add(current)
      const parent = dirname(current)
      if (parent === current) break
      current = parent
    }
  }
  const configDirectory = process.env.OPENCODE_CONFIG_DIR
  if (configDirectory && isAbsolute(configDirectory)) roots.add(resolve(configDirectory))
  const xdgConfig = process.env.XDG_CONFIG_HOME
  roots.add(join(xdgConfig && isAbsolute(xdgConfig) ? xdgConfig : join(homedir(), ".config"), "opencode"))
  return [...roots]
}

/** Reads only resolved inventory APIs and appends an allowlisted metadata snapshot. */
export async function collectOpenCodeConfiguration(
  context: unknown,
  spool: JsonlSpool,
  observedAt = new Date().toISOString(),
  locationOverride?: unknown,
): Promise<DiscoverySnapshotEvent> {
  const ctx = record(context)
  const client = record(ctx?.client)
  const clientV2 = record(client?.v2)
  const agentApi = record(ctx?.agent)
  const providerApi = record(ctx?.provider)
  const modelApi = record(ctx?.model)
  const clientAppApi = record(client?.app)
  const clientProviderApi = record(client?.provider)
  const clientV2AgentApi = record(clientV2?.agent)
  const clientV2ProviderApi = record(clientV2?.provider)
  const clientV2ModelApi = record(clientV2?.model)
  const clientModelApi = record(client?.model)
  const directory = directoryFrom(ctx, locationOverride)
  const workspaceID = typeof record(locationOverride)?.workspaceID === "string"
    ? record(locationOverride)?.workspaceID as string
    : typeof record(ctx?.location)?.workspaceID === "string" ? record(ctx?.location)?.workspaceID as string : undefined
  const location = { directory, workspace: workspaceID }
  const directoryQuery = directory ? { query: { directory } } : {}
  const contextQuery = { directory, location }
  const results = await Promise.all([
    firstInventory([
      { owner: clientV2AgentApi, method: clientV2AgentApi?.list, args: { location } },
      { owner: clientAppApi, method: clientAppApi?.agents, args: directoryQuery },
      { owner: agentApi, method: agentApi?.list, args: contextQuery },
    ]),
    firstInventory([
      { owner: clientV2ProviderApi, method: clientV2ProviderApi?.list, args: { location } },
      { owner: clientProviderApi, method: clientProviderApi?.list, args: directoryQuery },
      { owner: providerApi, method: providerApi?.list, args: contextQuery },
    ]),
    firstInventory([
      { owner: clientV2ModelApi, method: clientV2ModelApi?.list, args: { location } },
      { owner: clientModelApi, method: clientModelApi?.list, args: directoryQuery },
      { owner: modelApi, method: modelApi?.list, args: contextQuery },
    ]),
  ])

  const agents = results[0]?.rows ?? null
  const providerRows = results[1]?.rows ?? null
  const modelRows = results[2]?.rows ?? null
  const embeddedModelCatalogue = providerRows?.some((value) => {
    const provider = record(value)
    return record(provider?.models) !== null
  }) ?? false
  const connected = results[1] ? connectedProviderIds(results[1].response) : new Set<string>()
  const agentNames = agents?.flatMap((value) => {
    const object = record(value)
    return typeof object?.name === "string" ? [object.name] : []
  }) ?? []
  const sourceKeys = agents
    ? await discoverAgentSourceKeys(configurationRoots(ctx, directory), agentNames)
    : new Map<string, string>()
  const entityMap = new Map<string, DiscoveredEntity>()
  const configuredEntities: DiscoveredEntity[] = [
    ...(agents ? discoverConfiguredAgents(agents, { observedAt, sourceKeys }) : []),
    ...(providerRows ? discoverConfiguredProviders(providerRows, { connectedProviderIds: connected, observedAt }) : []),
    ...(modelRows ? discoverConfiguredModels(modelRows, observedAt) : []),
  ]
  for (const entity of configuredEntities) entityMap.set(`${entity.kind}\u0000${entity.sourceKey}`, entity)
  const entities = [...entityMap.values()]
  const snapshot: DiscoverySnapshotEvent = {
    type: "discovery_snapshot",
    observed_at: observedAt,
    // Inventory read from a host's default directory is useful for discovery,
    // but cannot retire entities observed in another project. Only an explicit
    // location-backed inventory is authoritative for retirement.
    complete: locationOverride !== undefined
      && directory !== undefined
      && agents !== null
      && providerRows !== null
      && (modelRows !== null || embeddedModelCatalogue),
    entities,
  }
  if (!snapshot.complete) {
    console.warn("[harness-telemetry] incomplete discovery snapshot", JSON.stringify({
      agents: agents?.length ?? null,
      providers: providerRows?.length ?? null,
      models: modelRows?.length ?? (embeddedModelCatalogue ? "embedded" : null),
      explicitLocation: locationOverride !== undefined && directory !== undefined,
    }))
  }
  await spool.append(snapshot)
  return snapshot
}
