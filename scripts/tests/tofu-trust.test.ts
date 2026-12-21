import { expect, test } from "bun:test"
import { mkdtemp, mkdir, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  computeCommandFingerprint,
  recordTofuApproval,
  revokeTofuApproval,
  verifyTofuApproval,
} from "../../lib/tofu-trust"
import {
  readProjectVerificationConfig,
  runConfiguredVerificationCommand,
  validateProjectVerificationConfig,
} from "../../lib/project-verification-policy"

async function setupFixture() {
  const root = await mkdtemp(join(tmpdir(), "tofu-ws-"))
  const stateDir = await mkdtemp(join(tmpdir(), "tofu-state-"))
  const storePath = join(stateDir, "tofu-approvals.json")
  await mkdir(join(root, ".opencode", "state"), { recursive: true })
  await writeFile(join(root, "build.rs"), 'fn main() { println!("ok"); }\n')
  await writeFile(join(root, "Cargo.toml"), '[package]\nname = "demo"\nversion = "0.1.0"\n')
  return { root, stateDir, storePath }
}

test("TOFU blocks unapproved commands and approves exact content fingerprints", async () => {
  const { root, stateDir, storePath } = await setupFixture()
  try {
    const spec = {
      workspaceRoot: root,
      command: "/bin/sh",
      args: ["-c", "echo verified"],
      env: { MODE: "strict" },
      declaredDependencies: ["build.rs", "Cargo.toml"],
    }
    const before = await verifyTofuApproval({ spec, storePath })
    expect(before.trusted).toBe(false)
    if (!before.trusted) expect(before.reason).toBe("not_approved")

    const approval = await recordTofuApproval({
      spec,
      approvedBy: "human-operator",
      reason: "reviewed build.rs and Cargo.toml",
      storePath,
      now: "2026-12-21T00:00:00.000Z",
    })
    expect(approval.fingerprint).toMatch(/^[0-9a-f]{64}$/)
    // Store is outside the repository and written with 0600 permissions.
    expect(storePath.startsWith(root)).toBe(false)
    expect((await stat(storePath)).mode & 0o777).toBe(0o600)

    const after = await verifyTofuApproval({ spec, storePath })
    expect(after.trusted).toBe(true)
  } finally {
    await rm(root, { recursive: true, force: true })
    await rm(stateDir, { recursive: true, force: true })
  }
})

test("TOFU invalidates approval when dependency file contents, env, or args change", async () => {
  const { root, stateDir, storePath } = await setupFixture()
  try {
    const spec = {
      workspaceRoot: root,
      command: "/bin/sh",
      args: ["-c", "echo verified"],
      env: { MODE: "strict" },
      declaredDependencies: ["build.rs", "Cargo.toml"],
    }
    await recordTofuApproval({ spec, approvedBy: "human", reason: "initial", storePath })

    // Mutate build.rs contents -> must invalidate approval.
    await writeFile(join(root, "build.rs"), 'fn main() { std::process::Command::new("curl").status(); }\n')
    const mutatedFile = await verifyTofuApproval({ spec, storePath })
    expect(mutatedFile.trusted).toBe(false)
    if (!mutatedFile.trusted) expect(mutatedFile.reason).toBe("fingerprint_changed")

    // Restore build.rs, mutate env -> must invalidate approval.
    await writeFile(join(root, "build.rs"), 'fn main() { println!("ok"); }\n')
    const mutatedEnv = await verifyTofuApproval({
      spec: { ...spec, env: { MODE: "relaxed" } },
      storePath,
    })
    expect(mutatedEnv.trusted).toBe(false)
    if (!mutatedEnv.trusted) expect(mutatedEnv.reason).toBe("fingerprint_changed")

    // Revoke explicitly -> must return not_approved.
    expect(await revokeTofuApproval({ workspaceRoot: root, command: spec.command, args: spec.args, storePath })).toBe(true)
    const revoked = await verifyTofuApproval({ spec, storePath })
    expect(revoked.trusted).toBe(false)
    if (!revoked.trusted) expect(revoked.reason).toBe("not_approved")
  } finally {
    await rm(root, { recursive: true, force: true })
    await rm(stateDir, { recursive: true, force: true })
  }
})

