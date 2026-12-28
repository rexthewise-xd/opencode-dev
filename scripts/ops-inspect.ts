/**
 * Read-only CLI / JSON operational inspector & guarded control CLI (Phase 12).
 *
 * Usage:
 *   bun scripts/ops-inspect.ts [--root <workspace>]
 *   bun scripts/ops-inspect.ts --control <action> [--assignment <id>] [--target-agent <agent>] [--actor <actor>] [--reason <text>] [--root <workspace>]
 */
import { resolve } from "node:path"
import {
  buildOperationalSnapshot,
  executeGuardedControl,
  type GuardedControlAction,
} from "../lib/operational-visibility"

function arg(flag: string): string | undefined {
  const idx = process.argv.indexOf(flag)
  return idx >= 0 ? process.argv[idx + 1] : undefined
}

const workspaceRoot = arg("--root")
  ? resolve(arg("--root")!)
  : resolve(new URL("..", import.meta.url).pathname)

const control = arg("--control") as GuardedControlAction | undefined
if (control) {
  const receipt = await executeGuardedControl({
    workspaceRoot,
    action: control,
    assignmentId: arg("--assignment") ?? "",
    actor: arg("--actor") ?? "orchestrator",
    reason: arg("--reason") ?? "operator guarded control",
    targetAgent: arg("--target-agent"),
    verificationAgent: arg("--verification-agent"),
  })
  console.log(JSON.stringify(receipt, null, 2))
} else {
  const snapshot = await buildOperationalSnapshot(workspaceRoot)
  console.log(JSON.stringify(snapshot, null, 2))
}
