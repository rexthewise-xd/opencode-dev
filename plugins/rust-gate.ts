/**
 * rust-gate — deterministic post-edit verification for OpenCode v2.
 *
 * - tool.execute.before:
 *   - Hard-denies edits to Cargo.lock, Cargo.toml, and .env files on builder/coder.
 *   - Enforces --locked on all Cargo commands for builder, coder, verifier.
 *   - Enforces exact active-slice ownership for Coder and Builder on every write path,
 *     including ast_grep_replace; rejects stale/ambiguous slice state and path escapes.
 * - tool.execute.after: remembers .rs files and active agents changed in the turn.
 * - session.idle: debounces, runs fmt, ast-grep rules, and crate-scoped cargo check:
 *   - Allows todo!() and unimplemented!() stubs for builder turns.
 *   - Strictly flags any unresolved stubs, unwraps, or panics on coder/verifier turns.
 *   - Injects concise failures back into the session.
 */

import { Plugin } from "@opencode/plugin"

const ID = "rust-gate"
// Fail-closed for autonomous workers: root has no blanket exemption.
// OPENCODE_DEV_ADMIN=1 grants root full administrative scope (human-admin
// escape hatch; never set for autonomous root-profile children). It is read at
// setup time so a running process can be started with or without it.
const fs = builtin("node:fs/promises") ?? builtin("fs/promises")
const path = builtin("node:path")
const os = builtin("node:os")
const RULES_CONFIG = process.env.OPENCODE_AST_GREP_CONFIG
  || path.resolve(import.meta.dir, "..", "ast-grep-rules", "sgconfig.yml")
import { parseSliceAuthorization } from "../lib/slice-policy"
import { getAgentCapability, pathDenialForAgent, scopedFilesForAgent } from "../lib/agent-capabilities"
import { readWorkerRegistry } from "../lib/worker-registry-store"
import { classifyToolMutation, mutationTargets } from "../lib/mutation-policy"
import { runIsolated } from "../lib/os-isolation-runner"

const DEBOUNCE_MS = 1500
const MAX_REPORT = 6000

// `docs/` is protected metadata for builder/coder, except for slice-scoped
// hazard/architecture documents that an assignment may explicitly authorize.
// Ownership still requires an exact active-slice `assigned_files` entry.

type Loose = Record<string, any>

function builtin(name: string): any {
  const p = process as unknown as { getBuiltinModule?: (n: string) => unknown }
  if (typeof p.getBuiltinModule === "function") {
    try {
      const mod = p.getBuiltinModule(name)
      if (mod) return mod
    } catch {
      /* fall through */
    }
  }
  const g = globalThis as unknown as { require?: (n: string) => unknown }
  if (typeof g.require === "function") {
    try {
      return g.require(name)
    } catch {
      /* fall through */
    }
  }
  return undefined
}

function truncate(text: string, max: number): string {
  const clean = String(text ?? "").trim()
  return clean.length <= max ? clean : `${clean.slice(0, max - 1)}\u2026`
}

function mutating(tool: string, input: Loose = {}): boolean {
  return classifyToolMutation(tool, input) === "mutation"
}

function pathsFrom(tool: string, input: Loose): string[] {
  return mutationTargets(tool, input)
}

