#!/usr/bin/env bun
/**
 * Deterministic, zero-LLM-token repo map generator for OpenCode v2.
 *
 * Works both inside OpenCode via `/map` (via plugins/workspace-map.ts),
 * automatically on `write`/`edit` of `.rs` files, and from the terminal via `oc-map`.
 *
 * Scans Rust files under `crates/` and `src/` (including `tests/`),
 * computes exact line counts (flagging >400 WARN / >500 OVER), extracts
 * top-level public items and `impl` `pub fn` signatures with exact `:line`
 * numbers, and writes `.opencode/state/REPO_MAP.md`.
 */

delete process.env.ARGV0

import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs"
import { join, relative, resolve } from "node:path"

const FORBIDDEN_DIRS = new Set([
  "/",
  "/home",
  "/home/rex",
  "/home/rex/Code",
  "/home/rex/.config",
  "/home/rex/.config/opencode-dev",
])

interface SymbolEntry {
  line: number
  kind: string
  signature: string
}

interface FileMap {
  relPath: string
  lines: number
  flag: "WARN >400" | "OVER >500" | null
  symbols: SymbolEntry[]
}

function assertSafeTargetDir(dir: string): string {
  const resolved = resolve(dir)
  let real = resolved
  try {
    real = realpathSync(resolved)
  } catch {
    /* keep resolved */
  }
  if (FORBIDDEN_DIRS.has(resolved) || FORBIDDEN_DIRS.has(real)) {
    throw new Error(
      `Refusing to run workspace-map inside protected/parent directory: ${real}\n` +
        `Please cd into a specific project directory (e.g. ~/Code/<project>) before running /map or oc-map.`
    )
  }
  return real
}

function collectRustFiles(rootDir: string): string[] {
  const results: string[] = []
  const roots = ["crates", "src", "tests"]

  const walk = (dir: string) => {
    let entries: any[]
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    entries.sort((a, b) => a.name.localeCompare(b.name))
    for (const entry of entries) {
      if (entry.name === "target" || entry.name === ".git" || entry.name === "node_modules") {
        continue
      }
      const full = join(dir, entry.name)
      if (entry.isDirectory()) {
        walk(full)
      } else if (entry.isFile() && entry.name.endsWith(".rs")) {
        results.push(full)
      }
    }
  }

  for (const r of roots) {
    const candidate = join(rootDir, r)
    if (existsSync(candidate)) {
      walk(candidate)
    }
  }

  // Fallback: if neither crates/ nor src/ existed, scan top-level skipping target/.git
  if (results.length === 0) {
    let entries: any[] = []
    try {
      entries = readdirSync(rootDir, { withFileTypes: true })
    } catch {
      return []
    }
    for (const entry of entries) {
      if (entry.name === "target" || entry.name === ".git" || entry.name === ".opencode") continue
      const full = join(rootDir, entry.name)
      if (entry.isDirectory()) walk(full)
      else if (entry.isFile() && entry.name.endsWith(".rs")) results.push(full)
    }
  }

  return results
}

function countExactLines(content: string): number {
  if (content.length === 0) return 0
  const normalized = content.replace(/\r\n/g, "\n")
  const trimmed = normalized.endsWith("\n") ? normalized.slice(0, -1) : normalized
  if (trimmed.length === 0) return 0
  return trimmed.split("\n").length
}

/**
 * Computes net brace depth change and strips comments/strings on a single line.
 * Maintains `inBlockComment` across lines.
 */
function stripCommentsAndCountBraces(
  line: string,
  state: { inBlockComment: boolean }
): { code: string; braceDelta: number } {
  let code = ""
  let braceDelta = 0
  let i = 0
  let inString = false
  let inChar = false

  while (i < line.length) {
    const ch = line[i]
    const next = line[i + 1]

    if (state.inBlockComment) {
      if (ch === "*" && next === "/") {
        state.inBlockComment = false
        i += 2
        continue
      }
      i++
      continue
    }

    if (inString) {
      if (ch === "\\") {
        i += 2
        continue
      }
      if (ch === '"') {
        inString = false
      }
      i++
      continue
    }

    if (inChar) {
      if (ch === "\\") {
        i += 2
        continue
      }
      if (ch === "'") {
        inChar = false
      }
      i++
      continue
    }

    if (ch === "/" && next === "/") {
      break
    }
    if (ch === "/" && next === "*") {
      state.inBlockComment = true
      i += 2
      continue
    }
    if (ch === '"') {
      inString = true
      code += '"'
      i++
      continue
    }
    if (ch === "'" && (next === "\\" || (i + 2 < line.length && line[i + 2] === "'"))) {
      inChar = true
      i++
      continue
    }

    if (ch === "{") braceDelta++
    else if (ch === "}") braceDelta--

    code += ch
    i++
  }

  return { code, braceDelta }
}

