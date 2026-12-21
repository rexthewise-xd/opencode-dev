# Configuration, Providers & TOFU Trust

## Provider & Model Metadata (`providers.json`)

- `providers.json` (beside `opencode.json`) is the single user-editable source for provider URLs, model variants, limits, capabilities, retries, cache-TTL, governance, and USD pricing (including contiguous prompt-length tiers).
- Discovery/auto-pull (`proposeMetadata`) is proposal-only and never overwrites user-declared values.
- Unmeasured limits or costs remain `unknown` / `null` (never fabricated).

## Project Verification & TOFU Trust (`lib/tofu-trust.ts`, `lib/project-verification-policy.ts`)

- Repository-provided build/test/format commands in `.opencode/verification.json` are untrusted executable input.
- Execution requires a matching content fingerprint in user-local state outside the repository (`tofu-approvals.json`, mode `0600`) covering normalized command, args, env, executable SHA-256, and declared dependency file contents.
- Any change to a fingerprinted input invalidates approval; undeclared dynamic dependencies are blocked. Generic arbitrary-command passthrough is forbidden.
