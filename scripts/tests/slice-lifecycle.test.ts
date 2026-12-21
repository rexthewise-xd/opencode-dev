import { expect, test } from "bun:test"
import { parseSliceLifecycle, transitionSliceLifecycle } from "../../lib/slice-lifecycle"

const activeSlice = [
  "---",
  "active: true",
  "status: active",
  "slice_id: slice-17",
  "assigned_files:",
  "  - src/lib.rs",
  "builder_files:",
  "  - tests/lib.rs",
  "---",
  "# Slice 17",
  "",
  "Existing progress notes stay intact.",
].join("\n")

test("slice lifecycle transition preserves scope frontmatter and records history", () => {
  const paused = transitionSliceLifecycle(activeSlice, "paused", "User requested a pause.", "2026-12-15T12:00:00.000Z")
  expect(parseSliceLifecycle(paused)).toEqual({ sliceId: "slice-17", active: false, status: "paused" })
  expect(paused).toContain("  - src/lib.rs")
  expect(paused).toContain("Existing progress notes stay intact.")
  expect(paused).toContain("active: false")
  expect(paused).toContain("status: paused")
  expect(paused).toContain("2026-12-15T12:00:00.000Z: active -> paused. User requested a pause.")
})

test("only paused or blocked slices may resume; terminal states cannot reopen", () => {
  const paused = transitionSliceLifecycle(activeSlice, "paused", "pause", "2026-12-15T12:00:00.000Z")
  const resumed = transitionSliceLifecycle(paused, "active", "resume", "2026-12-15T13:00:00.000Z")
  expect(parseSliceLifecycle(resumed).active).toBe(true)
  const completed = transitionSliceLifecycle(paused, "abandoned", "cancelled", "2026-12-15T13:00:00.000Z")
  expect(() => transitionSliceLifecycle(completed, "active", "reopen")).toThrow("invalid slice lifecycle transition")
  expect(() => transitionSliceLifecycle(activeSlice, "active", "again")).toThrow("already in status")
})

test("slice lifecycle parser rejects duplicate or inconsistent authorization fields", () => {
  expect(() => parseSliceLifecycle(activeSlice.replace("active: true", "active: true\nactive: false")))
    .toThrow("duplicate active")
  expect(() => parseSliceLifecycle(activeSlice.replace("status: active", "status: paused")))
    .toThrow("active flag and status disagree")
  expect(() => transitionSliceLifecycle(activeSlice, "paused", " "))
    .toThrow("reason is required")
})
