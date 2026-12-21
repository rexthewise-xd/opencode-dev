import { homedir } from "node:os"
import { basename, join, resolve } from "node:path"
import { UsageDatabase } from "../store/database"
import { importLegacyTelemetry } from "./legacy-import"
import { ensureSpoolDirectory, ingestSpoolOnce } from "./spool-ingester"
import { acquireCollectorLock } from "./collector-lock"

const DEFAULT_POLL_MS = 2_000

function observabilityDirectory(): string {
  const override = process.env.OPENCODE_OBSERVABILITY_DIR
  if (override) return resolve(override)
  const configuredState = process.env.XDG_STATE_HOME
  const stateRoot = configuredState
    ? basename(resolve(configuredState)) === "opencode-dev"
      ? resolve(configuredState)
      : join(resolve(configuredState), "opencode-dev")
    : join(homedir(), ".local", "state", "opencode-dev")
  return join(stateRoot, "observability")
}

function pollDelay(): number {
  const requested = Number(process.env.OPENCODE_OBSERVABILITY_POLL_MS)
  if (!Number.isSafeInteger(requested)) return DEFAULT_POLL_MS
  return Math.max(250, Math.min(requested, 60_000))
}

function retentionDays(variable: string, fallback: number): number {
  const value = Number(process.env[variable])
  return Number.isSafeInteger(value) && value >= 1 && value <= 36_500 ? value : fallback
}

function wait(milliseconds: number): Promise<void> {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, milliseconds))
}

export async function runCollector(options: { once?: boolean } = {}): Promise<void> {
  const root = observabilityDirectory()
  const spoolDirectory = join(root, "spool")
  const databasePath = join(root, "usage.sqlite3")
  await ensureSpoolDirectory(spoolDirectory)
  const releaseLock = await acquireCollectorLock(root)
  let database: UsageDatabase | undefined
  let stopping = false
  let lastAggregatedAt = 0
  const stop = () => { stopping = true }
  process.on("SIGINT", stop)
  process.on("SIGTERM", stop)

  try {
    database = new UsageDatabase(databasePath)
    const activeDatabase = database
    const integrity = database.integrityCheck()
    const foreignKeys = database.foreignKeyCheck()
    if (integrity === false || (Array.isArray(integrity) && integrity.some((value) => value !== "ok"))) {
      throw new Error("SQLite integrity check failed")
    }
    if (Array.isArray(foreignKeys) && foreignKeys.length > 0) {
      throw new Error("SQLite foreign-key check failed")
    }
    try {
      const imported = await importLegacyTelemetry(activeDatabase)
      if (imported.files || imported.rejected) {
        console.info("[opencode-dev-observability] legacy telemetry import", {
          files: imported.files,
          accepted: imported.accepted,
          ignored: imported.ignored,
          rejected: imported.rejected,
        })
      }
    } catch (error) {
      console.error("[opencode-dev-observability] legacy import failed", error instanceof Error ? error.name : "unknown")
    }
    try {
      activeDatabase.analytics.rebuildDailyAggregates()
      const pruned = activeDatabase.maintenance.pruneRawData({
        inferenceDays: retentionDays("OPENCODE_OBSERVABILITY_INFERENCE_RETENTION_DAYS", 395),
        toolEventDays: retentionDays("OPENCODE_OBSERVABILITY_TOOL_RETENTION_DAYS", 90),
        systemEventDays: retentionDays("OPENCODE_OBSERVABILITY_SYSTEM_EVENT_RETENTION_DAYS", 395),
      })
      if (Object.values(pruned).some((count) => count > 0)) console.info("[opencode-dev-observability] retention maintenance", pruned)
      lastAggregatedAt = Date.now()
    } catch (error) {
      console.error("[opencode-dev-observability] aggregate rebuild failed", error instanceof Error ? error.name : "unknown")
    }
    do {
      try {
        const result = await ingestSpoolOnce(activeDatabase, spoolDirectory)
        if (result.files || result.rejected || result.ignored) {
          console.info("[opencode-dev-observability] spool pass", {
            files: result.files,
            accepted: result.accepted,
            ignored: result.ignored,
            rejected: result.rejected,
          })
        }
        if (result.accepted > 0 && Date.now() - lastAggregatedAt >= 30_000) {
          const since = new Date(Date.now() - 2 * 86_400_000).toISOString().slice(0, 10)
          activeDatabase.analytics.rebuildDailyAggregates({ from: since })
          lastAggregatedAt = Date.now()
        }
      } catch (error) {
        // Preserve the claimed batch for a later idempotent retry.
        console.error("[opencode-dev-observability] spool ingestion failed", error instanceof Error ? error.name : "unknown")
      }
      if (options.once || stopping) break
      await wait(pollDelay())
    } while (!stopping)
  } finally {
    process.off("SIGINT", stop)
    process.off("SIGTERM", stop)
    database?.close()
    await releaseLock()
  }
}

if (import.meta.main) {
  const once = process.argv.includes("--once")
  await runCollector({ once })
}
