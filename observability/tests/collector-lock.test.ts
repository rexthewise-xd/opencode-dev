import { expect, test } from "bun:test"
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { acquireCollectorLock } from "../collector/collector-lock"

function temporaryDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), "collector-lock-test-"))
  chmodSync(directory, 0o700)
  return directory
}

test("collector lock prevents a second live collector and releases cleanly", async () => {
  const directory = temporaryDirectory()
  try {
    const release = await acquireCollectorLock(directory)
    await expect(acquireCollectorLock(directory)).rejects.toThrow("already running")
    await release()
    const releaseAgain = await acquireCollectorLock(directory)
    await releaseAgain()
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test("collector lock recovers an abandoned owner PID", async () => {
  const directory = temporaryDirectory()
  const lockPath = join(directory, ".collector.lock")
  try {
    writeFileSync(lockPath, `${Number.MAX_SAFE_INTEGER}\n0\n`, { mode: 0o600 })
    const release = await acquireCollectorLock(directory)
    expect(await Bun.file(lockPath).text()).toStartWith(`${process.pid}\n`)
    await release()
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})