function findTerminatorOutsideDelims(raw: string): number {
  let paren = 0
  let bracket = 0
  let angle = 0
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]
    const prev = raw[i - 1]
    if (ch === "(") paren++
    else if (ch === ")") paren = Math.max(0, paren - 1)
    else if (ch === "[") bracket++
    else if (ch === "]") bracket = Math.max(0, bracket - 1)
    else if (ch === "<") angle++
    else if (ch === ">" && prev !== "-") angle = Math.max(0, angle - 1)
    else if (paren === 0 && bracket === 0) {
      if (ch === "{" || ch === ";") return i
    }
  }
  return -1
}

function cleanSignature(raw: string, maxLen = 110): string {
  const cut = findTerminatorOutsideDelims(raw)
  let sig = cut !== -1 ? raw.slice(0, cut) : raw

  sig = sig
    .replace(/\s+/g, " ")
    .replace(/\(\s+/g, "(")
    .replace(/\s+\)/g, ")")
    .replace(/,\s+\)/g, ")")
    .trim()
  if (sig.endsWith("=")) sig = sig.slice(0, -1).trim()
  if (sig.length > maxLen) {
    sig = `${sig.slice(0, maxLen - 3).trimEnd()}...`
  }
  return sig
}

function formatImplTarget(implHeader: string): string {
  let clean = implHeader.replace(/\s+/g, " ").trim()
  const braceIdx = clean.indexOf("{")
  if (braceIdx !== -1) clean = clean.slice(0, braceIdx).trim()
  const whereIdx = clean.indexOf(" where ")
  if (whereIdx !== -1) clean = clean.slice(0, whereIdx).trim()

  // Strip leading `unsafe impl` or `impl` and generic params on impl
  clean = clean.replace(/^(?:unsafe\s+)?impl(?:<[^>]*>)?\s+/, "")
  const forMatch = clean.match(/^(.+?)\s+for\s+(.+)$/)
  if (forMatch) {
    return `${forMatch[2].trim()}`
  }
  return clean.trim()
}

function collectMultiLineStatement(
  lines: string[],
  startIdx: number,
  initialCode: string
): string {
  let combined = initialCode.trim()
  if (findTerminatorOutsideDelims(combined) !== -1) return combined
  for (let j = startIdx + 1; j < Math.min(lines.length, startIdx + 12); j++) {
    const lineOnly = lines[j].replace(/\/\/.*$/, "").trim()
    if (!lineOnly) continue
    combined += " " + lineOnly
    if (findTerminatorOutsideDelims(combined) !== -1) break
  }
  return combined
}

