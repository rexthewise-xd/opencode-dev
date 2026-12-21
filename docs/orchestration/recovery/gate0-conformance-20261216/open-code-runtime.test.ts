import { expect, test } from "bun:test"
import { checkOpenCodeRuntimeContract, SUPPORTED_OPENCODE_RUNTIME_VERSION } from "../../lib/open-code-runtime"

function runtime(version: string) {
  const method = async () => ({})
  return {
    app: { version },
    tool: { transform: method },
    permission: { assert: method },
    session: { create: method, prompt: method, remove: method, interrupt: method },
  }
}

test("the native V2 adapter accepts only its pinned runtime and required API surface", () => {
  expect(checkOpenCodeRuntimeContract(runtime(SUPPORTED_OPENCODE_RUNTIME_VERSION))).toEqual({
    status: "supported",
    version: SUPPORTED_OPENCODE_RUNTIME_VERSION,
  })
  expect(checkOpenCodeRuntimeContract(runtime("2.5.0"))).toMatchObject({
    status: "unsupported",
    version: "2.5.0",
    missing: [],
  })

  const missingPrompt = runtime(SUPPORTED_OPENCODE_RUNTIME_VERSION)
  missingPrompt.session.prompt = undefined
  expect(checkOpenCodeRuntimeContract(missingPrompt)).toMatchObject({
    status: "unsupported",
    version: SUPPORTED_OPENCODE_RUNTIME_VERSION,
    missing: ["session.prompt"],
  })
})
