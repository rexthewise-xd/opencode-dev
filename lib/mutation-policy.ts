/**
 * Centralized mutation capability policy for OpenCode tool hooks.
 *
 * Tool names are not a security boundary by themselves: unknown tools are
 * classified from explicit mutation-shaped names and argument structures.
 * Anything classified as a mutation must provide explicit file targets.
 */
export type ToolInput = Record<string, any>
export type MutationKind = "mutation" | "non-mutation"

const MUTATING_TOOLS = new Set([
  "edit",
  "write",
  "patch",
  "apply_patch",
  "ast_grep_replace",
  "write_file",
  "file_write",
  "edit_file",
  "patch_file",
  "apply_diff",
  "multi_edit",
  "str_replace_editor",
  "replace_in_file",
  "create_file",
  "delete_file",
  "remove_file",
  "move_file",
  "rename_file",
  "mkdir",
  "touch",
  "save_file",
  "notebook_edit",
])

const NON_MUTATING_TOOLS = new Set([
  "read",
  "read_file",
  "file_read",
  "list",
  "ls",
  "glob",
  "grep",
  "search",
  "find",
  "websearch",
  "webfetch",
  "ast_grep_search",
  "lsp",
  "diagnostics",
  "question",
  "task",
  "skill",
  "todo_read",
  // This reserves workspace paths in the harness registry; it does not write those files.
  // Keep it out of the mutation hook to avoid requiring an existing claim to create a claim.
  "harness_claim",
])

const WRITE_NAME = /(?:^|[_:.-])(write|edit|patch|replace|apply|str_replace)(?:$|[_:.-])/i
const FILE_OPERATION_NAME = /(?:^|[_:.-])(delete|remove|move|rename|create|mkdir|touch|save|insert|update|truncate|append)(?:$|[_:.-])/i
const READ_ONLY_NAME = /(?:^|[_:.-])(read|list|ls|glob|grep|search|find|fetch|stat|inspect|lookup|query|describe)(?:$|[_:.-])/i
const TARGET_KEYS = ["path", "filePath", "file_path", "target", "file", "filename", "source", "from", "oldPath", "sourcePath", "source_path", "destination", "to"]
const CONTENT_KEYS = ["content", "contents", "text", "newText", "new_text", "replacement", "new_content", "patch", "patchText", "diff", "body", "data"]

export function classifyToolMutation(toolName: string, input: ToolInput = {}): MutationKind {
  const tool = String(toolName ?? "").toLowerCase()
  if (tool === "ast_grep_replace") return input?.apply === true ? "mutation" : "non-mutation"
  if (MUTATING_TOOLS.has(tool)) return "mutation"
  if (NON_MUTATING_TOOLS.has(tool) || tool === "shell" || tool === "bash") return "non-mutation"

  const hasTarget = TARGET_KEYS.some((key) => typeof input?.[key] === "string" && input[key].trim().length > 0)
    || ["paths", "files", "edits", "operations", "changes"].some((key) => Array.isArray(input?.[key]) && input[key].length > 0)

  if (WRITE_NAME.test(tool)) return "mutation"
  if (FILE_OPERATION_NAME.test(tool) && hasTarget) return "mutation"
  if (READ_ONLY_NAME.test(tool)) return "non-mutation"

  // Unknown tools with file-like targets are conservatively treated as mutations.
  // Add a tool to the read-only allowlist only after reviewing its actual behavior.
  if (hasTarget) return "mutation"

  if (Array.isArray(input?.operations) && input.operations.some((op: any) =>
    op && typeof op === "object" && /^(write|edit|patch|replace|delete|remove|move|rename|create|insert|update)$/i.test(String(op.type ?? op.action ?? "")),
  )) return "mutation"

  if (["files", "edits", "operations", "changes"].some((key) =>
    Array.isArray(input?.[key]) && input[key].some((item: any) =>
      item && typeof item === "object" && TARGET_KEYS.some((targetKey) => typeof item[targetKey] === "string")
        && CONTENT_KEYS.some((contentKey) => typeof item[contentKey] === "string"),
    ),
  )) return "mutation"

  return "non-mutation"
}

export function mutationTargets(toolName: string, input: ToolInput = {}): string[] {
  const out: string[] = []
  for (const key of TARGET_KEYS) {
    if (typeof input?.[key] === "string" && input[key].trim()) out.push(input[key].trim())
  }
  for (const key of ["paths", "files"]) {
    if (Array.isArray(input?.[key])) {
      for (const value of input[key]) {
        if (typeof value === "string" && value.trim()) out.push(value.trim())
        else if (value && typeof value === "object") {
          for (const key of TARGET_KEYS) if (typeof value[key] === "string" && value[key].trim()) out.push(value[key].trim())
        }
      }
    }
  }
  for (const key of ["edits", "operations", "changes"]) {
    if (Array.isArray(input?.[key])) {
      for (const value of input[key]) {
        if (value && typeof value === "object") {
          for (const targetKey of TARGET_KEYS) {
            if (typeof value[targetKey] === "string" && value[targetKey].trim()) out.push(value[targetKey].trim())
          }
        }
      }
    }
  }

  const patch = typeof input?.patchText === "string" ? input.patchText
    : typeof input?.patch === "string" ? input.patch
    : typeof input?.diff === "string" ? input.diff
    : ""
  if (patch) {
    const patterns = [
      /^\*\*\* (?:Update|Add|Delete) File: (.+)$/gm,
      /^---\s+(?:a\/)?(.+)$/gm,
      /^\+\+\+\s+(?:b\/)?(.+)$/gm,
    ]
    for (const pattern of patterns) {
      for (const match of patch.matchAll(pattern)) {
        const target = match[1]?.trim()
        if (target && target !== "/dev/null") out.push(target)
      }
    }
  }
  if (toolName === "apply_patch" && typeof input?.input === "string") {
    const pattern = /^\*\*\* (?:Update|Add|Delete) File: (.+)$/gm
    for (const match of input.input.matchAll(pattern)) if (match[1]) out.push(match[1].trim())
  }
  return [...new Set(out.filter(Boolean))]
}
