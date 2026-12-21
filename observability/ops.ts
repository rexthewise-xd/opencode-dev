import { chmod, writeFile } from "node:fs/promises"
import { resolve } from "node:path"
import { UsageDatabase } from "./store/database"

function fail(message: string): never {
  console.error(message)
  process.exitCode = 2
  throw new Error(message)
}

function csvCell(value: unknown): string {
  let cell = value === null || value === undefined ? "" : String(value)
  if (/^[=+\-@\t\r]/.test(cell)) cell = `'${cell}`
  return `"${cell.replaceAll('"', '""')}"`
}

async function main(): Promise<void> {
  const [command, ...args] = process.argv.slice(2)
  if (!command || !["check", "backup", "export", "maintain"].includes(command)) {
    fail("usage: bun run observability/ops.ts <check|backup|export|maintain> [arguments]")
  }
  const database = new UsageDatabase(args.at(-1)?.endsWith(".sqlite3") && command !== "backup" ? args.at(-1) : undefined)
  try {
    if (command === "check") {
      const result = { integrity: database.integrityCheck(), foreignKeys: database.foreignKeyCheck(), migrations: database.getMigrationVersions() }
      console.log(JSON.stringify(result))
      if (result.integrity.some((row) => row !== "ok") || result.foreignKeys.length) process.exitCode = 1
      return
    }
    if (command === "backup") {
      const destination = args[0]
      if (!destination) fail("backup requires a new destination path")
      console.log(database.backup(resolve(destination)))
      return
    }
    if (command === "maintain") {
      database.analytics.rebuildDailyAggregates()
      console.log(JSON.stringify(database.maintenance.pruneRawData()))
      return
    }
    const format = args[0]
    const destination = args[1]
    if ((format !== "csv" && format !== "json") || !destination) fail("export requires csv|json and a destination path")
    const rows: Array<Record<string, unknown>> = []
    for (let offset = 0; offset < 50_000; offset += 500) {
      const page = database.analytics.requests({ limit: 500, offset })
      rows.push(...page)
      if (page.length < 500) break
    }
    if (rows.length === 50_000 && database.analytics.requests({ limit: 1, offset: 50_000 }).length) {
      fail("export exceeds 50,000 rows; use a date-filtered dashboard export")
    }
    let contents: string
    if (format === "json") contents = JSON.stringify(rows)
    else {
      const fields = rows.length ? Object.keys(rows[0]!) : ["request_id"]
      contents = [fields.map(csvCell).join(","), ...rows.map((row) => fields.map((field) => csvCell(row[field])).join(","))].join("\r\n")
    }
    await writeFile(resolve(destination), contents, { encoding: "utf8", flag: "wx", mode: 0o600 })
    await chmod(resolve(destination), 0o600)
    console.log(`exported ${rows.length} request metadata records`)
  } finally {
    database.close()
  }
}

if (import.meta.main) await main()
