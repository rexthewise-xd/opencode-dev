# Contributing

## Development & Verification

1. Install pinned dependencies with Bun `1.4.5`:
   ```sh
   bun install --frozen-lockfile
   ```
2. Run all unit, conformance, and observability suites:
   ```sh
   bun test scripts/tests
   bun test observability/tests
   ```
3. Bundle v2 plugins and audit repository hygiene before committing:
   ```sh
   bun build plugins/*.ts --outdir node_modules/.cache/ci-build
   bun scripts/repo-audit.ts --respect-gitignore
   git diff --check
   ```

## Engineering Invariants

- Never add credentials, `service.json`, `server.env`, `opencode.json`, `.db`/`.sqlite*` files, or `.bak` backups to Git.
- Never route project-derived executables, git mutations, or build hooks outside `lib/os-isolation-runner.ts`.
- Keep unknown telemetry, costs, and model limits as `null` / `unknown`; never invent fallback values.
- Maintain separate test files (`scripts/tests/*.test.ts`, `observability/tests/*.test.ts`) and preserve clean-clone portability.