export function extractRustSymbols(content: string): SymbolEntry[] {
  const rawLines = content.replace(/\r\n/g, "\n").split("\n")
  const symbols: SymbolEntry[] = []
  const state = { inBlockComment: false }

  let depth = 0
  let activeImplTarget: string | null = null
  let activeImplDepth = -1
  let pendingImplBuffer = ""

  for (let i = 0; i < rawLines.length; i++) {
    const lineNum = i + 1
    const { code, braceDelta } = stripCommentsAndCountBraces(rawLines[i], state)
    const trimmed = code.trim()
    const depthBefore = depth
    depth = Math.max(0, depth + braceDelta)

    if (activeImplTarget !== null && depth < activeImplDepth) {
      activeImplTarget = null
      activeImplDepth = -1
    }

    if (!trimmed) {
      continue
    }

    // Track impl blocks starting at depth 0
    if (depthBefore === 0) {
      if (/^(?:unsafe\s+)?impl\b/.test(trimmed) || pendingImplBuffer) {
        pendingImplBuffer = pendingImplBuffer ? `${pendingImplBuffer} ${trimmed}` : trimmed
        if (pendingImplBuffer.includes("{")) {
          activeImplTarget = formatImplTarget(pendingImplBuffer)
          activeImplDepth = depth
          pendingImplBuffer = ""
          continue
        }
        if (pendingImplBuffer.includes(";")) {
          pendingImplBuffer = ""
        }
        continue
      }

      // Top-level public items
      const topMatch = trimmed.match(
        /^pub\s+(?:(async|const|unsafe)\s+)?(mod|struct|enum|trait|type|const|fn)\b/
      )
      if (topMatch) {
        const kind = topMatch[2]
        const fullStmt = collectMultiLineStatement(rawLines, i, trimmed)
        let sig = cleanSignature(fullStmt)
        // Keep const/type compact without value expressions
        if ((kind === "const" || kind === "type") && sig.includes("=")) {
          sig = sig.split("=")[0].trim()
        }
        symbols.push({ line: lineNum, kind, signature: sig })
      }
    } else if (activeImplTarget !== null && depthBefore === activeImplDepth) {
      // Direct items inside top-level impl block
      const fnMatch = trimmed.match(/^pub\s+(?:(?:async|const|unsafe)\s+)?fn\s+([A-Za-z0-9_]+)/)
      if (fnMatch) {
        const fullStmt = collectMultiLineStatement(rawLines, i, trimmed)
        let sig = cleanSignature(fullStmt)
        sig = sig.replace(/^(pub\s+(?:(?:async|const|unsafe)\s+)?fn\s+)/, `$1${activeImplTarget}::`)
        symbols.push({ line: lineNum, kind: "method", signature: sig })
      }
    }
  }

  return symbols
}

function buildMarkdownReport(rootDir: string, files: FileMap[]): { markdown: string; symbolCount: number } {
  let totalSymbols = 0
  const lines: string[] = [
    "# Repository Map",
    `Generated deterministically for \`${rootDir}\``,
    "",
  ]

  // Group by crate (crates/<name>) or top-level bucket
  const groups = new Map<string, FileMap[]>()
  for (const f of files) {
    totalSymbols += f.symbols.length
    const m = f.relPath.match(/^crates\/([^/]+)\//)
    const group = m ? `crates/${m[1]}` : "workspace"
    const arr = groups.get(group) ?? []
    arr.push(f)
    groups.set(group, arr)
  }

  lines.push(`Summary: ${files.length} files, ${totalSymbols} public symbols`, "")

  for (const [group, items] of groups) {
    lines.push(`## ${group}`)
    for (const f of items) {
      const flagBadge = f.flag ? ` **[${f.flag}]**` : ""
      lines.push(`- \`${f.relPath}\` (${f.lines} lines)${flagBadge}`)
      for (const s of f.symbols) {
        lines.push(`  - :${s.line} \`${s.signature}\``)
      }
    }
    lines.push("")
  }

  return { markdown: lines.join("\n").trimEnd() + "\n", symbolCount: totalSymbols }
}

export async function runWorkspaceMap(targetDir: string): Promise<string> {
  const dir = assertSafeTargetDir(targetDir)
  const rustFiles = collectRustFiles(dir)

  const fileMaps: FileMap[] = rustFiles.map((absPath) => {
    const relPath = relative(dir, absPath).replace(/\\/g, "/")
    const content = readFileSync(absPath, "utf8")
    const lineCount = countExactLines(content)
    const flag = lineCount > 500 ? "OVER >500" : lineCount > 400 ? "WARN >400" : null
    const symbols = extractRustSymbols(content)
    return { relPath, lines: lineCount, flag, symbols }
  })

  const { markdown, symbolCount } = buildMarkdownReport(dir, fileMaps)
  const stateDir = join(dir, ".opencode", "state")
  mkdirSync(stateDir, { recursive: true })
  writeFileSync(join(stateDir, "REPO_MAP.md"), markdown, "utf8")

  return `Updated .opencode/state/REPO_MAP.md: ${fileMaps.length} files, ${symbolCount} symbols`
}

if (import.meta.main) {
  const arg = process.argv[2]
  if (arg === "-h" || arg === "--help" || arg === "help") {
    console.log("Usage: oc-map [directory]\nRegenerate .opencode/state/REPO_MAP.md for a Rust workspace.")
    process.exit(0)
  }
  const target = arg ? resolve(arg) : process.cwd()
  runWorkspaceMap(target)
    .then((summary) => console.log(summary))
    .catch((err) => {
      console.error(err instanceof Error ? err.message : String(err))
      process.exit(1)
    })
}
