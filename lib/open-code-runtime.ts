export const SUPPORTED_OPENCODE_RUNTIME_VERSION = "2.5.1"

type RuntimeContext = {
  app?: { version?: unknown }
  tool?: { transform?: unknown }
  permission?: { assert?: unknown }
  session?: {
    create?: unknown
    prompt?: unknown
    remove?: unknown
    interrupt?: unknown
  }
}

export type RuntimeContractResult =
  | { status: "supported"; version: typeof SUPPORTED_OPENCODE_RUNTIME_VERSION }
  | { status: "unsupported"; version: string; missing: string[] }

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

  if (version !== SUPPORTED_OPENCODE_RUNTIME_VERSION || missing.length > 0) {
    return { status: "unsupported", version, missing }
  }

  return { status: "supported", version: SUPPORTED_OPENCODE_RUNTIME_VERSION }
}
