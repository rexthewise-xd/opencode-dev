import { expect, test } from "bun:test"
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import compaction from "../../plugins/compaction"

test("compaction persistence fails closed without agent identity and stores compact slice metadata", async () => {
  const root = mkdtempSync(join(tmpdir(), "compaction-state-"))
  mkdirSync(join(root, ".opencode", "state"), { recursive: true })
  const slice = [
    "---",
    "active: true",
    "status: active",
    "slice_id: slice-09",
    "assigned_files:",
    "  - crates/core/src/lib.rs",
    "builder_files:",
    "  - crates/core/tests/lib_tests.rs",
    "---",
    "# Slice 09: Compact state",
    "",
    "This long implementation narrative must not be copied into compaction state.",
    "x".repeat(20000),
  ].join("\n")
  writeFileSync(join(root, ".opencode", "state", "slice-09.md"), slice)
  writeFileSync(join(root, ".opencode", "state", "worker-registry.json"), JSON.stringify({
    workers: [{ session_id: "worker-session-1", agent: "coder", status: "active", slice_id: "slice-09", owned_files: ["crates/core/src/lib.rs"] }],
    conflicts: [{ path: "crates/core/src/lib.rs", sessions: ["worker-session-1", "worker-session-2"] }],
  }))
  const calls: any[] = []
  let handler: ((event: any) => Promise<void>) | undefined
  const ctx = {
    location: { directory: root },
    session: {
      hook: async (_name: string, callback: (event: any) => Promise<void>) => { handler = callback },
      instructions: { entry: {
        put: async (args: any) => calls.push({ type: "put", ...args }),
        remove: async (args: any) => calls.push({ type: "remove", ...args }),
      } },
    },
  }
  try {
    await compaction.setup(ctx as any)
    await handler!({ sessionID: "session-no-agent" })
    expect(calls).toHaveLength(0)
    await handler!({ sessionID: "session-coder", agent: "coder" })
    expect(calls).toHaveLength(0)
    await handler!({ sessionID: "session-orchestrator", agent: "orchestrator" })
    expect(calls).toHaveLength(1)
    expect(calls[0].type).toBe("put")
    expect(calls[0].value).toContain("crates/core/src/lib.rs")
    expect(calls[0].value).toContain("crates/core/tests/lib_tests.rs")
    expect(calls[0].value).toContain("Active workers")
    expect(calls[0].value).toContain("worker-session-1")
    expect(calls[0].value).toContain("Worker file conflicts")
    expect(calls[0].value).not.toContain("long implementation narrative")
    expect(Buffer.byteLength(calls[0].value, "utf8")).toBeLessThanOrEqual(12000 + 64)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("compaction resolves missing event agent from the session record", async () => {
  const root = mkdtempSync(join(tmpdir(), "compaction-session-agent-"))
  mkdirSync(join(root, ".opencode", "state"), { recursive: true })
  writeFileSync(join(root, ".opencode", "state", "slice-02.md"), [
    "---", "active: true", "status: active", "slice_id: slice-02",
    "assigned_files:", "  - src/main.rs", "---", "# Slice 02",
  ].join("\n"))
  const calls: any[] = []
  let handler: ((event: any) => Promise<void>) | undefined
  const ctx = {
    location: { directory: root },
    session: {
      hook: async (_name: string, callback: (event: any) => Promise<void>) => { handler = callback },
      get: async ({ sessionID }: { sessionID: string }) => ({ data: { id: sessionID, agent: "root" } }),
      instructions: { entry: {
        put: async (args: any) => calls.push(args),
        remove: async (args: any) => calls.push(args),
      } },
    },
  }
  try {
    await compaction.setup(ctx as any)
    await handler!({ sessionID: "session-root-no-agent-field" })
    expect(calls).toHaveLength(1)
    expect(calls[0].value).toContain("slice-02")
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("compaction remains non-fatal when worker state is corrupt and instruction persistence fails", async () => {
  const root = mkdtempSync(join(tmpdir(), "compaction-fault-injection-"))
  mkdirSync(join(root, ".opencode", "state"), { recursive: true })
  writeFileSync(join(root, ".opencode", "state", "slice-03.md"), [
    "---", "active: true", "status: active", "slice_id: slice-03",
    "assigned_files:", "  - src/lib.rs", "---", "# Slice 03",
  ].join("\n"))
  writeFileSync(join(root, ".opencode", "state", "worker-registry.json"), "{not-json")
  let handler: ((event: any) => Promise<void>) | undefined
  const ctx = {
    location: { directory: root },
    session: {
      hook: async (_name: string, callback: (event: any) => Promise<void>) => { handler = callback },
      instructions: { entry: { put: async () => { throw new Error("simulated instruction store outage") }, remove: async () => {} } },
    },
  }
  try {
    await compaction.setup(ctx as any)
    await expect(handler!({ sessionID: "session-root", agent: "root" })).resolves.toBeUndefined()
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
