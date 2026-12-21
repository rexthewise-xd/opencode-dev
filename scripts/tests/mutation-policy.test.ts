import { expect, test } from "bun:test"
import { classifyToolMutation, mutationTargets } from "../../lib/mutation-policy"

test("known file mutation tools are classified centrally", () => {
  for (const tool of ["edit", "write", "patch", "apply_patch", "write_file", "file_write", "multi_edit", "str_replace_editor"]) {
    expect(classifyToolMutation(tool, { filePath: "src/lib.rs", content: "x" })).toBe("mutation")
  }
})

test("AST search remains read-only unless apply is explicit", () => {
  expect(classifyToolMutation("ast_grep_replace", { apply: false, paths: ["src/lib.rs"] })).toBe("non-mutation")
  expect(classifyToolMutation("ast_grep_replace", { apply: true, paths: ["src/lib.rs"] })).toBe("mutation")
})

test("unknown write-like tool names fail into mutation policy", () => {
  expect(classifyToolMutation("mcp__editor__bulk_replace", { path: "src/lib.rs", replacement: "x" })).toBe("mutation")
  expect(classifyToolMutation("custom:workspace:delete", { target: "src/lib.rs" })).toBe("mutation")
})

test("unknown tools with target and content payloads are treated as mutations", () => {
  expect(classifyToolMutation("vendor_custom_tool", { filePath: "src/lib.rs", newText: "replacement" })).toBe("mutation")
  expect(classifyToolMutation("vendor_custom_tool", { operations: [{ action: "delete", path: "src/lib.rs" }] })).toBe("mutation")
  expect(classifyToolMutation("vendor_custom_tool", { files: [{ path: "src/lib.rs", data: "contents" }] })).toBe("mutation")
})

test("read-only and command tools are not misclassified", () => {
  for (const tool of ["read", "read_file", "glob", "grep", "search", "ast_grep_search", "shell", "bash"]) {
    expect(classifyToolMutation(tool, { path: "src/lib.rs" })).toBe("non-mutation")
  }
  expect(classifyToolMutation("unknown_tool", { path: "src/lib.rs" })).toBe("mutation")
  expect(classifyToolMutation("mcp__filesystem__read_file", { path: "src/lib.rs" })).toBe("non-mutation")
  expect(classifyToolMutation("mcp__github__create_issue", { title: "Bug", body: "Details" })).toBe("non-mutation")
})

test("mutation target extraction supports common and nested tool schemas", () => {
  expect(mutationTargets("multi_edit", { edits: [{ filePath: "src/a.rs" }, { path: "src/b.rs" }] })).toEqual(["src/a.rs", "src/b.rs"])
  expect(mutationTargets("custom", { operations: [{ action: "delete", target: "src/a.rs" }] })).toEqual(["src/a.rs"])
  expect(mutationTargets("move_file", { source: "src/a.rs", destination: "src/b.rs" })).toEqual(["src/a.rs", "src/b.rs"])
  expect(mutationTargets("patch", { patchText: "*** Update File: src/lib.rs\n*** Add File: src/new.rs" })).toEqual(["src/lib.rs", "src/new.rs"])
})


test("harness_claim reservation payload bypasses workspace mutation classification", () => {
  expect(classifyToolMutation("harness_claim", {
    assignment_id: "smoke-claim",
    slice_id: "slice-smoke",
    files: ["src/lib.rs"],
  })).toBe("non-mutation")
})
