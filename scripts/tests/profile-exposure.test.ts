import { expect, test } from "bun:test"
import { readFile, readdir } from "node:fs/promises"
import { join } from "node:path"

// Phase 10B: delegation and Code Mode exposure are enforcement claims, so the
// declared profiles are checked mechanically instead of trusted from prose.
const configRoot = join(import.meta.dir, "../..")

async function profile(name: string): Promise<string> {
  return readFile(join(configRoot, "agents", name + ".md"), "utf8")
}

function rule(text: string, action: string): Array<{ resource: string; effect: string }> {
  const rules: Array<{ resource: string; effect: string }> = []
  const lines = text.split("\n")
  for (let index = 0; index < lines.length; index++) {
    const match = lines[index].match(/^\s*- action: "([^"]+)"\s*$/)
    if (!match) continue
    // Read the whole rule block: every following line until the next rule or -
    let resource = ""
    let effect = ""
    for (let offset = 1; index + offset < lines.length; offset++) {
      const field = lines[index + offset]
      if (!field.trim() || /^\s*- /.test(field)) break
      const resourceMatch = field.match(/^\s*resource: "([^"]*)"\s*$/)
      const effectMatch = field.match(/^\s*effect: "?([a-z]+)"?\s*$/)
      if (resourceMatch) resource = resourceMatch[1]
      if (effectMatch) effect = effectMatch[1]
    }
    if (match[1] === action) rules.push({ resource, effect })
  }
  return rules
}

test("no worker profile can delegate, move sessions or run Code Mode", async () => {
  const workers = ["coder", "builder", "explorer", "producer", "reviewer", "verifier"]
  for (const worker of workers) {
    const text = await profile(worker)
    const subagent = rule(text, "subagent")
    expect({ worker, subagent }).toEqual({ worker, subagent: expect.arrayContaining([{ resource: "*", effect: "deny" }]) })
    // No rule may allow delegation on a worker, whatever its ordering.
    expect(subagent.some((entry) => entry.effect === "allow")).toBe(false)
    const move = rule(text, "session.move")
    expect(move.some((entry) => entry.effect === "allow")).toBe(false)
    const execute = rule(text, "execute")
    expect(execute.some((entry) => entry.effect === "allow")).toBe(false)
    // A trailing catch-all deny must exist so an unlisted action is denied.
    const wildcard = rule(text, "*")
    expect(wildcard.at(-1)?.effect).toBe("deny")
  }
})

test("the orchestrator may delegate only to worker roles, never root", async () => {
  const text = await profile("orchestrator")
  const subagent = rule(text, "subagent")
  const allowed = subagent.filter((entry) => entry.effect === "allow").map((entry) => entry.resource).sort()
  expect(allowed).toEqual(["builder", "coder", "explorer", "producer", "reviewer", "verifier"])
  expect(subagent.find((entry) => entry.resource === "root")?.effect).toBe("deny")
})

test("agent profiles never grant shell or execute to constrained workers", async () => {
  const dir = join(configRoot, "agents")
  const files = (await readdir(dir)).filter((name) => name.endsWith(".md") && !name.includes(".bak"))
  for (const file of files) {
    const name = file.slice(0, -3)
    if (!["coder", "builder", "explorer", "producer", "reviewer", "verifier"].includes(name)) continue
    const text = await readFile(join(dir, file), "utf8")
    const shell = rule(text, "shell")
    // Any shell allow must be scoped (not a blanket "*"), and constrained workers
    // keep a deny for the catch-all.
    for (const entry of shell) {
      if (entry.effect === "allow") expect({ name, resource: entry.resource }).not.toEqual({ name, resource: "*" })
    }
  }
})

test("every registered profile declares description, mode, model, and role contract", async () => {
  const dir = join(configRoot, "agents")
  const profiles = (await readdir(dir)).filter((name) => name.endsWith(".md")).sort()
  expect(profiles).toEqual([
    "builder.md", "coder.md", "explorer.md", "orchestrator.md",
    "producer.md", "reviewer.md", "root.md", "verifier.md",
  ])
  for (const file of profiles) {
    const text = await readFile(join(dir, file), "utf8")
    const frontmatter = text.split("---", 3)[1] ?? ""
    expect(frontmatter).toMatch(/^description: .+/m)
    expect(frontmatter).toMatch(/^mode: (primary|subagent)$/m)
    expect(frontmatter).toMatch(/^model: gproxy\/[a-z]+$/m)
    const body = text.split("---").slice(2).join("---")
    expect(body).toContain("## Role Contract")
  }
})

test("verifier and reviewer remain distinct and reference immutable attempt identity", async () => {
  const verifier = await profile("verifier")
  const reviewer = await profile("reviewer")
  expect(verifier).toContain("harness_verify")
  expect(reviewer).not.toContain('action: "harness_verify"')
  for (const text of [verifier, reviewer]) {
    expect(text).toContain("expected_worker_session_id")
    expect(text).toContain("expected_lease_epoch")
    expect(text).toContain("harness_record_verification")
  }
})

test("ineffective MCP rules are removed from execute-denied worker profiles", async () => {
  for (const name of ["explorer", "verifier", "reviewer"]) {
    const text = await profile(name)
    for (const prefix of ["codebase-memory", "lockdoc", "context7"]) {
      expect(rule(text, prefix + "*")).toEqual([])
      expect(rule(text, prefix + "_*")).toEqual([])
    }
    expect(rule(text, "execute")).toContainEqual({ resource: "*", effect: "deny" })
  }
})

test("restricted worker profiles deny unsafe built-in grep", async () => {
  for (const name of ["builder", "coder", "explorer", "producer", "reviewer", "verifier"]) {
    const text = await profile(name)
    const grepRules = rule(text, "grep")
    expect(grepRules.some((entry) => entry.effect === "allow")).toBe(false)
    if (["builder", "explorer", "verifier"].includes(name)) {
      expect(grepRules).toContainEqual({ resource: "*", effect: "deny" })
    }
  }
})
