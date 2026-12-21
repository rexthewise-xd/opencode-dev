import { Plugin } from "@opencode/plugin"
/**
 * OpenCode V2 Server Plugin: workspace-map
 *
 * Registers `/map` via `ctx.command.transform` executing `oc-map` via
 *    `POST /api/session/:sessionID/shell` so manual refreshes render immediately in the UI.
 */

import { existsSync, readFileSync } from "node:fs"
import { homedir } from "node:os"
import { join, resolve } from "node:path"
import { runWorkspaceMap } from "../scripts/workspace-map.ts"

const ID = "workspace-map"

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

    const defaultDir: string = ctx?.location?.directory || process.cwd()
    let cmdReg: any = null


    if (ctx?.command?.transform) {
      cmdReg = await ctx.command.transform((editor: any) => {
        editor.add({
          name: "map",
          description: "regenerate .opencode/state/REPO_MAP.md",
          async execute(invocation: any) {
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
              const headers: Record<string, string> = {
                "Content-Type": "application/json",
                "x-opencode-directory": encodeURIComponent(targetDir),
              }
              if (endpoint.authHeader) headers.Authorization = endpoint.authHeader

              const resp = await fetch(`${endpoint.baseUrl}/api/session/${sessionID}/shell`, {
                method: "POST",
                headers,
                body: JSON.stringify({ command: "oc-map" }),
              })
              if (resp.ok) return
              const errBody = await resp.text().catch(() => "")
              console.warn(`[workspace-map] session.shell returned ${resp.status}: ${errBody}`)
            }

            const summary = await runWorkspaceMap(targetDir)
            if (sessionID && ctx?.session?.synthetic) {
              await ctx.session.synthetic({
                sessionID,
                text: summary,
                description: "Repo Map Updated (/map)",
                resume: false,
              })
            }
          },
        })
      })
    }

    console.log(`[workspace-map] /map registered for ${defaultDir}`)

    return async () => {
      await cmdReg?.dispose?.()
    }
  },
})
