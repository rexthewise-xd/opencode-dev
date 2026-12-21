import { Plugin } from "@opencode/plugin"
/**
 * OpenCode V2 Server Plugin: ast-grep
 *
 * Exposes two native direct tools via ctx.tool.transform:
 * - ast_grep_search: syntax-aware read-only AST search
 * - ast_grep_replace: structural multi-file rewrite (dry-run by default, apply=true to write)
 *
 * Configured with options: { codemode: false } and explicit ctx.permission.assert
 * so tools are called directly and gated by per-agent permissions.
 */

import { runIsolated } from "../lib/os-isolation-runner"

const ID = "ast-grep"
const BIN_ENV = "AST_GREP_BIN"
const STRICTNESS_VALUES = ["cst", "smart", "ast", "relaxed", "signature", "template"] as const

type Loose = Record<string, any>

interface RunResult {
  code: number
  stdout: string
  stderr: string
  spawnError?: string
  timedOut?: boolean
  outputLimitExceeded?: boolean
}

function runBinary(
  bin: string,
  args: string[],
  cwd: string,
  timeoutMs: number,
  signal?: AbortSignal,
  maxOutputBytes = 2 * 1024 * 1024
): Promise<RunResult> {
  // ast-grep is a project-executable subprocess (search and rewrite both run
  // it), so it executes inside the OS-isolation boundary; the runner fails
  // closed. `spawnError`/`timedOut` semantics are preserved for callers.
  return runIsolated({ command: bin, args, cwd, timeoutMs, signal }).then((result) => {
    if (!result.isolated) return { code: result.code, stdout: "", stderr: result.stderr, spawnError: result.stderr }
    const limited = applyOutputLimit(result.stdout, result.stderr, maxOutputBytes)
    return {
      code: result.code,
      stdout: limited.stdout,
      stderr: limited.stderr,
      timedOut: /\[timed out after \d+s\]/.test(result.stderr),
      outputLimitExceeded: limited.limited,
    }
  })
}

function applyOutputLimit(stdout: string, stderr: string, maxBytes: number): { stdout: string; stderr: string; limited: boolean } {
  let out = stdout
  let err = stderr
  let limited = false
  if (out.length > maxBytes) {
    out = out.slice(0, maxBytes)
    limited = true
  }
  if (err.length > maxBytes) {
    err = err.slice(0, maxBytes)
    limited = true
  }
  return { stdout: out, stderr: err, limited }
}

function findBinary(): string {
  return (process.env[BIN_ENV] ?? "ast-grep").trim()
}

function optionArgs(input: Loose): string[] {
  const args: string[] = []
  if (typeof input?.lang === "string" && input.lang.trim()) {
    args.push("--lang", input.lang.trim())
  }
  if (typeof input?.strictness === "string" && input.strictness.trim()) {
    args.push("--strictness", input.strictness.trim())
  }
  if (Array.isArray(input?.globs)) {
    for (const g of input.globs) {
      if (typeof g === "string" && g.trim()) args.push("--globs", g.trim())
    }
  }
  return args
}

function targetArgs(input: Loose): string[] {
  const paths: string[] = []
  if (Array.isArray(input?.paths)) {
    for (const p of input.paths) {
      if (typeof p === "string" && p.trim()) paths.push(p.trim())
    }
  }
  return ["--", ...(paths.length ? paths : ["."])]
}

