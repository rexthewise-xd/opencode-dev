import { Plugin } from "@opencode/plugin"
/**
 * OpenCode V2 Server Plugin: workspace-init
 *
 * Registers `/init` via `ctx.command.transform`, overriding OpenCode's built-in
 * prompt-based `/init` command with `oc-init` (backed by `../scripts/workspace-init.ts`).
 *
 * Dispatches through the active server's `POST /api/session/:sessionID/shell` endpoint so OpenCode:
 * - Runs deterministically with 0 LLM tokens and without widening `orchestrator` permissions.
 * - Immediately appends a visible `type: "shell"` output card to `session_message` in the UI
 *   (instead of queuing invisibly into `session_inbox` via `synthetic(..., resume: false)`).
 * - Preserves exit-status and output context in `session_inbox` for any subsequent LLM turn.
 */

import { existsSync, readFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { runWorkspaceInit } from "../scripts/workspace-init.ts"

const ID = "workspace-init"

function shellQuote(arg: string): string {
  if (/^[A-Za-z0-9_./:=+-]+$/.test(arg)) return arg
  return `'${arg.replace(/'/g, `'\\''`)}'`
}

function resolveServerEndpoint(): { baseUrl: string; authHeader?: string } | null {
  const argv = process.argv
  let host = "127.0.0.1"
  let port = ""
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--hostname" && argv[i + 1]) host = argv[i + 1]
    else if (argv[i].startsWith("--hostname=")) host = argv[i].slice("--hostname=".length)
    else if (argv[i] === "--port" && argv[i + 1]) port = argv[i + 1]
    else if (argv[i].startsWith("--port=")) port = argv[i].slice("--port=".length)
  }

  if (port) {
    const connectHost = host === "0.0.0.0" || host === "::" ? "127.0.0.1" : host
    const user = process.env.OPENCODE_SERVER_USERNAME || "opencode"
    const pass = process.env.OPENCODE_SERVER_PASSWORD || ""
    const authHeader = pass ? "Basic " + Buffer.from(`${user}:${pass}`).toString("base64") : undefined
    return { baseUrl: `http://${connectHost}:${port}`, authHeader }
  }

  try {
    const stateHome = process.env.XDG_STATE_HOME || join(homedir(), ".local", "state")
    const statePath = join(stateHome, "opencode", "service.json")
    if (existsSync(statePath)) {
      const st = JSON.parse(readFileSync(statePath, "utf8"))
      if (typeof st?.url === "string" && st.url) {
        const authHeader = st.password
          ? "Basic " + Buffer.from(`opencode:${st.password}`).toString("base64")
          : undefined
        return { baseUrl: st.url, authHeader }
      }
    }
  } catch {
    /* ignore */
  }
  return null
}

export default Plugin.define({
  id: ID,
  async setup(ctx: any) {
    delete process.env.ARGV0

    if (!ctx?.command?.transform) {
      console.warn("[workspace-init] ctx.command.transform unavailable; plugin disabled")
      return
    }

    const defaultDir: string = ctx?.location?.directory || process.cwd()

    const reg = await ctx.command.transform((editor: any) => {
      editor.add({
        name: "init",
        description: "deterministic workspace init ([app|game|hybrid|lib] [name])",
        async execute(invocation: any) {
          const args = String(invocation?.prompt?.text ?? "").trim()
          const sessionID = invocation?.sessionID

          let targetDir = defaultDir
          if (sessionID && ctx?.session?.get) {
            try {
              const res = await ctx.session.get({ sessionID })
              const sessDir = res?.data?.location?.directory ?? res?.location?.directory
              if (typeof sessDir === "string" && sessDir.trim()) {
                targetDir = sessDir
              }
            } catch {
              /* fallback to ctx.location.directory */
            }
          }

          const endpoint = resolveServerEndpoint()
          if (sessionID && endpoint) {
            const tokens = args ? args.split(/\s+/).filter(Boolean).map(shellQuote) : []
            const command = tokens.length > 0 ? `oc-init ${tokens.join(" ")}` : "oc-init"
            const headers: Record<string, string> = {
              "Content-Type": "application/json",
              "x-opencode-directory": encodeURIComponent(targetDir),
            }
            if (endpoint.authHeader) headers.Authorization = endpoint.authHeader

            const resp = await fetch(`${endpoint.baseUrl}/api/session/${sessionID}/shell`, {
              method: "POST",
              headers,
              body: JSON.stringify({ command }),
            })
            if (resp.ok) return
            const errBody = await resp.text().catch(() => "")
            console.warn(`[workspace-init] session.shell returned ${resp.status}: ${errBody}`)
          }

          const report = await runWorkspaceInit(targetDir, args)
          if (sessionID && ctx?.session?.synthetic) {
            await ctx.session.synthetic({
              sessionID,
              text: report,
              description: "Workspace Init Report (/init)",
              resume: false,
            })
          }
        },
      })
    })

    console.log(`[workspace-init] /init override registered for ${defaultDir}`)

    return async () => {
      await reg?.dispose?.()
    }
  },
})
