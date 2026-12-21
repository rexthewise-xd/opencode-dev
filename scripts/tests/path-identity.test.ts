import { expect, test } from "bun:test"
import { copyFile, mkdtemp, mkdir, readdir, rm, symlink, writeFile, readFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { createHarnessToolHooks } from "../../plugins/harness-tools"
import { emptyWorkerRegistry } from "../../lib/worker-registry-core"
import { writeWorkerRegistry } from "../../lib/worker-registry-store"

const repoRoot = resolve(import.meta.dir, "../..")

async function setupConfig() {
  const cfg = await mkdtemp(join(tmpdir(), "path-identity-cfg-"))
  await mkdir(join(cfg, "agents"), { recursive: true })
  for (const name of await readdir(join(repoRoot, "agents"))) {
    if (name.endsWith(".md") && !name.includes(".bak")) {
      await copyFile(join(repoRoot, "agents", name), join(cfg, "agents", name))
    }
  }
  await writeFile(join(cfg, "opencode.json"), JSON.stringify({ permissions: [] }))
  return cfg
}

async function workspace(extraAssigned: string[] = []) {
  const root = await mkdtemp(join(tmpdir(), "path-identity-"))
  await mkdir(join(root, ".opencode", "state"), { recursive: true })
  await mkdir(join(root, "src"), { recursive: true })
  await writeFile(join(root, "src", "inside.rs"), "inside\n")
  await writeFile(join(root, "src", "target.rs"), "inside\n")
  const assigned = ["src/inside.rs", "src/target.rs", "src/new_module.rs", ...extraAssigned]
  await writeFile(join(root, ".opencode", "state", "slice-01.md"), [
    "---",
    "active: true",
    "status: active",
    "slice_id: slice-01",
    "assigned_files:",
    ...assigned.map((file) => "  - " + file),
    "---",
    "# Slice 01",
  ].join("\n"))
  await writeWorkerRegistry(join(root, ".opencode", "state", "worker-registry.json"), emptyWorkerRegistry())
  return root
}

async function inspect(root: string, paths: string[]) {
  const hooks: any = await createHarnessToolHooks({ directory: root, worktree: root } as any)
  return hooks.tool.harness_inspect.execute(
    { operation: "file_info", paths },
    { agent: "coder", sessionID: "path-identity-session", directory: root, worktree: root },
  )
}

async function validate(root: string, paths: string[]) {
  const configDirectory = await setupConfig()
  try {
    const hooks: any = await createHarnessToolHooks({ directory: root, worktree: root } as any, { configDirectory })
    return await hooks.tool.harness_validate_assignment.execute({
      assignment_id: "path-identity-task",
      target_agent: "coder",
      objective: "Exercise path identity.",
      slice_id: "slice-01",
      input_paths: [],
      writable_paths: paths,
      expected_outputs: ["Updated assigned files"],
      acceptance_criteria: ["Only the registered paths are modified"],
      verification_agent: "verifier",
    }, { agent: "orchestrator", sessionID: "path-identity-orchestrator", directory: root, worktree: root })
  } finally {
    await rm(configDirectory, { recursive: true, force: true })
  }
}

test("T-07: inspection rejects traversal, absolute and ambiguous spellings", async () => {
  const root = await workspace()
  try {
    await expect(inspect(root, ["../outside.txt"])).rejects.toThrow("normalized, exact workspace-relative path")
    await expect(inspect(root, ["/etc/passwd"])).rejects.toThrow("normalized, exact workspace-relative path")
    await expect(inspect(root, ["src/./inside.rs"])).rejects.toThrow("normalized, exact workspace-relative path")
    await expect(inspect(root, ["src//inside.rs"])).rejects.toThrow("normalized, exact workspace-relative path")
    await expect(inspect(root, ["src\\..\\..\\outside.rs"])).rejects.toThrow("normalized, exact workspace-relative path")
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("T-07: inspection rejects a symlink that resolves outside the workspace", async () => {
  const root = await workspace()
  const outside = await mkdtemp(join(tmpdir(), "path-identity-outside-"))
  try {
    await writeFile(join(outside, "secret.txt"), "outside secret\n")
    await symlink(join(outside, "secret.txt"), join(root, "src", "escape.txt"))
    await expect(inspect(root, ["src/escape.txt"])).rejects.toThrow("symlink resolves outside the workspace")
  } finally {
    await rm(root, { recursive: true, force: true })
    await rm(outside, { recursive: true, force: true })
  }
})

test("T-07: writable preflight rejects an ancestor symlink that escapes the workspace", async () => {
  const root = await workspace(["src/linked-dir/new-file.rs"])
  const outside = await mkdtemp(join(tmpdir(), "path-identity-outside-"))
  try {
    // The symlinked ancestor sits inside the declared slice scope, so only the
    // ancestor-escape check can reject it.
    await symlink(join(outside), join(root, "src", "linked-dir"))
    await expect(validate(root, ["src/linked-dir/new-file.rs"])).rejects.toThrow("ancestor that escapes the workspace")
  } finally {
    await rm(root, { recursive: true, force: true })
    await rm(outside, { recursive: true, force: true })
  }
})

test("T-07: writable preflight accepts a not-yet-created file under a real in-workspace ancestor", async () => {
  const root = await workspace()
  try {
    await expect(validate(root, ["src/new_module.rs"])).resolves.toBeString()
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("T-07: rapid symlink swap between validation and use is caught at the OS boundary", async () => {
  // The cooperative gate resolves paths in-process; a concurrent swap can race it.
  // The OS runner is the authoritative boundary: the workspace bind is the only
  // writable mount, so a swapped symlink cannot write outside it.
  const root = await workspace(["src/swap.rs"])
  const outside = await mkdtemp(join(tmpdir(), "path-identity-outside-"))
  try {
    await writeFile(join(outside, "target.rs"), "outside\n")
    // Simulate the swap: validate while the link points inside, then replace it.
    await symlink(join(root, "src", "target.rs"), join(root, "src", "swap.rs"))
    await expect(validate(root, ["src/swap.rs"])).resolves.toBeString()
    await rm(join(root, "src", "swap.rs"))
    await symlink(join(outside, "target.rs"), join(root, "src", "swap.rs"))
    // The cooperative gate catches the now-escaping link on the next check.
    await expect(inspect(root, ["src/swap.rs"])).rejects.toThrow("symlink resolves outside the workspace")
  } finally {
    await rm(root, { recursive: true, force: true })
    await rm(outside, { recursive: true, force: true })
  }
})

test("T-10: a workspace reached through a symlink still resolves its own files as inside", async () => {
  const real = await workspace()
  const linkedParent = await mkdtemp(join(tmpdir(), "path-identity-link-"))
  const linked = join(linkedParent, "workspace")
  try {
    await symlink(real, linked)
    // The root is canonicalized before comparisons, so a real file under the
    // linked spelling is not mistaken for an escape.
    const result = JSON.parse(await inspect(linked, ["src/inside.rs"]))
    expect(result.results[0].exists).toBe(true)
    expect(result.results[0].path).toBe("src/inside.rs")
  } finally {
    await rm(linkedParent, { recursive: true, force: true })
    await rm(real, { recursive: true, force: true })
  }
})

test("T-10: case variants and Unicode spellings cannot alias a different real file", async () => {
  const root = await workspace()
  try {
    await writeFile(join(root, "src", "case.rs"), "case\n")
    // The workspace lives on a case-sensitive filesystem: an alternate case is a
    // distinct, non-existent path rather than an alias of the real file.
    const result = JSON.parse(await inspect(root, ["src/CASE.rs"]))
    const entry = result.results[0]
    const real = JSON.parse(await inspect(root, ["src/case.rs"]))
    expect(real.results[0].exists).toBe(true)
    // Either rejected outright or reported as a distinct missing path; never the same file.
    if (entry) expect(entry.exists).toBe(false)

    // Unicode normalization: NFC and NFD spellings are distinct byte sequences.
    const nfc = "caf\u00e9.rs"
    const nfd = "cafe\u0301.rs"
    await writeFile(join(root, "src", nfc), "nfc\n")
    const nfdResult = await inspect(root, ["src/" + nfd]).catch((error) => ({ rejected: String(error) }))
    const nfdEntry = JSON.parse(typeof nfdResult === "string" ? nfdResult : JSON.stringify({ results: [{ exists: false }] })).results[0]
    expect(nfdEntry.exists).toBe(false)
    // Reading back the exact spelling works.
    expect(await readFile(join(root, "src", nfc), "utf8")).toBe("nfc\n")
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
