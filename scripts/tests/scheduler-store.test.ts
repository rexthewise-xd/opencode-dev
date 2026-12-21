import { expect, test } from "bun:test"
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { readScheduler, updateScheduler, writeScheduler } from "../../lib/scheduler-store"
import { addTasks, emptyScheduler } from "../../lib/scheduler-core"

const now = "2026-12-18T00:00:00.000Z"

test("scheduler store round-trips and writes private, durable state", async () => {
  const root = await mkdtemp(join(tmpdir(), "scheduler-store-"))
  try {
    const file = join(root, ".opencode", "state", "scheduler.json")
    let state = emptyScheduler({ total_slots: 4, reserved: { coordinator: 0, verifier: 1, recovery: 0 } }, now)
    state = addTasks(state, [{ task_id: "task-a", depends_on: [], role: "worker", slots: 1, priority: 0 }], now)
    await writeScheduler(file, state)
    expect((await stat(file)).mode & 0o777).toBe(0o600)
    const restored = await readScheduler(file)
    expect(restored.tasks.map((task) => task.task_id)).toEqual(["task-a"])
    const text = await readFile(file, "utf8")
    expect(text.trimEnd().endsWith("}")).toBe(true)
    expect(JSON.parse(text).tasks[0].status).toBe("ready")
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("scheduler updates are serialized and see each other's writes", async () => {
  const root = await mkdtemp(join(tmpdir(), "scheduler-store-"))
  try {
    const file = join(root, ".opencode", "state", "scheduler.json")
    await writeScheduler(file, emptyScheduler({ total_slots: 8, reserved: { coordinator: 0, verifier: 1, recovery: 0 } }, now))
    // Ten concurrent updaters append distinct tasks; the lock must not lose any.
    await Promise.all(Array.from({ length: 10 }, (_, index) => updateScheduler(file, (state) => {
      addTasks(state, [{ task_id: "task-" + index, depends_on: [], role: "worker", slots: 1, priority: 0 }], now)
      return state
    })))
    const final = await readScheduler(file)
    expect(new Set(final.tasks.map((task) => task.task_id)).size).toBe(10)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("malformed scheduler state fails closed instead of being replaced", async () => {
  const root = await mkdtemp(join(tmpdir(), "scheduler-store-"))
  try {
    const file = join(root, "scheduler.json")
    await writeFile(file, "{ not json")
    await expect(readScheduler(file, true)).rejects.toThrow("malformed JSON")
    await writeFile(file, JSON.stringify({ version: 99 }))
    await expect(readScheduler(file, true)).rejects.toThrow("unsupported scheduler state version")
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
