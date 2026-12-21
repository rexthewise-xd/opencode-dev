import { open, readFile, stat, unlink } from "node:fs/promises"
import { join } from "node:path"

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM"
  }
}

export async function acquireCollectorLock(directory: string): Promise<() => Promise<void>> {
  const lockPath = join(directory, ".collector.lock")
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const handle = await open(lockPath, "wx", 0o600)
      try {
        await handle.writeFile(`${process.pid}\n${Date.now()}\n`, "utf8")
        await handle.sync()
        await handle.close()
      } catch (error) {
        await handle.close().catch(() => {})
        await unlink(lockPath).catch(() => {})
        throw error
      }
      return async () => {
        const owner = await readFile(lockPath, "utf8").catch(() => "")
        if (Number(owner.split("\n")[0]) === process.pid) await unlink(lockPath).catch(() => {})
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error
      const owner = await readFile(lockPath, "utf8").catch(() => "")
      const pid = Number(owner.split("\n")[0])
      if (Number.isSafeInteger(pid) && pid > 0 && isProcessAlive(pid)) {
        throw new Error("another opencode-dev observability collector is already running")
      }
      const info = await stat(lockPath).catch(() => null)
      if ((!Number.isSafeInteger(pid) || pid <= 0) && info && Date.now() - info.mtimeMs < 30_000) {
        throw new Error("another opencode-dev observability collector is starting")
      }
      await unlink(lockPath).catch(() => {})
    }
  }
  throw new Error("unable to acquire observability collector lock")
}
