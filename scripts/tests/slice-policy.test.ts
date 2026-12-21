import { describe, expect, test } from "bun:test"
import { parseSliceAuthorization } from "../../lib/slice-policy"

describe("slice authorization", () => {
  test("accepts declared resource scopes and preserves built-in role aliases", () => {
    const state = parseSliceAuthorization(`---
active: true
status: active
slice_id: slice-17
assigned_files:
  - crates/core/src/lib.rs
builder_files:
  - crates/core/tests/lib_test.rs
scaffolding_files:
  - crates/core/src/new_module.rs
docs_files:
  - docs/architecture.md
fixture_files:
  - fixtures/input.json
---
`)
    expect(state?.active).toBe(true)
    expect(state?.assignedFiles).toEqual(["crates/core/src/lib.rs"])
    expect(state?.builderFiles).toEqual(["crates/core/tests/lib_test.rs", "crates/core/src/new_module.rs"])
    expect(state?.filesByScope.docs_files).toEqual(["docs/architecture.md"])
    expect(state?.filesByScope.fixture_files).toEqual(["fixtures/input.json"])
  })
  test("completed and blocked slices grant no authorization", () => {
    for (const status of ["completed", "blocked", "in_progress"]) {
      const state = parseSliceAuthorization(`---
active: false
status: ${status}
slice_id: slice-2
assigned_files:
  - src/lib.rs
---
`)
      expect(state).toBeNull()
    }
  })
  test("rejects missing active flag, malformed frontmatter and duplicate keys", () => {
    expect(parseSliceAuthorization("---\nstatus: active\nslice_id: slice-1\nassigned_files:\n  - src/lib.rs\n---")).toBeNull()
    expect(parseSliceAuthorization("---\nactive: true\nactive: true\nstatus: active\nslice_id: slice-1\n---")).toBeNull()
    expect(parseSliceAuthorization("active: true\nstatus: active\nslice_id: slice-1")).toBeNull()
  })
  test("rejects traversal, absolute paths, globs and malformed list entries", () => {
    for (const target of ["../outside.rs", "/tmp/outside.rs", "src/**", "src/./lib.rs", "C:/temp/x.rs"]) {
      const state = parseSliceAuthorization(`---
active: true
status: active
slice_id: slice-1
assigned_files:
  - ${target}
---
`)
      expect(state).toBeNull()
    }
  })
  test("does not treat arbitrary markdown or historical slice IDs as authorization", () => {
    expect(parseSliceAuthorization("# Slice slice-1\n\nslice_id: slice-1\nassigned_files:\n- src/lib.rs")).toBeNull()
  })
})
