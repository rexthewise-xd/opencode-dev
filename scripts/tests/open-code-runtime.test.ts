import { expect, test } from "bun:test"
import { checkOpenCodeRuntimeContract, createOpenCodeV2Adapter, MINIMUM_OPENCODE_RUNTIME_VERSION, SUPPORTED_OPENCODE_RUNTIME_VERSION } from "../../lib/open-code-runtime"

function runtime(version: string) {
  const method = async () => ({})
  return {
    app: { version },
    tool: { transform: method },
    permission: { assert: method },
    session: { create: method, prompt: method, remove: method, interrupt: method },
  }
}

test("the native V2 adapter accepts the verified runtime and newer versions on the same major line", () => {
  expect(checkOpenCodeRuntimeContract(runtime(SUPPORTED_OPENCODE_RUNTIME_VERSION))).toEqual({
    status: "supported",
    version: SUPPORTED_OPENCODE_RUNTIME_VERSION,
  })
  expect(checkOpenCodeRuntimeContract(runtime(MINIMUM_OPENCODE_RUNTIME_VERSION))).toEqual({
    status: "supported",
    version: MINIMUM_OPENCODE_RUNTIME_VERSION,
  })
  expect(checkOpenCodeRuntimeContract(runtime("2.6.8"))).toEqual({ status: "supported", version: "2.6.8" })
  expect(checkOpenCodeRuntimeContract(runtime("2.6.7-1"))).toEqual({ status: "supported", version: "2.6.7-1" })
})

test("the native V2 adapter rejects older versions, unknown major lines and missing APIs", () => {
  expect(checkOpenCodeRuntimeContract(runtime("2.5.0"))).toMatchObject({
    status: "unsupported",
    version: "2.5.0",
    missing: [],
  })
  expect(checkOpenCodeRuntimeContract(runtime("3.0.0"))).toMatchObject({ status: "unsupported", missing: [] })
  expect(checkOpenCodeRuntimeContract(runtime("unknown"))).toMatchObject({ status: "unsupported", missing: [] })

  const missingPrompt = runtime(SUPPORTED_OPENCODE_RUNTIME_VERSION)
  missingPrompt.session.prompt = undefined
  expect(checkOpenCodeRuntimeContract(missingPrompt)).toMatchObject({
    status: "unsupported",
    version: SUPPORTED_OPENCODE_RUNTIME_VERSION,
    missing: ["session.prompt"],
  })
})

test("createOpenCodeV2Adapter maps session lifecycle, preserves location.directory, and reports capabilities", async () => {
  const calls: any[] = []
  const adapter = createOpenCodeV2Adapter({
    app: { version: SUPPORTED_OPENCODE_RUNTIME_VERSION },
    tool: { transform: async () => ({}), list: async () => [] },
    permission: { assert: async () => {} },
    event: { subscribe: async function* () {} },
    session: {
      create: async (input: any) => { calls.push({ method: "create", input }); return { id: "s-1" } },
      prompt: async (input: any) => { calls.push({ method: "prompt", input }); return { id: "p-1" } },
      remove: async (input: any) => { calls.push({ method: "remove", input }); return true },
      interrupt: async (input: any) => { calls.push({ method: "interrupt", input }); return true },
      get: async () => ({}),
    },
  })
  expect(adapter.contract).toEqual({ status: "supported", version: SUPPORTED_OPENCODE_RUNTIME_VERSION })
  expect(adapter.capabilities).toEqual({ session_get: true, tool_list: true, event_subscribe: true })

  await adapter.session.create({
    body: { title: "wt", agent: "coder" },
    query: { directory: "/tmp/worktree-1" },
  })
  await adapter.session.create({
    body: { title: "explicit", agent: "coder", location: { directory: "/tmp/explicit" } },
    query: { directory: "/tmp/ignored" },
  })
  await adapter.session.promptAsync({
    path: { id: "s-1" },
    body: { agent: "coder", parts: [{ type: "text", text: "go" }] },
  })
  await adapter.session.delete({ path: { id: "s-1" } })
  await adapter.session.abort({ path: { id: "s-1" } })

  expect(calls).toEqual([
    { method: "create", input: { title: "wt", agent: "coder", location: { directory: "/tmp/worktree-1" } } },
    { method: "create", input: { title: "explicit", agent: "coder", location: { directory: "/tmp/explicit" } } },
    { method: "prompt", input: { sessionID: "s-1", text: "go", resume: true } },
    { method: "remove", input: { sessionID: "s-1" } },
    { method: "interrupt", input: { sessionID: "s-1" } },
  ])
})
