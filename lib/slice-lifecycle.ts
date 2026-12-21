export type SliceLifecycleStatus = "active" | "paused" | "blocked" | "completed" | "abandoned"

export interface SliceLifecycleState {
  sliceId: string
  active: boolean
  status: SliceLifecycleStatus
}

const ALLOWED = new Set<SliceLifecycleStatus>(["active", "paused", "blocked", "completed", "abandoned"])

export function parseSliceLifecycle(content: string): SliceLifecycleState {
  const match = content.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/)
  if (!match) throw new Error("slice state is missing YAML frontmatter")
  const values = new Map<string, string>()
  for (const line of match[1].split(/\r?\n/)) {
    const scalar = line.match(/^([a-zA-Z_][a-zA-Z0-9_-]*)\s*:\s*(.*?)\s*$/)
    if (!scalar) continue
    if (["active", "status", "slice_id"].includes(scalar[1])) {
      if (values.has(scalar[1])) throw new Error("slice state contains duplicate " + scalar[1] + " field")
      values.set(scalar[1], scalar[2].replace(/^[\"']|[\"']$/g, ""))
    }
  }
  const sliceId = values.get("slice_id") ?? ""
  const status = values.get("status") as SliceLifecycleStatus | undefined
  const activeValue = values.get("active")
  if (!/^slice-[A-Za-z0-9_-]+$/.test(sliceId)) throw new Error("slice state has an invalid slice_id")
  if (!status || !ALLOWED.has(status)) throw new Error("slice state has an unsupported status")
  if (activeValue !== "true" && activeValue !== "false") throw new Error("slice state active must be true or false")
  if ((status === "active") !== (activeValue === "true")) throw new Error("slice state active flag and status disagree")
  return { sliceId, active: activeValue === "true", status }
}

export function transitionSliceLifecycle(content: string, target: SliceLifecycleStatus, reason: string, now = new Date().toISOString()): string {
  const current = parseSliceLifecycle(content)
  const note = String(reason ?? "").trim()
  if (!note || note.length > 1_000) throw new Error("slice transition reason is required and must be <=1000 characters")
  if (!ALLOWED.has(target)) throw new Error("unsupported slice lifecycle target")
  if (current.status === target) throw new Error("slice is already in status " + target)
  const allowed = current.status === "active"
    ? ["paused", "blocked", "completed", "abandoned"]
    : current.status === "paused" || current.status === "blocked"
      ? ["active", "abandoned"]
      : []
  if (!allowed.includes(target)) throw new Error("invalid slice lifecycle transition: " + current.status + " -> " + target)
  const active = target === "active"
  const match = content.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/)
  if (!match) throw new Error("slice state is missing YAML frontmatter")
  const newline = content.includes("\r\n") ? "\r\n" : "\n"
  const updatedFrontmatter = match[1].split(/\r?\n/).map((line) => {
    if (/^active\s*:/.test(line)) return "active: " + String(active)
    if (/^status\s*:/.test(line)) return "status: " + target
    return line
  }).join(newline)
  const trailingNewline = match[0].endsWith(newline) ? newline : ""
  const replacement = "---" + newline + updatedFrontmatter + newline + "---" + trailingNewline
  const updated = content.replace(match[0], replacement)
  const entry = "- " + now + ": " + current.status + " -> " + target + ". " + note
  if (updated.includes("## Lifecycle History")) return updated.replace(/\s*$/, "") + newline + entry + newline
  return updated.replace(/\s*$/, "") + newline + newline + "## Lifecycle History" + newline + entry + newline
}