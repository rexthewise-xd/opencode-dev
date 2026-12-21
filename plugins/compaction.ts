import { Plugin } from "@opencode/plugin"
/**
 * OpenCode V2 Server Plugin: compaction
 *
 * Hooks `ctx.session.hook("compaction", ...)`:
 * - Reads live slice state, last verification/commit, and a bounded summary of
 *   active workers/conflicts from `.opencode/state/`. Completed slices and
 *   `REPO_MAP.md` are excluded to keep the injected block small.
 * - Persists the block through the keyed session instruction API:
 *   `ctx.session.instructions.entry.put({ sessionID, key: "slice-persistence", value })`
 *   and clears it (`remove`) when no slice is active, so stale state never
 *   accumulates in the session instructions.
 * - Applies to `orchestrator` and `root` only; subagent sessions never receive it.
 */

import { existsSync, readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { parseSliceAuthorization } from "../lib/slice-policy"

const ID = "compaction"
const ENTRY_KEY = "slice-persistence"
const MAX_BLOCK_BYTES = 12_000
const MAX_VERIFY_LINES = 24
const PERSIST_AGENTS = new Set(["orchestrator", "root"])

type Loose = Record<string, any>

interface SetupContext {
  location?: { directory?: string }
  directory?: string
  client?: any
  session?: any
  [key: string]: any
}

function readIfExists(path: string): string | null {
  try {
    return existsSync(path) ? readFileSync(path, "utf8") : null
  } catch {
    return null
  }
}

function truncateUtf8(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text
  let low = 0
  let high = text.length
  while (low < high) {
    const mid = Math.ceil((low + high) / 2)
    if (Buffer.byteLength(text.slice(0, mid), "utf8") <= maxBytes) low = mid
    else high = mid - 1
  }
  return text.slice(0, low) + "\n… (section truncated)"
}

function readState(root: string): string | null {
  const stateDir = join(root, ".opencode", "state")
  if (!existsSync(stateDir)) return null
  let files: string[]
  try { files = readdirSync(stateDir) } catch { return null }

  const active: Array<{ id: string; title: string; assigned: string[]; builder: string[] }> = []
  for (const file of files) {
    if (!/^slice-[A-Za-z0-9_-]+\.md$/.test(file)) continue
    const text = readIfExists(join(stateDir, file))
    if (!text) continue
    const parsed = parseSliceAuthorization(text)
    if (!parsed) continue
    const body = text.replace(/^---\r?\n[\s\S]*?\r?\n---\s*/, "")
    const title = body.match(/^#\s+(.+)$/m)?.[1]?.trim() ?? parsed.sliceId
    active.push({ id: parsed.sliceId, title, assigned: parsed.assignedFiles, builder: parsed.builderFiles })
  }

  const sections: string[] = []
  if (active.length === 1) {
    const slice = active[0]
    sections.push([
      "### Active slice: " + slice.id + " — " + slice.title,
      "Coder files: " + (slice.assigned.length ? slice.assigned.join(", ") : "(none)"),
      "Builder files: " + (slice.builder.length ? slice.builder.join(", ") : "(none)"),
    ].join("\n"))
  } else if (active.length > 1) {
    sections.push("### Slice state warning\nMultiple active slices detected. rust-gate denies slice-scoped writes until Orchestrator resolves the ambiguity.")
  }

  const verify = readIfExists(join(stateDir, "last-verify.txt"))
  if (verify) {
    const lines = verify.trim().split(/\r?\n/).slice(0, MAX_VERIFY_LINES)
    sections.push("### Last verification\n" + lines.join("\n"))
  }
  const commit = readIfExists(join(stateDir, "last-commit.txt"))
  if (commit?.trim()) sections.push("### Last commit\n" + commit.trim().split(/\r?\n/)[0])

  const workerState = readIfExists(join(stateDir, "worker-registry.json"))
  if (workerState) {
    try {
      const registry = JSON.parse(workerState)
      const workers = Array.isArray(registry?.workers) ? registry.workers : []
      const activeWorkers = workers.filter((worker: Loose) =>
        worker && (worker.status === "active" || worker.status === "stale")
          && typeof worker.session_id === "string" && typeof worker.agent === "string",
      ).slice(0, 8)
      if (activeWorkers.length) {
        sections.push("### Active workers\n" + activeWorkers.map((worker: Loose) => {
          const files = Array.isArray(worker.owned_files) ? worker.owned_files.slice(0, 8).join(", ") : "(none)"
          return `- ${worker.agent} [${worker.status}] session=${worker.session_id} slice=${worker.slice_id ?? "(none)"} files=${files}`
        }).join("\n"))
      }
      const conflicts = Array.isArray(registry?.conflicts) ? registry.conflicts.slice(0, 8) : []
      if (conflicts.length) {
        sections.push("### Worker file conflicts\n" + conflicts.map((conflict: Loose) =>
          `- ${String(conflict.path ?? "(unknown)")}: ${Array.isArray(conflict.sessions) ? conflict.sessions.join(", ") : "unknown sessions"}`,
        ).join("\n"))
      }
    } catch {
      // A malformed worker registry must not block compaction persistence.
    }
  }
  if (!sections.length) return null

  let remaining = MAX_BLOCK_BYTES
  const bounded: string[] = []
  for (const section of sections) {
    if (remaining <= 0) break
    const value = truncateUtf8(section, remaining)
    bounded.push(value)
    remaining -= Buffer.byteLength(value, "utf8")
  }
  return "[Compaction Persistence State]\n" + bounded.join("\n\n")
}

async function entryApi(ctx: SetupContext): Promise<any> {
  const api = ctx.session?.instructions?.entry ?? ctx.client?.session?.instructions?.entry
  return api && typeof api === "object" ? api : null
}

async function resolveSessionAgent(ctx: SetupContext, event: Loose, sessionID: string): Promise<string> {
  const direct = String(event?.agent ?? "").toLowerCase()
  if (direct) return direct
  if (typeof ctx.session?.get !== "function") return ""
  try {
    const result = await ctx.session.get({ sessionID })
    const session = result?.data ?? result
    return String(session?.agent ?? session?.info?.agent ?? session?.session?.agent ?? "").toLowerCase()
  } catch {
    return ""
  }
}

async function handleCompactionEvent(ctx: SetupContext, event: Loose): Promise<void> {
  if (!event) return

  const sessionID = event.sessionID || event.session?.id
  if (!sessionID) return
  const agent = await resolveSessionAgent(ctx, event, String(sessionID))
  if (!PERSIST_AGENTS.has(agent)) return

  const root = ctx?.location?.directory || ctx?.directory || process.cwd()
  const block = readState(root)
  const api = await entryApi(ctx)
  if (!api) return

  try {
    if (block) {
      if (typeof api.put === "function") {
        await api.put({ sessionID: String(sessionID), key: ENTRY_KEY, value: block })
      }
    } else if (typeof api.remove === "function") {
      await api.remove({ sessionID: String(sessionID), key: ENTRY_KEY })
    }
  } catch (err) {
    console.warn(
      "[compaction] instructions.entry update non-fatal error:",
      err instanceof Error ? err.message : String(err),
    )
  }
}

export default Plugin.define({
  id: ID,
  async setup(ctx: SetupContext) {
    if (typeof ctx?.session?.hook === "function") {
      await ctx.session.hook("compaction", async (event: Loose) => {
        await handleCompactionEvent(ctx, event)
      })
      console.log("[compaction] OpenCode V2 compaction session hook registered")
    } else {
      console.warn("[compaction] ctx.session.hook is unavailable; plugin running without session hook")
    }
  },
})