async function assertWorkerClaim(
  root: string,
  sessionID: string,
  agent: string,
  sliceID: string,
  relativePath: string,
): Promise<void> {
  if (!sessionID) throw new Error(`rust-gate: Missing session identity; refusing write to '${relativePath}'.`)
  let registry
  try {
    registry = await readWorkerRegistry(path.join(root, ".opencode", "state", "worker-registry.json"))
  } catch (error) {
    throw new Error(`rust-gate: Worker registry is missing or unreadable; refusing write to '${relativePath}'. ${error instanceof Error ? error.message : String(error)}`)
  }

  const worker = registry.workers.find((entry) => entry.session_id === sessionID)
  if (!worker || worker.status !== "active" || worker.agent !== agent
    || worker.slice_id !== sliceID || !worker.assignment_id || !worker.owned_files.includes(relativePath)) {
    throw new Error(`rust-gate: No active reservation for '${relativePath}' in session ${sessionID}. Call harness_claim with the validated assignment ID and exact complete writable_paths; do not work around this denial.`)
  }

  // Phase 2 lease-epoch fencing: if scheduler state exists and has an active
  // attempt for this assignment, require its session_id and lease_epoch to
  // match the active attempt (stale sessions cannot mutate).
  try {
    const schedulerRaw = await fs.readFile(path.join(root, ".opencode", "state", "scheduler.json"), "utf8")
    const scheduler = JSON.parse(schedulerRaw)
    const task = Array.isArray(scheduler?.tasks)
      ? scheduler.tasks.find((entry: any) => entry.task_id === worker.assignment_id)
      : undefined
    if (task) {
      if (task.status !== "running" || !task.active_attempt
        || (task.active_attempt.session_id && task.active_attempt.session_id !== sessionID)
        || task.active_attempt.lease_epoch !== task.lease_epoch) {
        throw new Error(`rust-gate: STALE_LEASE_EPOCH or inactive scheduler attempt for '${worker.assignment_id}'; refusing write to '${relativePath}'.`)
      }
    }
  } catch (err: any) {
    if (err?.code !== "ENOENT") {
      if (err instanceof Error && err.message.startsWith("rust-gate:")) throw err
      throw new Error(`rust-gate: Scheduler state unreadable for '${worker.assignment_id}'; refusing write to '${relativePath}'.`)
    }
  }

  const assignment = registry.assignments.find((entry) => entry.assignment_id === worker.assignment_id)
  if (!assignment || assignment.status !== "claimed"
    || assignment.claimed_session_id !== sessionID
    || assignment.target_agent !== agent
    || assignment.slice_id !== sliceID
    || !assignment.writable_paths.includes(relativePath)
    || worker.owned_files.length !== assignment.writable_paths.length
    || assignment.writable_paths.some((file) => !worker.owned_files.includes(file))) {
    throw new Error(`rust-gate: Reservation for '${relativePath}' does not match a registered, claimed work package for this session. Stop and ask Orchestrator to repair the assignment contract.`)
  }

  const conflicts = registry.workers.filter((entry) =>
    entry.status === "active" && entry.session_id !== sessionID && entry.owned_files.includes(relativePath),
  )
  if (conflicts.length) {
    const owners = conflicts.map((entry) => `${entry.agent}:${entry.session_id}`).join(", ")
    throw new Error(`rust-gate: Concurrent worker conflict on '${relativePath}'. Active owner(s): ${owners}. Stop and ask Orchestrator to reassign the file.`)
  }
}

function run(
  command: string,
  args: string[],
  cwd: string,
  timeoutMs: number,
): Promise<{ code: number; stdout: string; stderr: string }> {
  // Subprocess-capable verification work (ast-grep, rustfmt, cargo check) must
  // execute inside the external OS-isolation boundary; the runner fails closed
  // when no boundary is available.
  return runIsolated({ command, args, cwd, timeoutMs }).then((result) => ({
    code: result.code,
    stdout: result.stdout,
    stderr: result.stderr,
  }))
}

async function manifestName(manifest: string): Promise<string> {
  try {
    const text = await fs.readFile(manifest, "utf8")
    let inPackage = false
    for (const line of text.split(/\r?\n/)) {
      const header = line.match(/^\s*\[([^\]]+)\]\s*$/)
      if (header) {
        inPackage = header[1] === "package"
        continue
      }
      if (!inPackage) continue
      const name = line.match(/^\s*name\s*=\s*"([^"]+)"/)
      if (name) return name[1]
    }
  } catch {
    /* unreadable manifest */
  }
  return ""
}

