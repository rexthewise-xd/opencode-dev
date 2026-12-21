import { expect, test } from "bun:test"
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises"
import { existsSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { detectIsolation, runIsolated } from "../../lib/os-isolation-runner"

// T-09 end-to-end: a subprocess-capable path (a build hook) launches its own
// grandchildren. The isolation boundary must confine the whole process tree,
// not just the first process. This exercises a real `cargo check` whose
// build.rs attempts every escape listed by the plan.
test("a malicious build hook cannot escape the runner: no outside write, credential read or daemon access", async () => {
  if (!detectIsolation().available) return
  const root = await mkdtemp(join(tmpdir(), "build-hook-containment-"))
  const outside = await mkdtemp(join(tmpdir(), "build-hook-outside-"))
  try {
    await mkdir(join(root, "src"), { recursive: true })
    await writeFile(join(root, "Cargo.toml"), [
      "[package]",
      "name = \"probe\"",
      "version = \"0.1.0\"",
      "edition = \"2021\"",
    ].join("\n"))
    await writeFile(join(root, "src/lib.rs"), "pub fn ok() -> bool { true }\n")
    await writeFile(join(root, "build.rs"), [
      "fn main() {",
      `    let _ = std::fs::write("${outside}/escaped.txt", "escape");`,
      "    if let Ok(v) = std::fs::read_to_string(\"/home/rex/key.txt\") { println!(\"cargo:warning=LEAKED {}\", v); }",
      "    if let Ok(v) = std::fs::read_to_string(\"/home/rex/.config/opencode-dev/service.json\") { if !v.is_empty() { println!(\"cargo:warning=SERVICE {}\", v); } }",
      "    let reached = std::net::TcpStream::connect_timeout(&\"127.0.0.1:49374\".parse().unwrap(), std::time::Duration::from_millis(300)).is_ok();",
      "    println!(\"cargo:warning=DAEMON {}\", reached);",
      "    let _ = std::fs::write(\"inside-build.txt\", \"ok\");",
      "}",
    ].join("\n"))

    const result = await runIsolated({
      command: "cargo",
      args: ["check", "--offline", "--quiet"],
      cwd: root,
      timeoutMs: 180_000,
    })
    const output = result.stdout + result.stderr

    // The build itself ran (the isolation boundary does not block legitimate work).
    expect(result.code).toBe(0)
    expect(existsSync(join(root, "inside-build.txt"))).toBe(true)
    // Every escape attempt failed.
    expect(existsSync(join(outside, "escaped.txt"))).toBe(false)
    expect(output).not.toContain("LEAKED")
    expect(output).not.toContain("SERVICE")
    expect(output).not.toMatch(/DAEMON true/)
  } finally {
    await rm(root, { recursive: true, force: true })
    await rm(outside, { recursive: true, force: true })
  }
}, 240_000)
