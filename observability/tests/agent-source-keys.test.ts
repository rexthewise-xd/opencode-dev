import { expect, test } from "bun:test"
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { discoverAgentSourceKeys } from "../discovery/agent-source-keys"

test("agent source discovery reads only frontmatter from supported configured roots", async () => {
  const root = mkdtempSync(join(tmpdir(), "agent-source-keys-"))
  const agentFile = join(root, ".opencode", "agents", "team", "path-derived.md")
  mkdirSync(join(root, ".opencode", "agents", "team"), { recursive: true })
  writeFileSync(agentFile, [
    "---",
    "name: explicit-agent-id",
    "mode: subagent",
    "---",
    "THIS PRIVATE SYSTEM PROMPT MUST NOT BE PARSED OR RETAINED",
  ].join("\n"))
  try {
    const result = await discoverAgentSourceKeys([root], ["explicit-agent-id", "path-derived"])
    expect(result.has("explicit-agent-id")).toBe(true)
    expect(result.has("path-derived")).toBe(false)
    expect(JSON.stringify([...result])).not.toContain("PRIVATE SYSTEM PROMPT")
    expect(result.get("explicit-agent-id")).toMatch(/^markdown:[a-f0-9]{20}:/)
    expect(result.get("explicit-agent-id")).not.toContain(root)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("agent source discovery declines ambiguous files rather than fuzzy merging identities", async () => {
  const root = mkdtempSync(join(tmpdir(), "agent-source-ambiguous-"))
  const first = join(root, "agents")
  const second = join(root, "modes")
  mkdirSync(first, { recursive: true })
  mkdirSync(second, { recursive: true })
  writeFileSync(join(first, "same.md"), "---\nname: shared-id\n---\nfirst body")
  writeFileSync(join(second, "other.md"), "---\nname: shared-id\n---\nsecond body")
  try {
    const result = await discoverAgentSourceKeys([root], ["shared-id"])
    expect(result.has("shared-id")).toBe(false)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
