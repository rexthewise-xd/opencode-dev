import { execFile } from "node:child_process"
import { existsSync, statSync } from "node:fs"
import { delimiter, join } from "node:path"

// RTK OpenCode plugin — rewrites commands to use rtk for token savings.

type Answer = { command?: string }

let cachedRtkPath: string | null = null
let probedBin: { bin: string; capable: boolean } | null = null

export function _resetCachedRtkPath(): void {
  cachedRtkPath = null
  probedBin = null
}

export function resolveRtkPath(): string | null {
  if (cachedRtkPath && existsSync(cachedRtkPath)) return cachedRtkPath

  const dirs = (process.env.PATH ?? "").split(delimiter).filter(Boolean)
  const exts = process.platform === "win32"
    ? (process.env.PATHEXT ?? ".EXE;.CMD;.BAT;.COM").split(";")
    : [""]

  for (const dir of dirs) {
    for (const ext of exts) {
      const fullPath = join(dir, `rtk${ext}`)
      if (existsSync(fullPath) && !statSync(fullPath).isDirectory()) {
        return (cachedRtkPath = fullPath)
      }
    }
  }

  return (cachedRtkPath = null)
}

export function probeRtkHookOpencode(rtkBin: string): Promise<boolean> {
  if (probedBin?.bin === rtkBin) return Promise.resolve(probedBin.capable)
  return new Promise((resolve) => {
    execFile(
      rtkBin,
      ["hook", "opencode", "--help"],
      { encoding: "utf8", timeout: 3000, windowsHide: true },
      (error) => {
        if (error) return resolve(false)
        probedBin = { bin: rtkBin, capable: true }
        resolve(true)
      }
    )
  })
}

export function runHookOpencode(
  rtkBin: string,
  command: string,
  agent?: string,
  timeoutMs = 3000
): Promise<string | null> {
  const argv = ["hook", "opencode"]
  if (agent) argv.push("--agent", agent)
  argv.push(command)

  return new Promise((resolve) => {
    execFile(rtkBin, argv, { encoding: "utf8", timeout: timeoutMs, windowsHide: true }, (error, stdout) => {
      if (error) return resolve(null)

      let answer: Answer
      try {
        answer = JSON.parse(String(stdout ?? "").trim() || "{}")
      } catch {
        return resolve(null)
      }

      const rewritten = typeof answer?.command === "string" ? answer.command.trim() : ""
      resolve(rewritten && rewritten !== command ? rewritten : null)
    })
  })
}

export function runRtkRewrite(
  rtkBin: string,
  command: string,
  timeoutMs = 3000
): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(rtkBin, ["rewrite", command], { encoding: "utf8", timeout: timeoutMs, windowsHide: true }, (error, stdout) => {
      // 0 = allow covered rewrite, 3 = ask/approval deferred rewrite
      const exitCode = typeof (error as any)?.code === "number" ? (error as any).code : (error ? -1 : 0)
      if (exitCode === 0 || exitCode === 3) {
        const rewritten = String(stdout ?? "").trim()
        if (rewritten && rewritten !== command) return resolve(rewritten)
      }
      resolve(null)
    })
  })
}

export async function tryRewriteCommand(
  toolName: string,
  command: unknown,
  agent?: string
): Promise<string | null> {
  const tool = String(toolName ?? "").toLowerCase()
  if ((tool !== "bash" && tool !== "shell") || typeof command !== "string" || !command.trim()) {
    return null
  }

  const trimmed = command.trim()

  // Bypass RTK's 99.3% compression for diff/patch inspection so Reviewer inspects raw patches
  if (
    trimmed.startsWith("git diff") ||
    trimmed.startsWith("git show") ||
    (agent === "reviewer" && (trimmed.startsWith("git diff") || trimmed.startsWith("git log") || trimmed.startsWith("git show")))
  ) {
    if (trimmed.startsWith("rtk proxy")) return null
    return `rtk proxy ${trimmed}`
  }

  // Route cargo-nextest and dx through rtk proxy so compiler error spans are preserved
  if (trimmed.startsWith("cargo nextest") || trimmed.startsWith("dx ")) {
    if (trimmed.startsWith("rtk proxy")) return null
    return `rtk proxy ${trimmed}`
  }

  if (process.env.RTK_DISABLED === "1") return null

  const rtkBin = resolveRtkPath()
  if (!rtkBin) return null

  try {
    const hookResult = await runHookOpencode(rtkBin, command, agent)
    if (hookResult) return hookResult
    return await runRtkRewrite(rtkBin, command)
  } catch {
    return null
  }
}

async function ensureRtkUsable(): Promise<boolean> {
  const rtkBin = resolveRtkPath()
  if (!rtkBin) {
    console.warn("[rtk] no rtk on OpenCode's PATH — plugin disabled")
    return false
  }
  if (!(await probeRtkHookOpencode(rtkBin))) {
    console.warn(`[rtk] ${rtkBin} has no \`rtk hook opencode\` subcommand — plugin disabled`)
    return false
  }
  return true
}

const agentBySession = new Map<string, string>()
const MAX_TRACKED_SESSIONS = 256

function rememberAgent(sessionID: unknown, agent: unknown): void {
  if (typeof sessionID !== "string" || !sessionID || typeof agent !== "string" || !agent) return
  agentBySession.delete(sessionID)
  agentBySession.set(sessionID, agent)
  while (agentBySession.size > MAX_TRACKED_SESSIONS) {
    const oldest = agentBySession.keys().next().value
    if (oldest === undefined) break
    agentBySession.delete(oldest)
  }
}

function sessionAgent(sessionID: unknown): string | undefined {
  return typeof sessionID === "string" ? agentBySession.get(sessionID) : undefined
}

const RtkOpenCodePlugin = {
  id: "rtk",

  async setup(ctx: any) {
    if (!(await ensureRtkUsable())) return

    // Hook tool.execute.before strictly to track the active agent across hooks.
    // Command rewriting is deferred to shell.create.before so OpenCode evaluates
    // agent permissions against the original command before RTK rewriting occurs.
    if (ctx?.tool?.hook) {
      await ctx.tool.hook("execute.before", async (e: any) => {
        rememberAgent(e?.sessionID ?? e?.session?.id, e?.agent)
      })
    }

    // Hook shell.create.before for OpenCode 2.x shell creation (runs after permission.assert)
    if (ctx?.shell?.hook) {
      await ctx.shell.hook("create.before", async (e: any) => {
        const agent = typeof e?.agent === "string" ? e.agent : sessionAgent(e?.sessionID ?? e?.session?.id)
        const rewritten = await tryRewriteCommand("shell", e?.command, agent)
        if (rewritten) {
          e.command = rewritten
        }
      })
    }

    console.log("[rtk] OpenCode V2 shell and tool hooks active")
  },

  async server() {
    if (!(await ensureRtkUsable())) return {}
    return {
      "tool.execute.before": async (input: any, output: any) => {
        const rewritten = await tryRewriteCommand(String(input?.tool ?? ""), output?.args?.command, input?.agent)
        if (rewritten && output?.args) {
          output.args.command = rewritten
        }
      },
    }
  },
}

export default RtkOpenCodePlugin
export { RtkOpenCodePlugin }
