import { createHash, randomUUID } from "node:crypto"

export type EntityKind = "agent" | "provider" | "model"
export type DiscoverySource = "configured" | "runtime"
export type IdentityEvidence = "stable_source_key" | "provider_model_id" | "display_name_only" | "runtime_observation"

export interface ModelCapabilitySnapshot {
  reasoning: boolean | null
  attachment: boolean | null
  toolCall: boolean | null
  inputText: boolean | null
  inputImage: boolean | null
  inputAudio: boolean | null
  inputVideo: boolean | null
  inputPdf: boolean | null
  outputText: boolean | null
  outputImage: boolean | null
  outputAudio: boolean | null
  outputVideo: boolean | null
  outputPdf: boolean | null
}

export interface DiscoveredEntity {
  kind: EntityKind
  source: DiscoverySource
  sourceKey: string
  identityEvidence: IdentityEvidence
  rawId: string
  displayName: string
  providerId: string | null
  modelId: string | null
  configuredProviderId: string | null
  configuredModelId: string | null
  agentMode: string | null
  providerSource: string | null
  availability: "available" | "discovered" | "unknown"
  contextWindow: number | null
  capabilities: ModelCapabilitySnapshot | null
  configFingerprint: string | null
  observedAt: string
}

export interface IdentifiedEntity extends DiscoveredEntity {
  internalId: string
}

export interface ExistingEntityIdentity {
  internalId: string
  kind: EntityKind
  source: DiscoverySource
  sourceKey: string
  retiredAt: string | null
}

export interface IdentityReconciliation {
  current: IdentifiedEntity[]
  retired: ExistingEntityIdentity[]
}

type UnknownRecord = Record<string, unknown>