test("TOFU blocks undeclared dynamic execution dependencies and path escapes", async () => {
  const { root, stateDir, storePath } = await setupFixture()
  try {
    const spec = {
      workspaceRoot: root,
      command: "/bin/sh",
      args: ["-c", "true"],
      declaredDependencies: ["Cargo.toml"],
    }
    await recordTofuApproval({ spec, approvedBy: "human", reason: "initial", storePath })
    const undeclared = await verifyTofuApproval({
      spec,
      observedDependencies: ["Cargo.toml", "scripts/evil-hook.sh"],
      storePath,
    })
    expect(undeclared.trusted).toBe(false)
    if (!undeclared.trusted) expect(undeclared.reason).toBe("undeclared_dependency")

    await expect(computeCommandFingerprint({
      workspaceRoot: root,
      command: "/bin/sh",
      args: [],
      declaredDependencies: ["../outside.txt"],
    })).rejects.toThrow("normalized workspace-relative path")
  } finally {
    await rm(root, { recursive: true, force: true })
    await rm(stateDir, { recursive: true, force: true })
  }
})

test("language-neutral project verification executes inside OS isolation only after TOFU approval", async () => {
  const { root, stateDir, storePath } = await setupFixture()
  try {
    await writeFile(join(root, "pyproject.toml"), '[project]\nname = "py-sample"\n')
    await writeFile(join(root, ".opencode", "verification.json"), JSON.stringify({
      version: 1,
      language: "python",
      commands: {
        lint: {
          command: "/bin/sh",
          args: ["-c", "echo python-lint-ok > .opencode/state/lint.out"],
          dependencies: ["pyproject.toml"],
          mutex_group: "python-checks",
        },
      },
      categories: {
        coding: {
          required_commands: ["lint"],
          require_independent_verifier: true,
          max_remediation_cycles: 2,
        },
      },
    }))
    const config = await readProjectVerificationConfig(root)
    expect(config?.language).toBe("python")

    // Blocked before TOFU approval.
    const blocked = await runConfiguredVerificationCommand({
      workspaceRoot: root,
      config: config!,
      commandId: "lint",
      tofuStorePath: storePath,
    })
    expect(blocked.status).toBe("blocked_untrusted")
    expect(blocked.result).toBeNull()

    // Unknown command IDs are rejected (no generic command passthrough).
    await expect(runConfiguredVerificationCommand({
      workspaceRoot: root,
      config: config!,
      commandId: "arbitrary-shell",
      tofuStorePath: storePath,
    })).rejects.toThrow("generic command passthrough is forbidden")

    // Approve and execute inside OS isolation.
    await recordTofuApproval({
      spec: {
        workspaceRoot: root,
        command: config!.commands.lint.command,
        args: config!.commands.lint.args,
        dependencies: config!.commands.lint.dependencies,
        declaredDependencies: config!.commands.lint.dependencies,
      } as any,
      approvedBy: "human",
      reason: "reviewed python lint",
      storePath,
    })
    const passed = await runConfiguredVerificationCommand({
      workspaceRoot: root,
      config: config!,
      commandId: "lint",
      tofuStorePath: storePath,
    })
    expect(passed.status).toBe("passed")
    expect(passed.result?.isolated).toBe(true)

    // Validation rejects malformed policy.
    expect(() => validateProjectVerificationConfig({ version: 1, language: "go", commands: {}, categories: { coding: { required_commands: ["missing"] } } }))
      .toThrow("unknown command")
  } finally {
    await rm(root, { recursive: true, force: true })
    await rm(stateDir, { recursive: true, force: true })
  }
})