async function runSearch(input: Loose, root: string, signal?: AbortSignal): Promise<string> {
  const pattern = (input?.pattern ?? "").trim()
  if (!pattern) return "ast_grep_search: `pattern` is required, e.g. `console.log($$$ARGS)`."

  const bin = findBinary()
  const contextLines = Math.max(0, Math.min(2, Number(input?.context ?? 0) || 0))
  const args = ["run", "-p", pattern, ...optionArgs(input)]
  if (contextLines > 0) args.push("--context", String(contextLines))
  args.push("--json=compact", ...targetArgs(input))

  const result = await runBinary(bin, args, root, 20_000, signal)
  if (result.spawnError) return `ast-grep failed to start: ${result.spawnError}`
  if (result.timedOut) return "ast-grep search timed out after 20s; narrow paths or pattern."
  if (result.outputLimitExceeded) return "ast-grep search exceeded the 2 MiB subprocess output budget and was stopped. Narrow paths/pattern or use smaller batches."
  if (result.code > 1) {
    return `ast-grep exited with code ${result.code}: ${result.stderr.trim() || result.stdout.trim()}`
  }

  let matches: Loose[] = []
  try {
    const parsed = JSON.parse(result.stdout.trim() || "[]")
    if (Array.isArray(parsed)) matches = parsed
  } catch {
    return result.stdout.trim() || "ast-grep returned no parseable output."
  }

  if (!matches.length) {
    const warn = result.stderr.trim() ? `\nWarning: ${result.stderr.trim().slice(0, 500)}` : ""
    return `No matches for \`${pattern}\`.${warn}`
  }

  const limit = Math.max(1, Math.min(50, Number(input?.limit ?? 50) || 50))
  const blocks = matches.slice(0, limit).map((m: any) => {
    const file = m?.file ?? "?"
    const line = Number(m?.range?.start?.line ?? 0) + 1
    const col = Number(m?.range?.start?.column ?? 0) + 1
    const matchedText = String(m?.text ?? "").trim()

    if (contextLines > 0 && typeof m?.lines === "string" && m.lines.trim()) {
      const contextBlock = m.lines
        .split("\n")
        .map((l: string) => `  ${l}`)
        .join("\n")
      return `${file}:${line}:${col} (match: \`${matchedText.slice(0, 100)}\`):\n${contextBlock}`
    }

    const firstLine = (m?.text ?? m?.lines ?? "").split("\n")[0].trim()
    return `${file}:${line}:${col}: ${firstLine.slice(0, 160)}`
  })
  const more = matches.length > limit ? `\n… ${matches.length - limit} more matches; narrow paths or raise limit.` : ""
  const sep = contextLines > 0 ? "\n\n" : "\n"
  return `Found ${matches.length} match(es) for \`${pattern}\`:\n${blocks.join(sep)}${more}`
}

async function runReplace(input: Loose, root: string, signal?: AbortSignal): Promise<string> {
  const pattern = (input?.pattern ?? "").trim()
  if (input?.apply === true && (!Array.isArray(input?.paths) || input.paths.length === 0 || input.paths.some((p: unknown) => typeof p !== "string" || !p.trim()))) {
    return "ast_grep_replace: apply=true requires explicit non-empty file paths. Workspace-wide/default-dot replacement is denied."
  }
  if (!pattern || typeof input?.rewrite !== "string") {
    return "ast_grep_replace: both `pattern` and `rewrite` are required (use `rewrite: \"\"` to delete matched nodes)."
  }
  const rewrite = input.rewrite.trim()

  const bin = findBinary()
  const options = optionArgs(input)
  const targets = targetArgs(input)

  if (input?.apply !== true) {
    const dryArgs = ["run", "-p", pattern, "-r", rewrite, ...options, ...targets]
    const preview = await runBinary(bin, dryArgs, root, 30_000, signal)
    if (preview.spawnError) return `ast-grep failed to start: ${preview.spawnError}`
    if (preview.timedOut) return "ast-grep replace preview timed out after 30s."
    if (preview.outputLimitExceeded) return "ast-grep replace preview exceeded the 2 MiB subprocess output budget. Narrow paths/pattern."
    if (preview.code > 1) {
      return `ast-grep exited with code ${preview.code}: ${preview.stderr.trim() || preview.stdout.trim()}`
    }

    const diff = preview.stdout.trim()
    if (!diff && !preview.stderr.trim()) {
      return `No matches for \`${pattern}\`; nothing to rewrite.`
    }
    return `${diff.slice(0, 32000)}${diff.length > 32000 ? "\n… diff excerpt truncated at 32 KiB." : ""}\n\nDry run: Pass apply=true to write changes to disk.`.trim()
  }

  const applyArgs = ["run", "-p", pattern, "-r", rewrite, ...options, "-U", ...targets]
  const applied = await runBinary(bin, applyArgs, root, 30_000, signal)
  if (applied.spawnError) return `ast-grep failed to start: ${applied.spawnError}`
  if (applied.timedOut) return "ast-grep replace timed out after 30s."
  if (applied.outputLimitExceeded) return "ast-grep replacement output exceeded the 2 MiB subprocess budget. The operation was stopped; inspect the workspace before retrying."
  if (applied.code > 1) {
    return `ast-grep exited with code ${applied.code}: ${applied.stderr.trim() || applied.stdout.trim()}`
  }

  const diff = applied.stdout.trim()
  const msg = applied.stderr.match(/^Applied .*$/m)?.[0] ?? "Applied changes successfully."
  return `${diff.slice(0, 32000)}${diff.length > 32000 ? "\n… diff excerpt truncated at 32 KiB." : ""}\n\n${msg}`.trim()
}