function isRecord(value: unknown): value is UnknownRecord {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function cleanText(value: unknown, limit = 256): string | null {
  if (typeof value !== "string") return null
  const cleaned = value.replace(/[\u0000-\u001f\u007f]/g, "").slice(0, limit).trim()
  return cleaned.length ? cleaned : null
}

function exactBoolean(value: unknown): boolean | null {
  return typeof value === "boolean" ? value : null
}

function positiveInteger(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : null
}

function fingerprint(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex")
}

function sourceKey(kind: EntityKind, ...parts: string[]): string {
  return JSON.stringify([kind, ...parts])
}

function baseEntity(
  input: Pick<DiscoveredEntity, "kind" | "source" | "sourceKey" | "identityEvidence" | "rawId" | "displayName">,
  observedAt: string,
): DiscoveredEntity {
  return {
    ...input,
    providerId: null,
    modelId: null,
    configuredProviderId: null,
    configuredModelId: null,
    agentMode: null,
    providerSource: null,
    availability: "unknown",
    contextWindow: null,
    capabilities: null,
    configFingerprint: null,
    observedAt,
  }
}

/**
 * Converts OpenCode v2's resolved `App.agents()` catalogue into an allowlisted snapshot.
 * The API does not expose definition-file origins. Callers may pass a stable
 * source key from a supported config source; otherwise identity falls back to
 * the exact resolved name and rename matching is intentionally disabled.
 */
export function discoverConfiguredAgents(
  values: unknown,
  options: { observedAt?: string; sourceKeys?: ReadonlyMap<string, string> } = {},
): DiscoveredEntity[] {
  if (!Array.isArray(values)) return []
  const observedAt = options.observedAt ?? new Date().toISOString()
  const result: DiscoveredEntity[] = []

  for (const value of values) {
    if (!isRecord(value)) continue
    const name = cleanText(value.name)
    if (!name) continue
    const stableKey = cleanText(options.sourceKeys?.get(name))
    const model = isRecord(value.model) ? value.model : null
    const providerId = cleanText(model?.providerID)
    const modelId = cleanText(model?.modelID) ?? cleanText(model?.id)
    const item = baseEntity({
      kind: "agent",
      source: "configured",
      sourceKey: stableKey ? sourceKey("agent", stableKey) : sourceKey("agent", "resolved-name", name),
      identityEvidence: stableKey ? "stable_source_key" : "display_name_only",
      rawId: name,
      displayName: name,
    }, observedAt)
    item.configuredProviderId = providerId
    item.configuredModelId = modelId
    item.agentMode = cleanText(value.mode, 64)
    // Only allowlisted, non-prompt metadata participates in the fingerprint.
    item.configFingerprint = fingerprint({ name, mode: item.agentMode, providerId, modelId })
    result.push(item)
  }
  return result
}

function capabilitySnapshot(value: unknown): ModelCapabilitySnapshot | null {
  if (!isRecord(value)) return null
  const input = isRecord(value.input) ? value.input : {}
  const output = isRecord(value.output) ? value.output : {}
  const inputTypes = Array.isArray(value.input) ? new Set(value.input.filter((entry): entry is string => typeof entry === "string")) : null
  const outputTypes = Array.isArray(value.output) ? new Set(value.output.filter((entry): entry is string => typeof entry === "string")) : null
  const capability = (record: UnknownRecord, key: string, types: Set<string> | null) =>
    exactBoolean(record[key]) ?? (types ? types.has(key) : null)
  const fields: ModelCapabilitySnapshot = {
    reasoning: exactBoolean(value.reasoning),
    attachment: exactBoolean(value.attachment),
    toolCall: exactBoolean(value.toolcall) ?? exactBoolean(value.tools),
    inputText: capability(input, "text", inputTypes),
    inputImage: capability(input, "image", inputTypes),
    inputAudio: capability(input, "audio", inputTypes),
    inputVideo: capability(input, "video", inputTypes),
    inputPdf: capability(input, "pdf", inputTypes),
    outputText: capability(output, "text", outputTypes),
    outputImage: capability(output, "image", outputTypes),
    outputAudio: capability(output, "audio", outputTypes),
    outputVideo: capability(output, "video", outputTypes),
    outputPdf: capability(output, "pdf", outputTypes),
  }
  return Object.values(fields).some((entry) => entry !== null) ? fields : null
}

/**
 * Flattens OpenCode v2's `Provider.list()` catalogue without retaining options, keys,
 * environment-variable names, headers, endpoint URLs, or provider payloads.
 */
export function discoverConfiguredProviders(
  values: unknown,
  options: { connectedProviderIds?: ReadonlySet<string>; observedAt?: string } = {},
): DiscoveredEntity[] {
  if (!Array.isArray(values)) return []
  const observedAt = options.observedAt ?? new Date().toISOString()
  const result: DiscoveredEntity[] = []

  for (const value of values) {
    if (!isRecord(value)) continue
    const providerId = cleanText(value.id)
    if (!providerId) continue
    const provider = baseEntity({
      kind: "provider",
      source: "configured",
      sourceKey: sourceKey("provider", providerId),
      identityEvidence: "stable_source_key",
      rawId: providerId,
      displayName: cleanText(value.name) ?? providerId,
    }, observedAt)
    provider.providerId = providerId
    const api = isRecord(value.api) ? value.api : null
    provider.providerSource = cleanText(value.source, 64) ?? cleanText(api?.type, 64)
    provider.availability = options.connectedProviderIds?.has(providerId)
      ? "available"
      : value.disabled === true ? "unknown" : "discovered"
    result.push(provider)

    if (!isRecord(value.models)) continue
    for (const [modelKey, modelValue] of Object.entries(value.models)) {
      if (!isRecord(modelValue)) continue
      const modelId = cleanText(modelValue.id) ?? cleanText(modelKey)
      if (!modelId) continue
      const item = baseEntity({
        kind: "model",
        source: "configured",
        sourceKey: sourceKey("model", providerId, modelId),
        identityEvidence: "provider_model_id",
        rawId: modelId,
        displayName: cleanText(modelValue.name) ?? modelId,
      }, observedAt)
      item.providerId = providerId
      item.modelId = modelId
      item.contextWindow = positiveInteger(isRecord(modelValue.limit) ? modelValue.limit.context : null)
      item.capabilities = capabilitySnapshot(modelValue.capabilities)
      item.availability = provider.availability
      result.push(item)
    }
  }
  return result
}

/** Converts OpenCode v2's `/api/model` catalogue into metadata-only entities. */
export function discoverConfiguredModels(values: unknown, observedAt = new Date().toISOString()): DiscoveredEntity[] {
  if (!Array.isArray(values)) return []
  const result: DiscoveredEntity[] = []
  for (const value of values) {
    if (!isRecord(value)) continue
    const providerId = cleanText(value.providerID)
    const modelId = cleanText(value.id)
    if (!providerId || !modelId) continue
    const item = baseEntity({
      kind: "model",
      source: "configured",
      sourceKey: sourceKey("model", providerId, modelId),
      identityEvidence: "provider_model_id",
      rawId: modelId,
      displayName: cleanText(value.name) ?? modelId,
    }, observedAt)
    item.providerId = providerId
    item.modelId = modelId
    item.contextWindow = positiveInteger(isRecord(value.limit) ? value.limit.context : null)
    item.capabilities = isRecord(value.capabilities) ? capabilitySnapshot(value.capabilities) : null
    item.availability = value.enabled === false ? "unknown" : "discovered"
    result.push(item)
  }
  return result
}

/** Runtime IDs are retained even when the current config catalogue lacks them. */
export function discoverRuntimeEntities(
  observation: { agentName?: unknown; providerId?: unknown; modelId?: unknown },
  observedAt = new Date().toISOString(),
): DiscoveredEntity[] {
  const result: DiscoveredEntity[] = []
  const agentName = cleanText(observation.agentName)
  if (agentName) {
    result.push(baseEntity({
      kind: "agent",
      source: "runtime",
      sourceKey: sourceKey("agent", "runtime-name", agentName),
      identityEvidence: "display_name_only",
      rawId: agentName,
      displayName: agentName,
    }, observedAt))
  }

  const providerId = cleanText(observation.providerId)
  if (providerId) {
    const provider = baseEntity({
      kind: "provider",
      source: "runtime",
      sourceKey: sourceKey("provider", providerId),
      identityEvidence: "stable_source_key",
      rawId: providerId,
      displayName: providerId,
    }, observedAt)
    provider.providerId = providerId
    result.push(provider)
  }

  const modelId = cleanText(observation.modelId)
  if (modelId) {
    const model = baseEntity({
      kind: "model",
      source: "runtime",
      sourceKey: providerId
        ? sourceKey("model", providerId, modelId)
        : sourceKey("model", "unknown-provider", modelId),
      identityEvidence: providerId ? "provider_model_id" : "runtime_observation",
      rawId: modelId,
      displayName: modelId,
    }, observedAt)
    model.providerId = providerId
    model.modelId = modelId
    result.push(model)
  }
  return result
}

/**
 * Reuses identity only for an exact source key that is currently active.
 * Retired rows are retained and never revived, so a recreated same-name agent
 * receives a new UUID. Renames are associated only when the caller supplies a
 * stable source key. `retireSources` must contain only fully scanned sources;
 * absent runtime observations are not evidence that an entity was deleted.
 */
export function reconcileIdentities(
  observed: readonly DiscoveredEntity[],
  existing: readonly ExistingEntityIdentity[],
  options: {
    observedAt?: string
    retireSources?: ReadonlySet<DiscoverySource>
    createId?: () => string
  } = {},
): IdentityReconciliation {
  const at = options.observedAt ?? new Date().toISOString()
  const createId = options.createId ?? randomUUID
  const activeByKey = new Map<string, ExistingEntityIdentity>()
  for (const previous of existing) {
    if (previous.retiredAt === null) activeByKey.set(sourceKey(previous.kind, previous.sourceKey), previous)
  }

  const current: IdentifiedEntity[] = []
  const observedKeys = new Set<string>()
  for (const entity of observed) {
    const key = sourceKey(entity.kind, entity.sourceKey)
    if (observedKeys.has(key)) continue
    observedKeys.add(key)
    const previous = activeByKey.get(key)
    current.push({ ...entity, internalId: previous?.internalId ?? createId() })
  }

  const retired = existing.filter((previous) =>
    previous.retiredAt === null
    && options.retireSources?.has(previous.source) === true
    && !observedKeys.has(sourceKey(previous.kind, previous.sourceKey)),
  ).map((previous) => ({ ...previous, retiredAt: at }))

  return { current, retired }
}
