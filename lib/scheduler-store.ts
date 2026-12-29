/**
 * Durable scheduler state store (Gate 2 / Phase 3).
 *
 * The scheduler is persisted next to the worker registry and every mutation is
 * serialized through the same cross-process lock, so a scheduler update can
 * never interleave with a registry update from another process or plugin.
 */
import { randomUUID } from "node:crypto"
import { mkdir, open, readFile, rename, stat, unlink } from "node:fs/promises"
import { dirname } from "node:path"
import { emptyScheduler, normalizeScheduler, type SchedulerState } from "./scheduler-core"
import { withWorkerRegistryLock } from "./worker-registry-store"

const MAX_BYTES = 2 * 1024 * 1024

export function emptySchedulerFile(): SchedulerState {
  return emptyScheduler()
}

export async function readScheduler(file: string, initialize = false): Promise<SchedulerState> {
  try {
    const info = await stat(file)
    if (info.size > MAX_BYTES) throw new Error("scheduler state exceeds " + MAX_BYTES + " bytes")
    return normalizeScheduler(JSON.parse(await readFile(file, "utf8")))
  } catch (error: any) {
    if (error?.code === "ENOENT" && initialize) return emptySchedulerFile()
    if (error?.code === "ENOENT") throw new Error("scheduler state does not exist: " + file)
    if (error instanceof SyntaxError) throw new Error("scheduler state is malformed JSON: " + file)
    throw error
  }
}

export async function writeScheduler(file: string, state: SchedulerState): Promise<void> {
  await mkdir(dirname(file), { recursive: true })
  const temporary = file + "." + process.pid + "." + randomUUID() + ".tmp"
  const handle = await open(temporary, "w", 0o600)
  try {
    await handle.writeFile(JSON.stringify(normalizeScheduler(state), null, 2) + "\n", "utf8")
    await handle.sync()
  } finally {
    await handle.close()
  }
  await rename(temporary, file).catch(async (error) => {
    await unlink(temporary).catch(() => {})
    throw error
  })
  const dirHandle = await open(dirname(file), "r")
  try {
    await dirHandle.sync()
  } finally {
    await dirHandle.close().catch(() => {})
  }
}

/** Locked read-modify-write. The action must be synchronous and side-effect free. */
export async function updateScheduler(
  file: string,
  action: (current: SchedulerState) => SchedulerState,
  initialize = true,
): Promise<SchedulerState> {
  return withWorkerRegistryLock(file + ".lock", async () => {
    const current = await readScheduler(file, initialize)
    const next = action(current)
    await writeScheduler(file, next)
    return next
  })
}
