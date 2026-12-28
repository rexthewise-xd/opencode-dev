# OpenCode Dynamic Orchestration Harness (Public Alpha)

Deterministic, fail-closed multi-agent orchestration, OS-isolated subprocess execution, multi-worktree scheduling, and verified measurement for **OpenCode v2.6.7** on Linux (`x86_64`).

## Supported Target & Runtime

- **Runtime**: OpenCode `v2.6.7` (`@opencode/plugin` 2.6.7, `zod` 4.1.8); the guard accepts `2.x` from `2.5.1` upward while required APIs exist
- **Supported OS**: Linux `x86_64` with `bubblewrap` (`bwrap` >= 0.13) and unprivileged user namespaces enabled.
- **Unsupported OS**: macOS and Windows OS-isolation adapters are **not implemented**; subprocess-capable worker paths fail closed when no supported isolation boundary is available.

## Quick Verification

```sh
bun install --frozen-lockfile
bun test scripts/tests
bun test observability/tests
bun build plugins/*.ts --outdir node_modules/.cache/ci-build
bun scripts/repo-audit.ts --respect-gitignore
bun scripts/ops-inspect.ts
```

## Architecture & Documentation Index

- [Architecture & Trust Boundaries](docs/public/ARCHITECTURE.md)
- [Security, Permissions & Enforcement Matrix](docs/public/SECURITY.md)
- [Configuration, Providers & TOFU Trust](docs/public/CONFIGURATION.md)
- [Verification, Recovery & Telemetry](docs/public/VERIFICATION_AND_TELEMETRY.md)
- [Benchmarks & Compatibility](docs/public/BENCHMARKS_AND_COMPATIBILITY.md)
- [Contributing](CONTRIBUTING.md) & [Changelog](CHANGELOG.md)
