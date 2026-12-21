/**
 * Read-only CLI / JSON operational inspector (Phase 12).
 *
 * Usage: bun scripts/ops-inspect.ts [--root <workspace>]
 */
import { resolve } from "node:path"
import { buildOperationalSnapshot } from "../lib/operational-visibility"

const rootIdx = process.argv.indexOf("--root")
const workspaceRoot =
  rootIdx >= 0 && process.argv[rootIdx + 1]
    ? resolve(process.argv[rootIdx + 1])
    : resolve(new URL("..", import.meta.url).pathname)

const snapshot = await buildOperationalSnapshot(workspaceRoot)
console.log(JSON.stringify(snapshot, null, 2))