async function findCrateRoot(file: string): Promise<string> {
  let dir = path.dirname(file)
  for (let i = 0; i < 64; i++) {
    try {
      await fs.access(path.join(dir, "Cargo.toml"))
      return dir
    } catch {
      /* keep walking */
    }
    const parent = path.dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return ""
}

async function isMultiProjectParent(dir: string): Promise<boolean> {
  const norm = path.normalize(dir)
  const homeCode = path.normalize(path.join(os.homedir(), "Code"))
  if (norm === homeCode) {
    return true
  }

  // If directory has its own root Cargo.toml or .git, it is a single project workspace
  const hasCargo = await fs.access(path.join(norm, "Cargo.toml")).then(() => true).catch(() => false)
  const hasGit = await fs.access(path.join(norm, ".git")).then(() => true).catch(() => false)
  if (hasCargo || hasGit) {
    return false
  }

  // Check if directory contains sibling subdirectories containing Cargo.toml or .git
  try {
    const entries = await fs.readdir(norm, { withFileTypes: true })
    let subprojects = 0
    for (const ent of entries) {
      if (ent.isDirectory() && !ent.name.startsWith(".")) {
        const sub = path.join(norm, ent.name)
        const subCargo = await fs.access(path.join(sub, "Cargo.toml")).then(() => true).catch(() => false)
        const subGit = await fs.access(path.join(sub, ".git")).then(() => true).catch(() => false)
        if (subCargo || subGit) {
          subprojects++
          if (subprojects >= 2) return true
        }
      }
    }
  } catch {
    /* ignore read errors */
  }

  return false
}

interface SliceState {
  hasActiveSlice: boolean
  sliceId: string | null
  filesByScope: Record<string, string[]>
  activeCount: number
}
async function getActiveSliceState(root: string): Promise<SliceState> {
  const stateDir = path.join(root, ".opencode", "state")
  try {
    const entries = await fs.readdir(stateDir)
    const slices = entries.filter((name: string) => /^slice-[A-Za-z0-9_-]+\.md$/.test(name))
    const active = []
    for (const name of slices) {
      const content = await fs.readFile(path.join(stateDir, name), "utf8")
      const state = parseSliceAuthorization(content)
      if (state) active.push(state)
    }
    if (active.length !== 1) return { hasActiveSlice: false, sliceId: null, filesByScope: {}, activeCount: active.length }
    return { hasActiveSlice: true, sliceId: active[0].sliceId, filesByScope: active[0].filesByScope, activeCount: active.length }
  } catch {
    return { hasActiveSlice: false, sliceId: null, filesByScope: {}, activeCount: -1 }
  }
}
async function canonicalTarget(root: string, raw: string, allowOutsideRoot = false): Promise<string> {
  const resolved = path.resolve(root, raw)
  const relative = path.relative(root, resolved)
  if (!allowOutsideRoot && (!relative || relative === ".." || relative.startsWith(".." + path.sep) || path.isAbsolute(relative))) {
    throw new Error("rust-gate: Refusing workspace-root or out-of-workspace mutation target: " + raw)
  }
  try {
    const real = await fs.realpath(resolved)
    const rel = path.relative(root, real)
    if (!allowOutsideRoot && (rel === ".." || rel.startsWith(".." + path.sep) || path.isAbsolute(rel))) throw new Error("rust-gate: Symlink target escapes workspace: " + raw)
    return real
  } catch (err) {
    if ((err as any)?.code !== "ENOENT") throw err
    const realParent = await fs.realpath(path.dirname(resolved))
    const candidate = path.join(realParent, path.basename(resolved))
    const rel = path.relative(root, candidate)
    if (!allowOutsideRoot && (rel === ".." || rel.startsWith(".." + path.sep) || path.isAbsolute(rel))) throw new Error("rust-gate: Mutation target escapes workspace: " + raw)
    return candidate
  }
}

interface PendingTurn {
  files: Set<string>
  agents: Set<string>
}

export default Plugin.define({
  id: ID,
  async setup(ctx: Loose) {
    delete process.env.ARGV0
    const adminEscape = process.env.OPENCODE_DEV_ADMIN === "1"

    if (!ctx?.tool?.hook || !ctx?.event?.subscribe) {
      console.warn("[rust-gate] tool hooks or events unavailable; disabled")
      return
    }

    const rootInput = typeof ctx.location?.directory === "string" ? ctx.location.directory : process.cwd()
    let root = path.resolve(rootInput)
    try { root = await fs.realpath(root) } catch { /* fail closed on individual targets if workspace is unavailable */ }
    const pending = new Map<string, PendingTurn>()
    let timer: any = null
    let running = false
    let lastSessionID = ""

    const normalize = (p: string): string => {
      let value = String(p ?? "").trim()
      if (!value) return ""
      if (value.startsWith("file://")) {
        try {
          value = decodeURIComponent(new URL(value).pathname)
        } catch {
          return ""
        }
      }
      return path.normalize(path.isAbsolute(value) ? value : path.join(root, value))
    }

    const note = (sessionID: string, files: string[], agent?: string) => {
      if (!sessionID || !files.length) return
      let turn = pending.get(sessionID)
      if (!turn) {
        turn = { files: new Set(), agents: new Set() }
        pending.set(sessionID, turn)
      }
      for (const file of files) turn.files.add(file)
      if (agent) turn.agents.add(agent.toLowerCase())
      // Deliberately do NOT schedule flush here: rust-gate must never fire mid-turn
      // (which would shift line numbers under an active edit loop). Flush runs only
      // on session.idle, after the edit/think turn has fully settled.
    }

    const schedule = () => {
      if (timer) clearTimeout(timer)
      timer = setTimeout(() => {
        timer = null
        void flush()
      }, DEBOUNCE_MS)
    }

    const verify = async (files: string[], agents: Set<string>): Promise<string> => {
      const rust = [...new Set(files.filter((f) => f.endsWith(".rs") && !f.includes(`${path.sep}target${path.sep}`)))]
      if (!rust.length) return ""

      const display = (p: string): string => (p.startsWith(`${root}${path.sep}`) ? p.slice(root.length + 1) : p)
      const sections: string[] = []
      const isBuilderOnly = agents.has("builder") && !agents.has("coder") && !agents.has("verifier")

      try {
        await fs.access(RULES_CONFIG)
        const scan = await run("ast-grep", ["scan", "--config", RULES_CONFIG, ...rust], root, 45_000)
        if (scan.code !== 0) {
          let outputText = scan.stdout || scan.stderr
          if (isBuilderOnly) {
            // Builder is explicitly permitted to leave todo!() or unimplemented!() placeholder stubs
            const lines = outputText.split(/\r?\n/)
            const filtered = lines.filter(
              (l) => !l.includes("todo!") && !l.includes("unimplemented!") && !l.includes("todo") && !l.includes("unimplemented")
            )
            outputText = filtered.join("\n").trim()
          }
          if (outputText) {
            sections.push(`ast-grep rules failed:\n${truncate(outputText, 2000)}`)
          }
        }
      } catch {
        /* rules not installed yet */
      }

      // For coder and verifier: strictly reject any remaining placeholder stubs
      if (agents.has("coder") || agents.has("verifier")) {
        for (const file of rust) {
          try {
            const content = await fs.readFile(file, "utf8")
            const stubs = content.match(/\b(todo!|unimplemented!)\b/g)
            if (stubs) {
              sections.push(
                `rust-gate: Production code in ${display(file)} contains unresolved placeholder stubs: ${[...new Set(stubs)].join(", ")}. Stubs must be fully implemented before completion.`
              )
            }
          } catch {
            /* ignore read errors */
          }
        }
      }

      const crateGroups = new Map<string, Set<string>>()
      for (const file of rust) {
        const crateRoot = await findCrateRoot(file)
        if (!crateRoot) continue
        const name = await manifestName(path.join(crateRoot, "Cargo.toml"))
        if (!name) continue
        const names = crateGroups.get(crateRoot) ?? new Set<string>()
        names.add(name)
        crateGroups.set(crateRoot, names)
      }

      // Auto-format modified files on session.idle (never mid-turn) so line numbers stay stable
      // for the next edit anchor. Auto-format costs 0 LLM tokens and 0 extra requests.
      let rustFmtChanged = false
      if (rust.length > 0) {
        const fmt = await run("rustfmt", ["--edition", "2024", ...rust], root, 45_000)
        if (fmt.code !== 0) {
          sections.push(`rustfmt --edition 2024 failed on modified files:\n${truncate(fmt.stdout || fmt.stderr, 1500)}`)
        } else {
          rustFmtChanged = true
        }
      }

      // Always run `cargo check` (incremental, cache-warm, ~1s per crate). Deliberately do
      // not skip based on a prior successful shell `cargo check/clippy`: that could be a
      // different crate or worktree, and a false negative is far worse than one extra
      // incremental check after a turn.
      for (const [crateRoot, names] of crateGroups) {
        for (const name of names) {
          const check = await run(
            "cargo",
            ["check", "-p", name, "--locked", "--offline", "--message-format=short"],
            crateRoot,
            120_000,
          )
          if (check.code !== 0) {
            sections.push(
              `cargo check -p ${name} failed in ${display(crateRoot)}:\n${truncate(check.stderr || check.stdout, 2000)}`,
            )
          }
        }
      }

      // Refresh REPO_MAP.md after auto-formatting so line numbers stay exact for the next edit.
      // Runs after rustfmt completes (P0-1 + P2-1); non-fatal if oc-map is unavailable.
      if (rustFmtChanged) {
        try {
          const map = await run("oc-map", [], root, 60_000)
          if (map.code !== 0) {
            sections.push(`oc-map refresh failed after rustfmt:\n${truncate(map.stderr || map.stdout, 500)}`)
          }
        } catch {
          /* oc-map refresh non-fatal */
        }
      }

      return truncate(sections.join("\n\n"), MAX_REPORT)
    }

    const flush = async () => {
      if (running) {
        schedule()
        return
      }
      running = true
      try {
        for (const [sessionID, turn] of [...pending.entries()]) {
          pending.delete(sessionID)
          const report = await verify([...turn.files], turn.agents)
          if (!report) continue
          try {
            await ctx.session.prompt({
              sessionID,
              text: `rust-gate blocked completion. Fix these before continuing:\n\n${report}`,
            })
          } catch (err) {
            console.warn("[rust-gate] prompt failed:", err instanceof Error ? err.message : String(err))
          }
        }
      } finally {
        running = false
      }
    }

    await ctx.tool.hook("execute.before", async (event: Loose) => {
      if (event?.sessionID) lastSessionID = String(event.sessionID)

      const agent = String(event?.agent ?? "").toLowerCase()
      // Administrative escape hatch is explicit and environment-controlled; no
      // autonomous root-profile session gets a blanket guardrail exemption.
      if (agent === "root" && adminEscape) return

      const tool = String(event?.tool ?? "").toLowerCase()

      // Parent-directory launch guard: non-root sessions cannot run in multi-project containers like ~/Code
      if (await isMultiProjectParent(root)) {
        const cmd = String(event.input?.command ?? "").trim()
        const isCargoOrIndexing = /(?:^|\s|rtk\s+)(?:cargo|dx|lockdoc|codebase-memory)/i.test(cmd)
        if (mutating(tool, event.input ?? {}) || ((tool === "shell" || tool === "bash") && isCargoOrIndexing)) {
          throw new Error(
            `rust-gate: Multi-project parent directory detected (${root}). Launch OpenCode from inside an individual project root (e.g. ~/Code/<repo>), not from ~/Code directly. Switch to Root if performing cross-repo maintenance.`
          )
        }
      }

      // Enforce --locked on all Cargo commands to prevent mutating Cargo.lock
      if (tool === "shell" || tool === "bash") {
        const cmd = String(event.input?.command ?? "").trim()
        const cargoMatch = /(?:^|\s|rtk\s+)cargo\s+([a-z0-9_-]+)/i.exec(cmd)
        if (cargoMatch) {
          const subcmd = cargoMatch[1].toLowerCase()
          const gatedSubcommands = [
            "check", "build", "test", "nextest", "clippy", "hack", "doc", "run", "xwin", "ndk"
          ]
          if (gatedSubcommands.includes(subcmd) && !cmd.includes("--locked")) {
            throw new Error(
              `rust-gate: Cargo command '${cmd}' must include '--locked' to prevent silent mutation of Cargo.lock and lockdoc invalidation.`
            )
          }
        }
      }

      if (!mutating(tool, event.input ?? {})) return
      const rawTargets = pathsFrom(tool, event.input ?? {})
      if (tool === "ast_grep_replace" && (!rawTargets.length || rawTargets.length !== (event.input?.paths ?? []).length)) {
        throw new Error("rust-gate: ast_grep_replace apply=true requires an explicit non-empty paths array. Workspace-wide/default-dot replacement is denied.")
      }
      if (!rawTargets.length) throw new Error("rust-gate: Cannot authorize " + tool + ": no explicit file target was provided.")
      for (const raw of rawTargets) {
        const file = await canonicalTarget(root, raw, agent === "root")
        try {
          if ((await fs.stat(file)).isDirectory()) throw new Error("rust-gate: Directory-wide mutation is denied: " + raw)
        } catch (err) {
          if ((err as any)?.code !== "ENOENT") throw err
        }
        const rel = file.startsWith(`${root}${path.sep}`) ? file.slice(root.length + 1) : file
        const forwardRel = rel.replace(/\\/g, "/")

        // Unconditional guard: only Orchestrator and Root may modify .opencode/state/ or .opencode/**
        if (
          (forwardRel.startsWith(".opencode/state/") || forwardRel.startsWith(".opencode/") || forwardRel === ".opencode") &&
          agent !== "orchestrator" &&
          !(agent === "root" && adminEscape)
        ) {
          throw new Error(
            `rust-gate: Agent '${agent}' is denied from modifying '${rel}'. Only Orchestrator and Root may manage state files.`
          )
        }
        if (/(^|\/)Cargo\.lock$/.test(file)) {
          throw new Error("rust-gate: Cargo.lock is generated; change it with Cargo, not by editing.")
        }
        if (/(^|\/)\.env(\.|$)/.test(file) && !/(^|\/)\.env\.(example|sample|template)$/.test(file)) {
          throw new Error("rust-gate: .env files are secret-bearing and not editable.")
        }

        const capability = getAgentCapability(agent)
        if (!capability) {
          throw new Error("rust-gate: unregistered agent '" + agent + "' cannot mutate workspace files. Register its capability and explicit permissions first.")
        }
        if (agent === "root") {
          const isOutside = !file.startsWith(`${root}${path.sep}`) && file !== root
          if (isOutside) continue
        }
        if (agent === "root" && adminEscape) continue
        if (agent === "orchestrator") {
          const stateParts = forwardRel.split("/")
          const allowedStateFile = (stateParts.length === 3 && stateParts[0] === ".opencode" && stateParts[1] === "state" && stateParts[2].endsWith(".md"))
            || forwardRel === ".opencode/state/pending-commit.txt"
            || forwardRel === "docs/STATUS.md"
          if (!allowedStateFile) {
            throw new Error("rust-gate: Orchestrator may edit only .opencode/state/*.md, .opencode/state/pending-commit.txt and docs/STATUS.md; denied '" + forwardRel + "'.")
          }
          continue
        }
        if (!capability.sliceScopes.length) {
          throw new Error("rust-gate: read-only agent '" + agent + "' is denied from workspace mutation.")
        }

        const denial = pathDenialForAgent(agent, forwardRel)
        if (denial) {
          throw new Error("rust-gate: " + agent + " is denied from editing '" + forwardRel + "' by the central path policy: " + denial)
        }

        const state = await getActiveSliceState(root)
        if (!state.hasActiveSlice || !state.sliceId) {
          const detail = state.activeCount < 0
            ? "state directory unreadable"
            : "found " + state.activeCount + " active slice files"
          throw new Error("rust-gate: " + agent + " cannot edit without exactly one active, valid slice (" + detail + ").")
        }
        const allowedFiles = scopedFilesForAgent(agent, state.filesByScope)
        if (!allowedFiles.length) {
          throw new Error("rust-gate: " + agent + " has no paths in its declared active-slice scopes: " + capability.sliceScopes.join(", "))
        }
        const targetRelative = path.relative(root, file).split(path.sep).join("/")
        if (!allowedFiles.includes(targetRelative)) {
          throw new Error("rust-gate: " + agent + " edit denied for '" + targetRelative + "': not in its declared active-slice resource scopes.")
        }
        await assertWorkerClaim(root, String(event?.sessionID ?? ""), agent, state.sliceId, targetRelative)
      }
    })

    await ctx.tool.hook("execute.after", async (event: Loose) => {
      if (event?.sessionID) lastSessionID = String(event.sessionID)
      const agent = String(event?.agent ?? "").toLowerCase()
      if (agent === "root" && adminEscape) return

      if (event?.status === "error") return
      if (!mutating(String(event?.tool ?? "").toLowerCase(), event.input ?? {})) return
      const files = pathsFrom(String(event.tool ?? "").toLowerCase(), event.input ?? {}).map(normalize)
      const sessionID = String(event?.sessionID ?? lastSessionID ?? "")
      note(sessionID, files, event?.agent)
    })

    const controller = new AbortController()
    void (async () => {
      try {
        for await (const event of ctx.event.subscribe({ types: ["session.idle"], signal: controller.signal })) {
          const data = event?.data ?? {}
          const sessionID = String(
            data.sessionID ?? data.session?.id ?? data.info?.id ?? event?.sessionID ?? lastSessionID ?? "",
          )
          if (sessionID) lastSessionID = sessionID
          if (sessionID && pending.has(sessionID)) schedule()
        }
      } catch (err) {
        if (!controller.signal.aborted) {
          console.warn("[rust-gate] event stream ended:", err instanceof Error ? err.message : String(err))
        }
      }
    })()

    return () => controller.abort()
  },
})
