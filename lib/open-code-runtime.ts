// Last runtime version validated in isolated conformance. The guard accepts any
// version on the supported major line at or above the minimum, provided every
// required API is present: exact pinning broke every session after each
// pacman upgrade (2.6.4, 2.6.7). An unknown major line still fails closed.
export const SUPPORTED_OPENCODE_RUNTIME_VERSION = "2.6.7"
export const SUPPORTED_OPENCODE_RUNTIME_MAJOR = 2
export const MINIMUM_OPENCODE_RUNTIME_VERSION = "2.5.1"

export interface OpenCodeRuntimeAdapter {
  readonly contract: RuntimeContractResult
  readonly capabilities: {
    readonly session_get: boolean
    readonly tool_list: boolean
    readonly event_subscribe: boolean
  }
  readonly session: {
    create(input: {
      body: {
        title?: string
        agent?: string
        parentID?: string
        model?: { providerID: string; id: string; variant?: string }
        location?: { directory: string }
        metadata?: Record<string, unknown>
        permissions?: Array<{ action: string; resource: string; effect: "allow" | "deny" | "ask" }>
      }
      query?: { directory?: string }
    }): Promise<any>
    delete(input: { path: { id: string }; query?: { directory?: string } }): Promise<any>
    abort(input: { path: { id: string }; query?: { directory?: string } }): Promise<any>
    promptAsync(input: {
      path: { id: string }
      query?: { directory?: string }
      body: { agent?: string; parts: Array<{ type: string; text?: string }> }
    }): Promise<any>
  }
}

type RuntimeContext = {
  app?: { version?: unknown }
  tool?: { transform?: unknown; list?: unknown }
  permission?: { assert?: unknown }
  event?: { subscribe?: unknown }
  session?: {
    create?: unknown
    prompt?: unknown
    remove?: unknown
    interrupt?: unknown
    get?: unknown
  }
}

type ParsedVersion = [number, number, number]

export type RuntimeContractResult =
  | { status: "supported"; version: string }
  | { status: "unsupported"; version: string; missing: string[] }

function parseVersion(version: string): ParsedVersion | null {
  const match = /^(\d+)\.(\d+)\.(\d+)/.exec(version)
  if (!match) return null
  return [Number(match[1]), Number(match[2]), Number(match[3])]
}

function compareVersions(a: ParsedVersion, b: ParsedVersion): number {
  return a[0] - b[0] || a[1] - b[1] || a[2] - b[2]
}

export function isSupportedOpenCodeRuntimeVersion(version: unknown): boolean {
  const parsed = typeof version === "string" ? parseVersion(version) : null
  const minimum = parseVersion(MINIMUM_OPENCODE_RUNTIME_VERSION)!
  return parsed !== null
    && parsed[0] === SUPPORTED_OPENCODE_RUNTIME_MAJOR
    && compareVersions(parsed, minimum) >= 0
}

export function checkOpenCodeRuntimeContract(context: unknown): RuntimeContractResult {
  const runtime = context && typeof context === "object" ? context as RuntimeContext : {}
  const version = typeof runtime.app?.version === "string" ? runtime.app.version : "unknown"
  const missing = [
    ["tool.transform", runtime.tool?.transform],
    ["permission.assert", runtime.permission?.assert],
    ["session.create", runtime.session?.create],
    ["session.prompt", runtime.session?.prompt],
    ["session.remove", runtime.session?.remove],
    ["session.interrupt", runtime.session?.interrupt],
  ]
    .filter(([, method]) => typeof method !== "function")
    .map(([name]) => name)

  if (!isSupportedOpenCodeRuntimeVersion(version) || missing.length > 0) {
    return { status: "unsupported", version, missing }
  }

  return { status: "supported", version }
}

/**
 * Build the versioned native-V2 runtime adapter used by harness-tools.
 *
 * Bridges the legacy `{ body, query, path }` dispatch call shape to OpenCode
 * 2.x's native `ctx.session.{create, prompt, remove, interrupt}` APIs while
 * normalizing `location.directory` so isolated worktree sessions land in the
 * target worktree instead of the parent's location.
 */
export function createOpenCodeV2Adapter(ctx: any): OpenCodeRuntimeAdapter {
  const contract = checkOpenCodeRuntimeContract(ctx)
  return {
    contract,
    capabilities: {
      session_get: typeof ctx?.session?.get === "function",
      tool_list: typeof ctx?.tool?.list === "function",
      event_subscribe: typeof ctx?.event?.subscribe === "function",
    },
    session: {
      create: (input) => {
        const body = input?.body ?? {}
        const directory = input?.query?.directory
        const payload = directory && !body.location
          ? { ...body, location: { directory } }
          : body
        return ctx.session.create(payload)
      },
      delete: (input) => ctx.session.remove({
        sessionID: String(input?.path?.id ?? ""),
      }),
      abort: (input) => ctx.session.interrupt({
        sessionID: String(input?.path?.id ?? ""),
      }),
      promptAsync: (input) => {
        const sessionID = String(input?.path?.id ?? "").trim()
        const parts = Array.isArray(input?.body?.parts) ? input.body.parts : []
        const text = parts
          .filter((part) => part?.type === "text" && typeof part.text === "string")
          .map((part) => part.text as string)
          .join("\n")
          .trim()
        if (!sessionID || !text) {
          throw new Error("asynchronous dispatch requires a child session ID and non-empty text prompt")
        }
        // OpenCode 2.x routes background work through the inbox-aware session.prompt
        // API. The child session is created with its target agent, so no model or
        // agent override is supplied when the prompt is resumed.
        return ctx.session.prompt({
          sessionID,
          text,
          resume: true,
        })
      },
    },
  }
}