export default Plugin.define({
  id: ID,
  async setup(ctx: any) {
    if (!ctx?.tool?.transform) {
      console.warn("[ast-grep] ctx.tool.transform unavailable; plugin disabled")
      return
    }

    const root: string = ctx?.location?.directory || process.cwd()

    await ctx.tool.transform((editor: any) => {
      // 1. ast_grep_search
      editor.add({
        name: "ast_grep_search",
        description:
          "Syntax-aware search across the project using ast-grep. Finds code matching an AST pattern, " +
          "e.g. `console.log($$$ARGS)` or `$A && $A()`. Read-only search tool.",
        input: {
          type: "object",
          properties: {
            pattern: {
              type: "string",
              description: "AST pattern to find, e.g. `console.log($$$ARGS)` or `$A && $A()`.",
            },
            lang: {
              type: "string",
              description: "Language id; inferred from file extension if omitted.",
            },
            paths: {
              type: "array",
              items: { type: "string" },
              description: "Files or directories to search. Defaults to current workspace.",
            },
            globs: {
              type: "array",
              items: { type: "string" },
              description: "Include/exclude glob patterns, e.g. `**/*.rs` or `!**/target/**`.",
            },
            strictness: {
              type: "string",
              enum: STRICTNESS_VALUES,
              description: "Pattern match strictness (default: smart).",
            },
            context: {
              type: "integer",
              minimum: 0,
              maximum: 2,
              description: "Lines of context around each match (0-2).",
            },
            limit: {
              type: "integer",
              minimum: 1,
              maximum: 50,
              description: "Maximum matches to return (default: 50).",
            },
          },
          required: ["pattern"],
          additionalProperties: false,
        },
        options: { codemode: false, permission: "ast_grep_search" },
        async execute(input: Loose, context: any = {}) {
          context.signal?.throwIfAborted()
          if (ctx.permission) {
            await ctx.permission.assert({
              sessionID: context?.sessionID,
              agent: context?.agent,
              action: "ast_grep_search",
              resources: ["*"],
              save: [],
            })
          }
          const content = await runSearch(input, root, context.signal)
          return { content }
        },
      })

      // 2. ast_grep_replace
      editor.add({
        name: "ast_grep_replace",
        description:
          "Structural multi-file rewrite with ast-grep. Finds code matching a pattern and replaces it " +
          "with a rewrite template, preserving surrounding code formatting. Dry-run by default (diff preview); " +
          "set apply=true to write changes. Write-capable tool.",
        input: {
          type: "object",
          properties: {
            pattern: {
              type: "string",
              description: "AST pattern to find, e.g. `console.log($$$ARGS)`.",
            },
            rewrite: {
              type: "string",
              description: "Replacement template using the same metavariables, e.g. `logger.info($$$ARGS)`.",
            },
            lang: {
              type: "string",
              description: "Language id; inferred from file extension if omitted.",
            },
            paths: {
              type: "array",
              items: { type: "string" },
              description: "Files or directories to rewrite. Defaults to current workspace.",
            },
            globs: {
              type: "array",
              items: { type: "string" },
              description: "Include/exclude glob patterns, e.g. `**/*.rs`.",
            },
            strictness: {
              type: "string",
              enum: STRICTNESS_VALUES,
              description: "Pattern match strictness (default: smart).",
            },
            apply: {
              type: "boolean",
              description: "Write changes to disk (default false for dry-run diff preview).",
            },
          },
          required: ["pattern", "rewrite"],
          additionalProperties: false,
        },
        options: { codemode: false, permission: "ast_grep_replace" },
        async execute(input: Loose, context: any = {}) {
          context.signal?.throwIfAborted()
          if (ctx.permission) {
            await ctx.permission.assert({
              sessionID: context?.sessionID,
              agent: context?.agent,
              action: "ast_grep_replace",
              resources: ["*"],
              save: [],
            })
          }
          const content = await runReplace(input, root, context.signal)
          return { content }
        },
      })
    })

    console.log("[ast-grep] native V2 server plugin ready")
  },
})
