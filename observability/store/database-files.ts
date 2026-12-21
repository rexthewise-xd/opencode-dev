import { chmodSync, existsSync } from "node:fs"
import { homedir } from "node:os"
import { basename, join } from "node:path"
import { Database } from "bun:sqlite"

export function defaultDatabasePath(): string {
  const configured = process.env.XDG_STATE_HOME
  const stateRoot = configured || join(homedir(), ".local", "state")
  const opencodeState = basename(stateRoot) === "opencode-dev" ? stateRoot : join(stateRoot, "opencode-dev")
  return join(opencodeState, "observability", "usage.sqlite3")
}

export function openPrivateDatabase(path: string): Database {
  if (path === ":memory:") return new Database(path)
  const previousUmask = process.umask(0o077)
  try { return new Database(path) } finally { process.umask(previousUmask) }
}

export function secureDatabaseFiles(path: string): void {
  if (path === ":memory:") return
  for (const file of [path, `${path}-wal`, `${path}-shm`]) {
    if (existsSync(file)) chmodSync(file, 0o600)
  }
}
