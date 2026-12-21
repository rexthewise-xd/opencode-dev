/**
 * Strict parser for slice authorization frontmatter.
 *
 * Any declared `*_files` list becomes a named resource scope. This keeps
 * the parser extensible when a worktree adds documentation, fixtures,
 * schemas, generated inputs, or another resource category.
 */
export interface SliceAuthorization {
  active: boolean
  sliceId: string
  filesByScope: Record<string, string[]>
  assignedFiles: string[]
  builderFiles: string[]
}

function isFileScopeKey(key: string): boolean {
  return /^[a-z][a-z0-9_-]*_files$/.test(key)
}

function safeRelativePath(value: string): string | null {
  const candidate = value.trim().replace(/\\/g, "/").replace(/^[\"']|[\"']$/g, "")
  if (!candidate || candidate.startsWith("/") || /^[a-zA-Z]:\//.test(candidate)) return null
  const parts = candidate.split("/")
  if (parts.some((part) => !part || part === "." || part === "..")) return null
  if (candidate.includes("*") || candidate.includes("?")) return null
  return parts.join("/")
}

export function parseSliceAuthorization(content: string): SliceAuthorization | null {
  const match = content.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/)
  if (!match) return null

  const scalars = new Map<string, string>()
  const lists = new Map<string, string[]>()
  let currentList: string | null = null

  for (const line of match[1].split(/\r?\n/)) {
    if (!line.trim() || /^\\s*#/.test(line)) continue

    const top = line.match(/^([a-zA-Z_][a-zA-Z0-9_-]*)\s*:\s*(.*?)\s*$/)
    if (top) {
      const key = top[1]
      const value = top[2]
      if (isFileScopeKey(key)) {
        if (lists.has(key) || (value && value !== "[]")) return null
        lists.set(key, [])
        currentList = key
      } else {
        currentList = null
        if (scalars.has(key)) return null
        scalars.set(key, value.replace(/^[\"']|[\"']$/g, ""))
      }
      continue
    }

    const item = line.match(/^\s+-\s+(.+?)\s*$/)
    if (item && currentList) {
      const path = safeRelativePath(item[1])
      if (!path) return null
      lists.get(currentList)!.push(path)
      continue
    }

    return null
  }

  const active = scalars.get("active") === "true" && scalars.get("status") === "active"
  const sliceId = scalars.get("slice_id") ?? ""
  if (!active || !/^slice-[A-Za-z0-9_-]+$/.test(sliceId)) return null

  const filesByScope = Object.fromEntries(
    [...lists.entries()].map(([key, paths]) => [key, [...new Set(paths)]])
  )
  const assignedFiles = filesByScope.assigned_files ?? []
  const builderFiles = [
    ...(filesByScope.builder_files ?? []),
    ...(filesByScope.test_files ?? []),
    ...(filesByScope.scaffolding_files ?? []),
  ]

  return { active: true, sliceId, filesByScope, assignedFiles, builderFiles }
}
