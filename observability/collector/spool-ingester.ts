import { randomUUID, createHash } from "node:crypto"
import { createReadStream } from "node:fs"
import { appendFile, chmod, mkdir, readdir, rename, stat, unlink, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { UsageDatabase } from "../store/database"

const ACTIVE_SPOOL = "inference-events.jsonl"
const PENDING_SUFFIX = ".pending.jsonl"
const PROCESSING_MARKER = ".processing-"
// One metadata-only full provider/model discovery snapshot can contain several
// hundred model descriptors. Keep ingestion bounded while allowing that real
// catalogue to be persisted as a single atomic snapshot.
const MAX_EVENT_BYTES = 1024 * 1024

export interface IngestResult {
  files: number
  accepted: number
  ignored: number
  rejected: number
}

function rejectionRecord(file: string, lineNumber: number, line: string, reason: string) {
  return {
    type: "spool_rejection",
    at: new Date().toISOString(),
    file,
    line: lineNumber,
    digest: createHash("sha256").update(line).digest("hex"),
    reason,
  }
}

async function restrictPath(path: string): Promise<void> {
  await chmod(path, 0o600).catch(() => {})
}

async function sealActiveSpool(spoolDirectory: string): Promise<void> {
  const active = join(spoolDirectory, ACTIVE_SPOOL)
  let size = 0
  try { size = (await stat(active)).size } catch { return }
  if (size === 0) return
  const pending = join(spoolDirectory, `inference-events.${Date.now()}.${randomUUID()}${PENDING_SUFFIX}`)
  try {
    await rename(active, pending)
    await restrictPath(pending)
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") throw error
  }
}

async function claimFile(spoolDirectory: string, filename: string): Promise<string | null> {
  const source = join(spoolDirectory, filename)
  const processing = join(spoolDirectory, `${filename.replace(/\.pending\.jsonl$/, "")}${PROCESSING_MARKER}${process.pid}-${randomUUID()}.jsonl`)
  try {
    await rename(source, processing)
    await restrictPath(processing)
    return processing
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return null
    throw error
  }
}

async function claimAbandonedProcessing(spoolDirectory: string, filename: string): Promise<string | null> {
  const source = join(spoolDirectory, filename)
  const processing = join(spoolDirectory, `inference-events${PROCESSING_MARKER}${process.pid}-${randomUUID()}.jsonl`)
  try {
    await rename(source, processing)
    await restrictPath(processing)
    return processing
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return null
    throw error
  }
}

async function ingestClaimedFile(
  database: UsageDatabase,
  spoolDirectory: string,
  processingPath: string,
  result: IngestResult,
): Promise<void> {
  const filename = processingPath.split("/").at(-1) ?? "unknown.jsonl"
  const rejectionPath = join(spoolDirectory, "rejected-events.jsonl")
  let lineNumber = 0
  let carry = ""
  let oversized = false

  const reject = async (line: string, reason: string) => {
    const record = JSON.stringify(rejectionRecord(filename, lineNumber, line, reason)) + "\n"
    await appendFile(rejectionPath, record, { encoding: "utf8", mode: 0o600 })
    await restrictPath(rejectionPath)
    result.rejected += 1
  }

  const ingestLine = async (line: string) => {
    lineNumber += 1
    if (!line) return
    if (oversized || Buffer.byteLength(line, "utf8") > MAX_EVENT_BYTES) {
      await reject(line, "line_too_large")
      return
    }
    let event: unknown
    try {
      event = JSON.parse(line)
    } catch {
      await reject(line, "invalid_json")
      return
    }
    try {
      if (database.ingestEvent(event)) result.accepted += 1
      else result.ignored += 1
    } catch {
      // Keep the claimed file for replay when persistence fails.
      throw new Error("SQLite rejected an event batch")
    }
  }

  for await (const chunk of createReadStream(processingPath, { encoding: "utf8" })) {
    let remaining = carry + chunk
    let newline = remaining.indexOf("\n")
    while (newline >= 0) {
      await ingestLine(remaining.slice(0, newline).replace(/\r$/, ""))
      remaining = remaining.slice(newline + 1)
      carry = ""
      oversized = false
      newline = remaining.indexOf("\n")
    }
    if (Buffer.byteLength(remaining, "utf8") > MAX_EVENT_BYTES) {
      oversized = true
      carry = ""
    } else {
      carry = remaining
    }
  }
  if (carry || oversized) await ingestLine(carry)
  await unlink(processingPath)
  result.files += 1
}

export async function ingestSpoolOnce(
  database: UsageDatabase,
  spoolDirectory: string,
): Promise<IngestResult> {
  await mkdir(spoolDirectory, { recursive: true, mode: 0o700 })
  await chmod(spoolDirectory, 0o700).catch(() => {})
  await sealActiveSpool(spoolDirectory)

  const result: IngestResult = { files: 0, accepted: 0, ignored: 0, rejected: 0 }
  const names = (await readdir(spoolDirectory)).sort()
  for (const filename of names) {
    if (!filename.endsWith(PENDING_SUFFIX)) continue
    const processing = await claimFile(spoolDirectory, filename)
    if (!processing) continue
    try {
      await ingestClaimedFile(database, spoolDirectory, processing, result)
    } catch (error) {
      const retryName = processing.replace(/\.processing-\d+-[^/]+\.jsonl$/, PENDING_SUFFIX)
      await rename(processing, retryName).catch(() => {})
      throw error
    }
  }

  // A prior process may have exited after claiming a batch but before committing it.
  const afterPending = (await readdir(spoolDirectory)).sort()
  for (const filename of afterPending) {
    if (!filename.includes(`${PROCESSING_MARKER}`) || !filename.endsWith(".jsonl")) continue
    const processing = await claimAbandonedProcessing(spoolDirectory, filename)
    if (!processing) continue
    try {
      await ingestClaimedFile(database, spoolDirectory, processing, result)
    } catch (error) {
      // Retain the file as a pending batch so the next pass can replay it.
      const retryName = join(spoolDirectory, `inference-events.${Date.now()}.${randomUUID()}${PENDING_SUFFIX}`)
      await rename(processing, retryName).catch(() => {})
      throw error
    }
  }
  return result
}

export function activeSpoolPath(spoolDirectory: string): string {
  return join(spoolDirectory, ACTIVE_SPOOL)
}

export async function ensureSpoolDirectory(spoolDirectory: string): Promise<void> {
  await mkdir(spoolDirectory, { recursive: true, mode: 0o700 })
  await chmod(spoolDirectory, 0o700).catch(() => {})
  const probe = join(spoolDirectory, `.write-check-${process.pid}-${randomUUID()}`)
  await writeFile(probe, "", { encoding: "utf8", mode: 0o600 })
  await unlink(probe)
}
