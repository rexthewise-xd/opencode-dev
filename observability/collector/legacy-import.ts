import { createReadStream } from "node:fs"
import { access, readdir } from "node:fs/promises"
import { homedir } from "node:os"
import { basename, join, resolve } from "node:path"
import type { UsageDatabase } from "../store/database"

const MAX_LINE_BYTES = 64 * 1024

export interface LegacyImportResult {
  files: number
  accepted: number
  ignored: number
  rejected: number
}

export function legacyTelemetryDirectory(): string {
  const override = process.env.OPENCODE_TELEMETRY_DIR
  if (override) return resolve(override)
  const configured = process.env.XDG_STATE_HOME
  const stateRoot = configured ? resolve(configured) : join(homedir(), ".local", "state", "opencode-dev")
  return join(stateRoot, "telemetry")
}

async function exists(path: string): Promise<boolean> {
  try { await access(path); return true } catch { return false }
}

async function importFile(database: UsageDatabase, path: string, result: LegacyImportResult): Promise<void> {
  let carry = ""
  let oversized = false
  const ingestLine = (line: string) => {
    if (!line.trim()) return
    if (oversized || Buffer.byteLength(line, "utf8") > MAX_LINE_BYTES) {
      result.rejected += 1
      return
    }
    let value: unknown
    try { value = JSON.parse(line) } catch {
      result.rejected += 1
      return
    }
    try {
      if (database.ingestEvent(value)) result.accepted += 1
      else result.ignored += 1
    } catch {
      // Malformed recognized records are counted but never copied into the database.
      result.rejected += 1
    }
  }

  for await (const chunk of createReadStream(path, { encoding: "utf8" })) {
    let remaining = carry + chunk
    let newline = remaining.indexOf("\n")
    while (newline >= 0) {
      ingestLine(remaining.slice(0, newline).replace(/\r$/, ""))
      remaining = remaining.slice(newline + 1)
      carry = ""
      oversized = false
      newline = remaining.indexOf("\n")
    }
    if (Buffer.byteLength(remaining, "utf8") > MAX_LINE_BYTES) {
      oversized = true
      carry = ""
    } else {
      carry = remaining
    }
  }
  if (carry || oversized) ingestLine(carry)
  result.files += 1
}

/** Imports only allowlisted legacy metadata records; raw JSONL lines are never copied into SQLite. */
export async function importLegacyTelemetry(
  database: UsageDatabase,
  directory = legacyTelemetryDirectory(),
): Promise<LegacyImportResult> {
  const result: LegacyImportResult = { files: 0, accepted: 0, ignored: 0, rejected: 0 }
  if (!await exists(directory)) return result
  const names = new Set(await readdir(directory))
  const base = "tool-calls.jsonl"
  for (const name of [base, ...[1, 2, 3].map((index) => `${base}.${index}`)]) {
    if (!names.has(name)) continue
    await importFile(database, join(directory, name), result)
  }
  return result
}

if (import.meta.main) {
  const { UsageDatabase } = await import("../store/database")
  const directory = legacyTelemetryDirectory()
  const database = new UsageDatabase()
  try {
    const result = await importLegacyTelemetry(database, directory)
    console.info("[opencode-dev-observability] legacy telemetry import", {
      files: result.files,
      accepted: result.accepted,
      ignored: result.ignored,
      rejected: result.rejected,
      source: basename(directory),
    })
  } finally {
    database.close()
  }
}
