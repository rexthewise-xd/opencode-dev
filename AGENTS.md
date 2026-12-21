# Universal Engineering Rules (OpenCode v2 Reinforced Harness)

1. Host & targets: Arch Linux. Targets are linux (`x86_64-unknown-linux-gnu`),
   windows (`x86_64-pc-windows-msvc`), and android (`aarch64-linux-android`,
   `armv7-linux-androideabi`, `x86_64-linux-android`) only. NEVER add macOS/iOS
   code, Metal, Apple SDKs, dependencies, build steps, or Apple `cfg` branches.
2. Platform isolation: keep OS-specific filesystem, windowing, rendering, FFI,
   and permission code behind traits or target-gated modules outside pure
   domain/ECS crates. Prefer `rustls` over `openssl-sys`.
3. Stack & versions: Dioxus is the only UI framework; Bevy is the only
   game/simulation framework. Versions live only in `~/Code/STACK.toml`. Read
   `Cargo.toml` and `Cargo.lock` before writing framework code. Pin exact
   versions. Never use alpha, beta, or release-candidate builds. Explicitly ban the
   obsolete `bevy_dioxus` crate; require modern Bevy (0.20.1) and Dioxus (0.7+/0.8)
   integration via `dioxus-native`/`bedina` or decoupled headless Bevy (`common_api` / `MinimalPlugins`).
   Note Bevy 0.17+ Message vs buffered Event patterns and Bevy 0.20 impl Bundle tuple syntax.
4. Rust safety: never use `.unwrap()`, `.expect()`, `panic!`, `todo!`, or
   `unimplemented!` in non-test code. Libraries return typed errors
   (`thiserror`); binaries add context (`anyhow`) only at entrypoints. Do not
   add `.clone()` or `Arc<Mutex<_>>` just to silence the borrow checker without
   an architectural reason. Never block in async or mark sync code async.
5. API grounding: verify every signature, trait bound, macro, and feature
   against the locked versions with `lockdoc` before writing code. Use `context7`
   only for conceptual guidance lockdoc cannot answer. Never guess or copy
   examples from another release line. tree-sitter and ast-grep cannot see
   inside `rsx!` or derive macros; use LSP go-to-definition and references for
   macro-expanded items.
6. Architecture: keep domain rules and simulation state in plain Rust that
   tests without a window, GPU, or renderer. UI, ECS, and OS code adapt at the
   edges. No heap allocation or blocking I/O in Bevy frame systems or Dioxus
   render paths; preallocate in `Startup` and reuse buffers.
7. Headless Bevy & Dioxus Test Rules: Mandate driving headless Bevy unit tests via
   `ScheduleRunnerPlugin::run_once()` or direct `app.update()` (never `ScheduleRunnerPlugin::run_loop()`,
   which pegs CPU at 98.5%, and never `ScheduleRunnerPlugin::run_loop()` with headless windows
   without render dependencies). Keep Dioxus inner-loop tests on `dioxus_ssr::render_element` and `VirtualDom`.
8. Separate Test Files & Maintainable Boundaries: Place tests in separate files
   (`tests/**` or `*_tests.rs`) rather than inline `#[cfg(test)]` modules when file-path
   permissions must prevent Coder from altering tests. Split production files along coherent
   module boundaries when that improves cohesion, review, or access control. Do not enforce
   an arbitrary maximum line count: cohesive files may exceed 500 lines when splitting is
   impractical, would weaken permissions, or would obscure the implementation. Explain that
   choice when relevant. Continue enforcing workspace Clippy lints and ast-grep rules.
9. Worktree Serialization: Mandate serialized slice execution per git worktree to prevent
   `target/.cargo-lock` contention and `Cargo.lock` staleness; allow parallel slice execution only
   across separate git worktree checkouts sharing sccache.
10. Two-Tier Verifier Gates: Per-slice verification is package-scoped: run
    `cargo fmt --package <crate> -- --check`, `cargo nextest run --package <crate>`,
    `cargo clippy --package <crate> --all-targets`, and only the relevant Dioxus
    package checks. Milestone gates expand to workspace-wide tests, Clippy, feature
    checks, dependency/license policy, docs and compatibility checks. Release gates
    add cross-target builds and headless visual smoke tests. Use `oc-verify --package`
    for slices and full `oc-verify` only at milestone/release boundaries.
11. Diff hygiene: minimal, surgical diffs. Never rewrite whole files, reformat
    untouched code, or hand-edit `Cargo.lock`, generated files, or `target/`.
    Formatting a touched file must not create unrelated churn.
12. Dependencies & minimal-dependency invariant: standard library first.
    Agents must exhaust Rust's standard library (`std`), native Bevy ECS primitives
    (Messages—preferring Bevy 0.17+ Messages over legacy buffered Event patterns—alongside
    Resources, States, and Observers), and native Dioxus reactivity (`Signal`, `Memo`, `Resource`)
    before proposing any external crate addition. Add a crate only for an unavoidable architectural
    need with a detailed justification explaining why native std, Bevy, or Dioxus primitives are
    insufficient. Never add two crates that do the same thing. Neither Builder nor Coder may edit
    `Cargo.toml` or `Cargo.lock`. Adding or updating crate dependencies must be escalated to the user
    or handled via the `root` administrative agent (followed by a `lockdoc deps` / `lockdoc search`
    cache refresh) so that `--locked` never deadlocks mid-slice.
13. Context discipline: MCP servers are denied by default. Use the `explorer`,
    `producer`, `builder`, `coder`, `verifier`, and `reviewer` subagents so MCP schemas
    stay out of the primary loop. Load only the whitelisted skill the task needs
    (`rust-tdd`, `bevy-tdd`, `dioxus-tdd`, `rust-impl`, `cross-target`).
14. Scope & completion: one task per session; if scope changes, finish or
    restart. A task is done only when check, clippy, and affected tests pass
    with no new warnings and the diff is minimal.
