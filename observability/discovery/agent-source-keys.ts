import { createHash } from "node:crypto"
import { createReadStream } from "node:fs"
import { readdir } from "node:fs/promises"
import { createInterface } from "node:readline"
import { extname, relative, resolve, sep, join } from "node:path"

const AGENT_DIRECTORIES = ["agents", "agent", "mode", "modes"]
const MAX_DEPTH = 8
const MAX_FILES = 10_000
const MAX_FRONTMATTER_BYTES = 32 * 1024

function opaqueRoot(root: string): string {
  return createHash("sha256").update(resolve(root)).digest("hex").slice(0, 20)
}

async function frontmatterName(path: string): Promise<string | null> {
  const stream = createReadStream(path, { encoding: "utf8", highWaterMark: 4096 })
  const lines = createInterface({ input: stream, crlfDelay: Infinity })
  let inFrontmatter = false
  let bytes = 0
  try {
    for await (const line of lines) {
      bytes += Buffer.byteLength(line, "utf8") + 1
      if (bytes > MAX_FRONTMATTER_BYTES) return null
      if (!inFrontmatter) {
        if (line.trim() === "---") inFrontmatter = true
        else if (line.trim()) return null
        continue
      }
      if (line.trim() === "---") return null
      const match = /^\s*name\s*:\s*(.*?)\s*(?:#.*)?$/.exec(line)
      if (!match) continue
      const raw = match[1]
      const unquoted = (raw.startsWith('"') && raw.endsWith('"')) || (raw.startsWith("'") && raw.endsWith("'"))
        ? raw.slice(1, -1)
        : raw
      const name = unquoted.replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 256)
      return name || null
    }
    return null
  } finally {
    lines.close()
    stream.destroy()
  }
}

async function agentMarkdownFiles(directory: string, depth = 0, count = { value: 0 }): Promise<string[]> {
  if (depth > MAX_DEPTH || count.value >= MAX_FILES) return []
  let entries
  try { entries = await readdir(directory, { withFileTypes: true }) } catch { return [] }
  const files: string[] = []
  for (const entry of entries) {
    if (count.value >= MAX_FILES) break
    const path = join(directory, entry.name)
    if (entry.isDirectory()) files.push(...await agentMarkdownFiles(path, depth + 1, count))
    else if (entry.isFile() && extname(entry.name).toLowerCase() === ".md") {
      count.value += 1
      files.push(path)
    }
  }
  return files
}

/**
 * Returns stable keys only when a resolved agent ID maps to one discovered file.
 * Only Markdown frontmatter is read; system prompt bodies are not parsed or retained.
 * Config-map agents without a stable source ID remain display-name based and can be
 * reconciled by the user if a rename makes the association uncertain.
 */
export async function discoverAgentSourceKeys(
  roots: readonly string[],
  resolvedAgentNames: readonly string[],
): Promise<ReadonlyMap<string, string>> {
  const allowedNames = new Set(resolvedAgentNames.filter((name) => typeof name === "string" && name.length > 0))
  const matches = new Map<string, Set<string>>()

  for (const rootValue of [...new Set(roots.map((root) => resolve(root)))]) {
    const root = resolve(rootValue)
    const rootKey = opaqueRoot(root)
    const agentDirs = new Set<string>()
    for (const base of [root, join(root, ".opencode")]) {
      for (const directory of AGENT_DIRECTORIES) agentDirs.add(join(base, directory))
    }
    for (const agentDirectory of agentDirs) {
      const files = await agentMarkdownFiles(agentDirectory)
      for (const file of files) {
        const relativeFile = relative(agentDirectory, file).split(sep).join("/")
        const pathName = relativeFile.replace(/\.md$/i, "")
        const name = await frontmatterName(file) ?? pathName
        if (!allowedNames.has(name)) continue
        const location = relative(root, file).split(sep).join("/")
        const key = `markdown:${rootKey}:${location}`
        const keys = matches.get(name) ?? new Set<string>()
        keys.add(key)
        matches.set(name, keys)
      }
    }
  }

  const result = new Map<string, string>()
  for (const [name, keys] of matches) if (keys.size === 1) result.set(name, [...keys][0])
  return result
}
