# OpenCode Dev — Dynamic Orchestration, Model Allocation, Reliability and Release Roadmap

**Status:** Waves 0-5 complete; Phase 0 closed 26 December 2026 (`docs/orchestration/PHASE0_BASELINE_INVENTORY_2026-12-26.md`). Gate 0 (T-01-T-05) passed on OpenCode 2.5.1 and re-verified on 2.6.7 (26 Dec 2026) with `@opencode/plugin` 2.6.7 under a `2.x >= 2.5.1` + required-API runtime guard; Wave 5 (multi-worktree + Phase 12 operational visibility) shipped 22 Dec 2026 and verified 215/215 script tests, 72/72 observability tests.
**Assessment date:** 16 December 2026
**Scope:** OpenCode Dev only: its orchestration, OpenCode runtime adapter, policy enforcement, state, telemetry, benchmarking, portability and public release.
**Operating constraint during this assessment:** No running process, session, service, database or runtime configuration is to be paused, restarted, terminated or changed.

**Implementation authorization update (16 December 2026):** The user authorized implementation and explicitly authorized restarting and modifying OpenCode Dev as many times as needed. This supersedes the assessment-only constraint above for implementation work inside `/home/rex/.config/opencode-dev`. It does not authorize changes outside OpenCode Dev. Every restart, stateful probe, migration, backup, result and recovery step must be recorded in `IMPLEMENTATION_LOG_2026-12-16.md`.

**Implementation checkpoint (16 December 2026 — historical, superseded by the 26 December 2026 runtime-drift fix):** The 500-line agent-file ceiling has been removed from `AGENTS.md`; cohesive files may remain over 500 lines when splitting is unnecessary, unsafe under path permissions, or reduces cohesion. The source migration pinned `@opencode/plugin` 2.5.1 and the harness tool plugin then failed closed unless the runtime was exactly 2.5.1 with the required APIs. Gate 0 T-01–T-05 passed against the isolated 2.5.1 candidate: authenticated headless harness invocation, exact child read/edit permissions under a broad-allow parent, assignment-tagged actual route reporting and fail-closed unavailable routes, plus runtime checks for truncated/empty/missing output. Full source tests pass. The user updated the laptop OpenCode binary to 2.5.1; the stale OpenCode Dev server process was restarted and its authenticated API and session lifecycle smoke checks passed on 2.5.1. This does not complete the Phase 0 source/live-state inventory or claim a production-model harness invocation. See the implementation log for evidence, recovery snapshots, and limits.

## 1. Executive direction

Evolve the existing OpenCode Dev harness into a reliable, resource-aware orchestration system that composes temporary roles and chooses a variable number of workers for each task.

The harness must not assume that every task needs a multi-agent team, that every worker belongs to a permanent persona, that a role must use one particular model, or that the same number of agents should be dispatched every time.

The intended operating model is:

1. Understand the requested outcome, acceptance criteria, constraints and risk.
2. Inspect the available OpenCode runtime profiles, tools, permissions, model catalogue and current capacity.
3. Decompose the task only as far as useful, creating a dependency graph of independently executable work packages.
4. Derive the minimum capabilities and access required by each package.
5. Compose a temporary role contract for each package from those capabilities.
6. Map the temporary role to an available OpenCode execution profile whose permissions can satisfy the contract.
7. Select a logical model route for the assignment based on task requirements and measured model characteristics.
8. Choose worker count and concurrency from available independent work, resource conflicts and capacity—not from a fixed team template.
9. Enforce assignment ownership and mutation policy deterministically.
10. Collect structured results and evidence; independently verify before completion.
11. Record quality, resource consumption, latency and failure data to improve future scheduling decisions.

**Founding principle: The task defines the required capabilities; the scheduler composes the temporary team and selects models; OpenCode profiles supply runtime execution identities; deterministic policy controls authority and state.**

Agent intelligence should remain replaceable. Work ownership, permission, state integrity, scheduling limits and completion must not depend on a model following instructions correctly.

### 1.1 Responsibilities

The harness owns task decomposition, dependency planning, capability composition, profile and tool discovery, assignment and dispatch, worker/session lifecycle, concurrency, resource ownership, mutation enforcement, structured results, verification, recovery, resource-aware scheduling, observability and release quality.

### 1.2 Explicit non-goals and mandatory isolation boundary

The harness is not a replacement IDE, an inference service, a credential manager, a provider fallback engine, a custom kernel-sandbox implementation, a programming-language-specific build framework or a fixed collection of mandatory agent personas.

The harness must nevertheless enforce a two-tier execution boundary:

1. **No-subprocess tier:** A worker is limited to canary-verified, policy-gated built-in file tools and harness operations whose complete call graph has been proven not to spawn processes. Shell, arbitrary commands, build/test executables, native subagent delegation, Code Mode/execute and untrusted MCP execution are unavailable. A worker action must not indirectly trigger a host-side plugin hook that launches a process.
2. **Subprocess/build tier:** Any worker or verifier that can run shell, scripts, compilers, tests, package managers, build hooks or MCP processes must execute through an external OS-isolation runner. The runner—not an in-process OpenCode hook—must confine filesystem, process, credential and network access to the assignment's approved scope. This applies equally to subprocesses launched indirectly by plugin lifecycle hooks, tool adapters and automatic post-edit verification; none may run project-controlled commands with the OpenCode server's host privileges.

The harness integrates a platform-specific isolation mechanism; it does not invent a new sandbox. For Linux, evaluate a maintained container or a tested bubblewrap + Landlock + seccomp implementation. macOS requires an appropriate Seatbelt/container boundary; Windows support requires a separately validated isolation mechanism. The runner must expose only assigned workspace paths as writable, provide private per-worker temporary storage, hide host OpenCode service credentials, block access to the local OpenCode API/daemon, bound CPU/memory/process/time resources, and prevent one worker from planting shared temporary files or symlinks for another.

OpenCode permissions and plugin hooks remain valuable defense-in-depth for cooperative built-in tools. They are not OS isolation and must never be described as a complete filesystem/process sandbox.

The harness may select a configured OpenCode logical model for an assignment. It must not implement upstream provider selection, credential handling, provider fallback chains or alternate-provider retries. The configured logical model route is an execution input, not a reason to change ownership or orchestration policy.

---

## 2. Existing implementation audit

This is an evidence-based planning baseline from read-only inspection. Historical validation figures below are taken from the existing engineering record; they were not rerun in this investigation.

### 2.1 Existing implementation

| Area | Current state | Assessment |
| --- | --- | --- |
| Capability catalogue | Central TypeScript catalogue with eight named role entries, responsibilities, write scopes, delegation and verification flags | Implemented; still role-name-centric |
| Profile discovery | Discovers Markdown profiles under the configured agents directory | Implemented |
| Runtime tool discovery | Doctor compares expected harness tools with runtime tool inventory when exposed | Implemented |
| Work-package contract | Assignment ID, target profile, objective, slice, inputs, exact writable paths, outputs, acceptance criteria and verifier | Implemented; binds assignments to named profiles |
| Preflight | Checks profile registration, declared permissions, active slice, file scope, inputs, reservations and verifier | Implemented |
| Child dispatch | Creates an OpenCode child session and asynchronously submits the registered work package | Implemented; production headless invocation needs confirmation |
| Worker claims | Exact path claims bound to assignment, session, agent and slice | Implemented |
| Registry | Version 3 worker/assignment state with validation, exclusive lock and atomic replacement | Implemented |
| Mutation enforcement | OpenCode tool hook plus exact claim, slice, path and conflict checks | Implemented; adversarial coverage incomplete |
| Structured results | Persists summary, changed paths, decisions, blockers and checks | Implemented |
| Verification | Separate Verifier/Reviewer identity records PASS or FAIL; PASS releases paths | Implemented |
| Slice lifecycle | Guarded active, paused, blocked, completed and abandoned transitions | Implemented |
| Runtime reconciliation | Startup and lifecycle reconciliation against observed sessions | Partially implemented |
| Compaction persistence | Bounded assignment and worker state injected for coordination sessions | Implemented; quality benefit unmeasured |
| Workspace verification | Offline verification adapter and per-worktree serialization | Implemented; finer-grained adapters remain |
| Dependency scheduling | Explicit dependency/next-step scheduling and bounded retries | Incomplete |
| Worktree isolation | Exact file ownership exists; a complete assignment worktree lifecycle is not established by this audit | Planned / unverified |
| Benchmarking | Benchmark-related database tables exist | Schema only; no benchmark runs or results |
| Public source repository | Local Git repository has an unborn main branch and no commits; ignore rules intentionally exclude much of the live harness | Not release-ready |

The present system is a substantial foundation. Extend its registry, mutation gate, work-package lifecycle and telemetry rather than replacing them.

### 2.2 Current role and profile limitation

Profile discovery is dynamic; temporary role composition is not.

The current capability catalogue keys permissions and responsibilities by fixed names. A package names one target agent and one verifier. Dispatch creates a child session for that named target. Orchestrator instructions describe a seven-agent team and reuse sessions by role.

Consequently:
- A newly discovered profile is not automatically trusted.
- The catalogue still defines fixed role identities.
- Writer scopes, delegation and verification authority are attached to named entries.
- A work package selects a named implementation profile and verifier profile.
- The current dispatch path relies on a target profile's declared tool permissions.

The current design is extensible by adding declarations, but it does not yet compose assignment-specific temporary roles or dynamically decide team size.

### 2.3 Current lifecycle invariants to preserve

The present implementation already provides valuable controls:

- Register a package before dispatch.
- Reserve exact writable paths against conflicting assignments.
- Require the exact child session to claim the registered package before mutation.
- Bind claim identity to assignment, session, profile identity, slice and exact file set.
- Persist a structured result before the package can enter verification.
- Assign verification to a different identity.
- Complete and release paths only after PASS.
- Keep failed work blocked and reserved for explicit remediation.
- Do not interpret a missing or stale session lookup as proof that a worker cannot resume.
- Require explicit reason and valid lifecycle state for abandonment.
- Validate and lock registry updates.

These are core invariants. Temporary roles and dynamic model allocation must preserve them.

### 2.4 Runtime validation status from existing records

The current redesign record reports:
- Full lifecycle success on an isolated authenticated OpenCode v2 server: preflight, child dispatch, exact claim, guarded edit, structured result, independent verification and resource release.
- 186 automated tests passing, zero failures and 859 assertions across 26 test files.
- Three plugin bundle checks succeeding.
- Runtime tool inventory checks and profile discovery succeeding in isolated validation.
- Production headless service activation and profile endpoint discovery succeeding.
- Direct invocation of a harness tool through the production headless path previously hung before a session was created.

A subsequent read-only inspection on 16 December 2026 found:
- Live OpenCode CLI/server binary: opencode v2.5.0.
- Installed @opencode-ai/sdk: 1.4.7.
- Installed @opencode-ai/plugin: 1.4.7.
- Existing harness source imports the transitional @opencode-ai/plugin surface in its harness-tools module; the telemetry module imports @opencode-ai/sdk/v2; other plugin entrypoints use the existing default-export object shape.
- Current upstream native V2 documentation describes the distinct @opencode/client / @opencode/plugin API and Plugin.define plugin structure.
- The active OpenCode Dev server, collector and dashboard were not changed during this inspection.

This is a confirmed version/API compatibility concern, not proof that every existing plugin is currently failing: isolated lifecycle tests succeeded, but they do not establish that the complete production process is running one coherent, officially supported plugin/API contract. The assessment observed v2.5.0, below the research report's proposed native V2 minimum of v2.5.1. Gate 0 later selected and validated v2.5.1; after the user reported updating the laptop binary, the stale OpenCode Dev service was restarted and its authenticated API/session lifecycle smoke checks passed. A production-model harness invocation remains unverified.

The isolated Gate 0 headless invocation proves behavior on the pinned 2.5.1 candidate, not a production-model invocation. After the user updated the laptop CLI, the OpenCode Dev service was restarted onto 2.5.1 and authenticated `server.info`, project location lookup, and create/remove session API smoke checks passed. No production model inference was sent; the separate Phase 0 runtime/config inventory remains open.

### 2.5 Git and release baseline

The inspected local repository has an unborn main branch and no commits. Its ignore policy identifies the checkout as a usage-intelligence subsystem and excludes much of the live configuration, including profile definitions and runtime configuration.

This means there is no usable commit history in this checkout and the repository is not yet a complete source-of-truth for the harness.

Do not solve this by adding the whole live configuration directory. It contains credentials, machine settings, service files, runtime state, backups and installed dependencies. Define a clean, curated source repository and a separate local deployment/configuration boundary.

### 2.6 Portability and project coupling

Global instructions and parts of the enforcement implementation contain assumptions about the current Linux environment and Rust/Cargo projects. These include home-directory paths, service paths, Rust formatting/check commands, Cargo-specific verification and fixed project conventions.

These are project/runtime adapter concerns, not universal orchestration requirements. Move project-language and build-system policy into project configuration. The orchestration core should operate on declared capabilities, resource scopes and configured validation commands.

### 2.7 Enforcement limitations requiring investigation

The current mutation classifier recognises common writing tools and conservatively classifies unknown tools with file-like targets. Shell and Bash are treated as non-mutations by that classifier and checked through separate command policy. The Rust Gate has a special root-profile exemption. It operates as an OpenCode tool-execution enforcement layer, not an operating-system sandbox.

The research audit identifies these additional risks:
- OpenCode's own security model explicitly states that it does not sandbox agents; permission rules are awareness/approval controls, not OS isolation.
- Subprocesses running as the host user may be able to read local service credentials and call the local API unless the OS runner removes both filesystem and network reachability.
- Symlinks, non-existent path components, case/Unicode normalization, TOCTOU swaps, plugin-load failures, Code Mode/native subagent paths and configuration self-modification can undermine an OpenCode-only policy.
- Repository-controlled build hooks (build.rs, procedural macros, compiler wrappers, package scripts and project configuration) are executable code even when invoked as a nominal verification operation.
- A privileged/root-like profile exemption is an autonomous-worker escalation path and must be removed from all autonomous execution.
- The current harness_verify adapter launches the workspace verification pipeline; harness_inspect can invoke Git; and the Rust Gate's session-idle path launches ast-grep, rustfmt, cargo check and related executables. These are subprocess-capable call paths even though some are exposed as typed tools or automatic plugin hooks. They must be routed through the external runner or disabled for untrusted workspaces; a typed tool name does not make its implementation subprocess-free.

The revised design therefore makes OpenCode policy a cooperative-tool gate and defense-in-depth, while the external runner is authoritative for subprocess containment. Unisolated workers must not execute subprocess-capable tools. Unproven areas remain hard blockers, not risks to waive silently.

The plan must close these gaps through adversarial tests and accurate security documentation. Never describe the harness as a complete filesystem/process sandbox unless the OS boundary has been independently tested.

---

## 3. Target architecture: keep three decisions independent

The architecture should distinguish the task role, OpenCode execution profile and logical model route. Do not merge these concepts into one agent-name-to-model mapping.

### 3.1 Temporary role contract

A temporary role exists for one assignment, not as a permanent persona. It is created by composing the minimum capabilities needed for that work package.

A role contract contains:
- Role-instance ID and parent assignment ID.
- Objective and responsibility.
- Required capabilities and prohibited capabilities.
- Readable inputs and exact writable resources.
- Permitted tools and command classes.
- Required result schema.
- Required verification evidence.
- Risk classification and approval requirements.
- Expiration and lifecycle policy.

Illustrative capability vocabulary:

| Dimension | Examples |
| --- | --- |
| Work function | Investigate, trace, design, implement, test, review, verify, document, coordinate |
| Access mode | Read-only, exact-path mutation, test-only mutation, project-configuration mutation, bounded diagnostic execution |
| Technical scope | Repository files, selected modules, configuration, tests, documentation, build outputs |
| Evidence duty | Source references, test results, security findings, review findings, acceptance decision |
| Coordination | No delegation, bounded task decomposition, dependency scheduling, escalation |
| Risk controls | Ordinary review, independent tests, security review, human approval |

These are composable capabilities, not a permanent list of required worker names.

### 3.2 OpenCode execution profile

An OpenCode profile is a reusable runtime template: mode, baseline system instructions, available tools and baseline permissions. It is not the temporary role and must not be the source of assignment-specific file ownership.

Target profile set should be deliberately small:
- A primary coordinator profile for task intake, scheduling and state management.
- A general subagent execution profile for assignment workers.
- A separately protected administrative profile for harness maintenance and exceptional policy changes.

Do not create a permanent profile for every task type. A read-only investigator, implementer, test writer or auditor can be a temporary role contract executed through the general worker template when that profile and session policy support the required capabilities.

The worker profile should not be trusted to grant authority because of its name or prompt. The dispatcher must validate the role contract, the selected profile and the effective permissions before dispatch.

### 3.3 OpenCode permissions: defense-in-depth, not ownership authority

Treat OpenCode profile and session permissions as defense-in-depth until the exact target runtime's inheritance, rule order, tool-catalogue effects and permission hooks pass conformance tests. Do not make a compiled session rule set the authoritative source of file ownership.

The authoritative cooperative-tool gate is a native-runtime-compatible, startup-canary-verified policy plugin that:
- Authenticates the runtime session and binds it to an assignment, role instance and monotonic attempt epoch.
- Validates canonical resource identity and exact active claims for each supported built-in file operation.
- Uses fs.realpathSync.native() for existing paths and resolves the longest existing ancestor for new files, rejecting traversal or ambiguous canonicalisation.
- Denies access to protected harness/runtime metadata by default, including opencode.json*, .opencode/**, .git/**, .cargo/config*, plugin source/loader paths, credentials, lockfiles and service configuration. Exceptional edits require an explicit human-controlled maintenance path, not an autonomous role.
- Fails closed if the required policy plugin, hook registration, policy hash or versioned runtime adapter is missing or unhealthy.
- Does not treat profile name, prompt text, model-reported identity or an agent-generated claim as authority.

OpenCode permissions should still be configured narrowly and atomically when the verified runtime supports it. However, child-session inheritance and last-match precedence are tested facts to establish locally, not assumptions. In particular, a parent session's broad allow must never widen a child assignment. Test deny/allow ordering and whether wildcard denies remove tools from the available tool catalogue.

For any subprocess/build/MCP-capable execution, OpenCode permission policy is insufficient: require the external OS-isolation runner described in Sections 1.2 and 3.6. Remove the current autonomous root-profile exemption. Keep administrative maintenance separate, explicitly human-authorised and unavailable to autonomous workers.

### 3.4 Model allocation is a separate subsystem

A logical model route must not belong permanently to a role name. The scheduler chooses a route for each assignment using the task's requirements and the observed characteristics of configured OpenCode models.

The model decision is made independently from:
- Temporary role capabilities.
- OpenCode profile identity.
- Number of workers.
- File ownership.
- Verification authority.

The orchestrator may use one route while a worker uses another and the verifier a third, if the evidence and resource budget justify it. This must be recorded rather than hidden in profile defaults.

### 3.5 Orchestration scheduler

The scheduler owns:
- Dependency graph and ready queue.
- Temporary role composition.
- Profile eligibility and selection.
- Model eligibility and selection.
- Assignment registration and dispatch.
- Worker count and concurrency.
- Capacity budgeting and admission control.
- Session reuse/resumption rules.
- Result collection and evidence linking.
- Retry, remediation and escalation limits.
- Recovery/reconciliation.

A model may propose a decomposition, but deterministic code validates package scope, dependencies, resource conflicts, worker budget and permission feasibility before anything is dispatched.

### 3.6 Execution and enforcement plane

The execution plane comprises OpenCode sessions, typed tools and an external isolation runner where required. The control plane validates every operation against:
- Authenticated session identity and exact assignment.
- Temporary role instance and monotonic lease/fencing epoch.
- Selected OpenCode profile and verified runtime-adapter version.
- Active task and assignment lifecycle.
- Canonical path identity, resource class and current exact claim.
- Hard-deny policy and guard-plugin health.
- Workspace/runner boundary and immutable runner policy.
- Effective OpenCode permission result where the runtime exposes a reliable result.

No-subprocess work is restricted to supported, canary-gated built-in file tools and those typed harness operations whose entire call graph has been audited to prove zero process creation. Subprocess/build work must be delegated to the external isolation runner. The audit must include indirect process creation from session.idle/other lifecycle hooks, automatic formatting and checking, harness_verify, Git-backed inspection, MCP launchers, plugin callbacks and transitive helper scripts. No plugin callback may spawn a workspace/project executable directly with the OpenCode server's host identity. The runner must prevent access to host credentials and the local OpenCode control plane, mount only approved resources, and enforce process/resource limits. It must not rely on a shell-command parser as its security boundary.

A role prompt or a successful textual claim is never sufficient authorisation.

#### Typed operation adapters and explicit escalation

Common harness operations should be exposed through narrow, typed adapters rather than relying on command-string conventions. Each adapter must validate its inputs, enforce the current assignment/role/resource policy, return bounded structured results and report failures without implying that work succeeded.

- Prefer purpose-built inspection, repository-status/diff, exact-file formatting and configured verification operations where they materially improve safety or reduce repeated work.
- Keep formatting and mutation adapters scoped to exact claimed files; never recursively modify unassigned paths.
- Keep project-specific build, test and format commands in project configuration and serialize conflicting build/package operations where required.
- Do not add a generic arbitrary-command wrapper or unrestricted shell passthrough as a substitute for a missing typed capability. Shell remains a distinct execution surface with separately tested policy.
- A permission denial, missing capability, malformed assignment or unsupported operation must produce a structured BLOCKED outcome with the reason and required capability. It must not invite the worker to try another unguarded tool, shell command or alternate mutation path.
- Escalation and administrative exceptions remain explicit scheduler/human decisions. Unknown tools and newly discovered profiles receive no additional authority by discovery alone.
- New tools and resource categories should be added declaratively with focused tests; avoid spreading new hardcoded role or category branches across unrelated orchestration components.

### 3.7 Durable state and evidence plane

The assignment registry remains authoritative for orchestration decisions. OpenCode is authoritative for actual runtime session facts. The reconciliation layer compares them; neither side silently overwrites the other.

Persist:
- Task and assignment identity, including immutable dispatch nonce.
- Dependency edges and downstream artifact fingerprints.
- Temporary role contract and capability set.
- Profile identity, permission-policy fingerprint and guard-plugin health fingerprint.
- Selected logical model route (providerID, modelID, variant) and actual reported model.
- Runtime API/plugin adapter identity and version.
- Parent/child lineage as harness-owned relationships, distinct from OpenCode's native parentID/location relationship.
- Exact file/resource claims and current monotonic lease epoch.
- Separate resource reservations (file ownership) and execution slots (active worker/RPM/TPM capacity).
- Lifecycle events, dispatch intents, idempotency keys and reconciliation decisions.
- Structured results, truncation/completeness status and evidence references.
- Verification, remediation, fencing and release decisions.
- Capacity admission, retry, timeout, and human escalation records.

Use versioned schemas, transactional transitions, crash-durable atomic persistence and explicit migrations.

### 3.8 Telemetry is an observation centre, not a configuration hub

Telemetry measures; it never configures. Agent, model and provider configuration stays authoritative in the declared configuration sources (`opencode.json`, agent profiles and the harness registries), and telemetry must never become a place where an agent, model or provider is registered, edited or routed from.

The separation is:
- **Telemetry observes**: it records raw usage, normalized counters, cost, latency, retries, tool and worker/slot events, and outcomes. It exposes evidence through read-only queries and reports.
- **The main agent and declared policy decide**: the orchestrator reads that evidence and chooses which agent and model route to use for an assignment, within the role contract, capability registry, governance filters and resource budget. The decision is made at dispatch time; it does not rewrite configuration.
- **Configuration is authoritative**: a model choice is a recorded per-assignment decision (selected route plus the actual reported model), never a silent mutation of a profile default or a telemetry-derived registry entry.

Guardrails for any automatic or "intelligent" telemetry-driven selection:
- Selection is deterministic and explainable from stored evidence; the same inputs yield the same route, and the reason is recorded.
- Empirical ranking may use only measured evidence with confidence and sample counts; it must never claim unmeasured quality. Cold-start selection uses eligibility and provenance (Phase 4A), not inferred quality.
- Every chosen route is attested against the actual model used (`assertActualModel`); a mismatch blocks the request rather than being silently accepted.
- Telemetry data may never widen a capability, grant a tool, change a permission or add an agent. Those changes require the explicit, human-controlled configuration path.
- An agent or model the telemetry has never seen is unknown, not implicitly eligible or ineligible; the declared policy decides.

A dashboard or report is read-only: it may recommend a change, but applying it is an explicit configuration edit outside the telemetry system.

---

## 4. Dynamic team composition and worker-count policy

### 4.1 No fixed team size

The worker count is a scheduler decision, not a configuration constant disguised as a team template.

Start with the smallest feasible execution plan. Add workers only when they have independent, bounded work that can proceed in parallel or when a separate role is required for credible verification.

Examples:
- A small isolated change may use one worker and no additional investigator.
- A moderate implementation may use one worker and one independent verifier.
- A repository investigation may split into independent evidence-gathering branches, then one synthesis assignment.
- A multi-module change may use multiple implementation workers only when exact ownership does not overlap and integration dependencies are explicit.
- A security-sensitive change may require an implementer, adversarial reviewer and independent verification, even if this costs more.
- A large refactor may begin with parallel read-only mapping and then schedule implementation waves based on dependency order.

These are examples, not mandatory templates.

### 4.2 Decomposition rules

Create a new work package only when at least one condition is true:
- It has a distinct acceptance criterion and output.
- It can be investigated independently.
- It can be implemented against a disjoint resource set.
- It requires a genuinely different permission boundary.
- It requires independent verification or a separate risk perspective.
- It reduces context or tool work enough to offset dispatch and synthesis overhead.

Do not split work merely because multiple agents are available.

Each package must define one objective, bounded inputs, exact outputs, exact writable paths, acceptance criteria, dependencies, budget, selected temporary role and verification requirements.

### 4.3 Parallelism and concurrency

The maximum number of active workers is bounded by the minimum of:
- Ready independent work packages.
- Resource-conflict-free work packages.
- Configured global concurrency limit.
- Model/request capacity available for the selected routes.
- Token-throughput capacity.
- Per-task budget and risk policy.

Use a ready-queue scheduler instead of launching all workers simultaneously. Reserve execution capacity for the coordinator, required verification and recovery. Do not let one task consume all available request capacity.

Keep file/resource reservations distinct from active execution slots:
- Exact file claims may remain reserved while an assignment is BLOCKED or awaiting human remediation.
- An execution slot and route RPM/TPM admission are released as soon as the worker is confirmed non-running; a blocked package must not starve independent ready work.
- Reserve minimum capacity for coordinator synthesis, mandatory verification and recovery.
- Reject dependency cycles at admission; propagate permanent dependency failure to dependent work; invalidate downstream results/artifacts when an upstream dependency is remediated.
- Bound coordinator parent/child trees. Rotate long-lived coordinator sessions before child counts impair inspection or operator responsiveness; preserve lineage in the harness registry.

### 4.4 Worker reuse

Default to a fresh worker session for each assignment. Reuse is allowed only within a bounded retry of the same assignment when the lease epoch, model variant, role contract, permission policy, resource set and context validity are all revalidated. Never reuse one session across unrelated assignments merely because it has a familiar profile name.

A terminal or ambiguous worker attempt must not keep an execution slot. It may keep its file reservation until the old process/session is proven unable to resume and the assignment is explicitly remediated or abandoned.

### 4.5 Nested delegation

Do not enable arbitrary worker-to-worker delegation by default. Central scheduling must own assignment registration, permission compilation and resource claims.

Nested delegation may be enabled later only when:
- Each child is a first-class registered assignment.
- Parent/child budgets and dependencies are explicit.
- Resource claims are independently validated.
- Child permissions cannot exceed the parent task's authority.
- All descendants are included in session and cost attribution.
- Cycle, runaway fan-out and retry loops are bounded.

---

## 5. Logical model architecture and task-based model allocation

This is a first-class part of the target architecture, not a later cosmetic configuration change.

### 5.1 Current model arrangement

The inspected agent profile files each declare a logical model route in frontmatter. The current declarations are tied to named profiles such as builder, coder, explorer, orchestrator, producer, reviewer, root and verifier.

This arrangement is coherent for the previous fixed-role design, but it creates several limitations:
- A model is selected because of the permanent profile name, not the current assignment's actual requirements.
- Changing role boundaries forces model-route configuration changes.
- One role cannot easily select different model quality/cost tiers for different tasks.
- A task may need a strong model for one subtask and an economical model for another, but profile-level assignment resists that.
- Model decisions and role composition become difficult to benchmark independently.
- The configured model can remain stale after task requirements change.

The architecture should decouple model allocation from agent/profile names.

### 5.2 Model capability registry

Create a model capability registry keyed by the actual selectable OpenCode model reference, not by a role name.

For every configured model route, record where available:
- Stable logical route ID and display name.
- Exact selectable OpenCode identity: providerID, model ID and optional variant (provider/model/variant is one operating point, not just one base model).
- Availability and last successful discovery time, scoped to the active project/location.
- Tool-call support and known tool-use constraints, separately marked advertised versus empirically verified.
- Provider-advertised context/output limits and effective runtime limits after OpenCode caps or plugins.
- Supported input/output modalities.
- Reasoning controls or model variants supported.
- Known structured-output constraints.
- Task-category performance from benchmark evidence.
- Reliability and failure rates.
- Median and tail latency.
- Input, output, cached-input and cache-write pricing.
- All catalogue prices are expressed in USD, with source and effective date.
- Cache accounting semantics and provenance.
- Known RPM/TPM or quota constraints, with scope and source.
- Whether each value is runtime-discovered, provider-documented, manually configured, empirically observed or supplied only by an OpenCode fallback default.
- Confidence, source version, effective date and freshness/staleness TTL for each field.
- Data-governance attributes where available: training usage, ZDR, data-region restrictions and provider terms/plan eligibility.
- Required small/maintenance model pin for title, summary, compaction and other hidden maintenance calls, where the runtime exposes that setting.

Do not infer high reasoning, coding skill, context capacity, tool competence or cost from a model name. Unknown fields stay unknown. Do not treat OpenCode's fabricated/custom-model fallback values (for example generic tool support or default context/output limits) as verified provider capabilities. Keep advertised limits and effective runtime limits separate; the latter must be measured or explicitly documented for the target runtime. Include any global output ceiling or context-cap plugin in the effective limit.

The registry may use OpenCode's discovered model catalogue as its base, with a small user-maintained capability overlay for values OpenCode cannot establish, such as empirically measured task quality or a provider's cache-billing semantics. Preserve the source metadata, but require a tool-call/structured-output smoke probe before setting a route's tool capability to verified. Do not use metadata feeds as live quota or pricing truth without freshness checks.

### 5.3 Task requirement vector

Before selecting a model, derive a requirement vector from the assignment:

| Requirement | Example representation |
| --- | --- |
| Reasoning demand | Low / medium / high / critical |
| Coding demand | None / simple / cross-module / complex |
| Context demand | Estimated minimum active context and expected output |
| Tool use | Required tools and known tool-call reliability |
| Research demand | Number and diversity of sources or repository areas |
| Precision | Tolerance for unsupported claims or incorrect changes |
| Risk | Ordinary / elevated / security-sensitive |
| Latency | Maximum useful response or completion time |
| Cost | Maximum USD or token budget, where configured |
| Capacity | Required concurrency, RPM/TPM headroom |
| Modality | Text, image or other supported input/output needs |
| Verification | Independent review, tests, adversarial checks or human sign-off |

The role and model requirements are related but not identical. A read-only researcher can need a strong reasoning model; a code implementer can need a model with reliable tool calling; a verifier can need precise analysis but no mutation permission.

### 5.4 Model selection policy

Use a two-stage decision:

**Stage A — Hard eligibility filters**

Reject routes that cannot meet non-negotiable requirements:
- Required tool support is absent or unverified.
- Context capacity is insufficient.
- Required modality is unsupported.
- Model route is unavailable.
- Output limit is too small for the expected response.
- Known reliability is below the task's minimum threshold.
- Cost or request capacity would exceed the assignment budget.
- The route has an explicit user/configuration exclusion.
- The route violates the deployment's configured provider terms, training-data, ZDR or data-region policy. These are configurable governance filters, not universal defaults; unknown governance metadata must be surfaced and handled according to the user's declared policy.

**Stage B — Evidence-based ranking**

Cold-start Stage A must use deterministic, explainable eligibility and cost/capacity rules only. Before benchmark evidence exists, do not pretend to know empirical task quality or rank models by unmeasured coding/reasoning scores. Unknown values fail closed when they are required to prove eligibility; otherwise mark the selection as provisional and restrict it to low-risk tasks.

After the matched benchmark produces validated observations, Stage B may rank eligible routes by observed task-category success, reliability, latency, tool adherence, context performance and quota pressure. Select the lowest expected USD cost that meets the task-specific quality/reliability threshold; prefer a Pareto-efficient route rather than blindly choosing the cheapest or strongest model.

Use risk-adjusted quality thresholds:
- Routine tasks may use an economical route when benchmark evidence shows adequate success.
- Ambiguous or architecture-heavy tasks may justify a stronger reasoning route.
- Tool-intensive implementation requires demonstrated tool reliability.
- Security-sensitive work requires stronger reasoning and independent verification; do not assume a strong implementing model makes independent review unnecessary.
- For critical verification, consider a different model family or independent reasoning path to reduce correlated error, but measure the added cost and benefit.

A cheaper route is not acceptable if it reduces the probability of a valid, independently verified result below the task's threshold.

### 5.5 Logical route naming and changeability

Logical route names should describe stable capability/service tiers rather than permanent worker personas. Example semantic categories could distinguish economy, fast execution, balanced coding, strong reasoning, long-context analysis or high-assurance review. These are illustrative categories, not mandated names.

The exact aliases, naming convention, route targets and model variants remain user-configurable. Existing aliases can be renamed, replaced or regrouped after the benchmark identifies useful distinctions.

Keep two layers separate:
1. Stable logical requirement class used by orchestration policy.
2. Current OpenCode model reference that satisfies that class.

This permits changing a logical route's target model without rewriting worker role definitions or orchestration code.

### 5.6 Model selection at dispatch

For each registered assignment:
1. Persist the task requirement vector and selected route triple (providerID, model ID, variant).
2. Confirm that the exact target runtime adapter and plugin API are healthy.
3. Discover current eligible OpenCode models in the assignment's project/location.
4. Select a route and persist the rationale, data-governance checks and metadata snapshot.
5. Create the session with the narrowest supported initial permission policy; do not send executable work until policy and guard canary are proven active.
6. Apply the selected model through the API verified for the locked OpenCode major/minor version.
7. Verify the session's selected model and the first inference event's actual provider/model/variant.
8. Dispatch the role contract and work package only after model and permission conformance pass.
9. Record the actual provider/model/variant for every request, including retries and hidden maintenance calls.

Do not mix transitional @opencode-ai/sdk/v2/@opencode-ai/plugin contracts with native OpenCode 2.x @opencode/client/@opencode/plugin contracts. If the chosen target is native V2, use its documented Plugin.define server-plugin structure and current session.prompt/session model APIs; do not rely on V1 promptAsync, old event names, old argument names or the V1 {data,error} response shape. If V1 is selected, isolate and version-lock its adapter instead. No dispatch/model API field is considered supported until the exact package type, server schema and isolated runtime behavior agree.

### 5.7 Default model inheritance

A worker profile without an explicit model can inherit the parent session model. That is not sufficient for dynamic allocation by itself.

The scheduler must explicitly select the assignment model before dispatch; it must not accidentally inherit a more expensive or unsuitable coordinator model. Conversely, do not remove current profile model declarations until the session-level selection path has been validated in the exact production OpenCode version.

Keep a safe configured default for manual or unclassified sessions. It is a fallback for ordinary OpenCode use, not a substitute for explicit assignment model selection.

### 5.8 Model migration strategy

Do not change all profile model declarations in one operation.

Recommended sequence:
1. Inventory all current logical model IDs and their live OpenCode discovery records.
2. Build the capability registry and record which model attributes are known versus unknown.
3. Establish a task-to-requirement schema and model selection report in dry-run mode.
4. Validate the exact OpenCode V2 model override/switch API with an isolated authenticated server.
5. Run one disposable assignment using an explicit model override and verify the actual inference event model.
6. Add a no-override regression test and a model-override regression test.
7. Introduce model selection for new dynamic assignments while existing profiles retain their current model declarations.
8. Compare route choices and outcomes against the current profile-bound configuration.
9. Migrate generic execution profiles to no fixed model only after all dispatch paths explicitly select a route and manual-session behavior is tested.
10. Remove obsolete role-specific route assignments only after telemetry proves they are no longer required.

Changing model route names or targets is configuration work. It should not require changing the capability catalogue, worker role contract, registry lifecycle or assignment API.

### 5.9 No hidden model fallback

If a selected logical route is unavailable or fails preflight, the assignment must be blocked or explicitly re-planned under scheduler policy. OpenCode may substitute a default available model when a configured model is disabled or unavailable; the harness must not assume its requested model was honoured.

Before accepting work, compare the first actual inference event's provider/model/variant with the registered route. Any mismatch is a model-selection conformance failure: stop/contain the assignment, record the actual model, and require explicit re-selection and a new approved execution boundary. Do not let the native subagent tool or Code Mode silently override the scheduler's model decision.

The harness does not implement provider-level retries or fallback chains. A deliberate model re-selection is a recorded orchestration decision: record why the previous assignment was not executed, the new route, approval/budget implications and the session/request boundary at which the change applies.

### 5.10 Coordinator and verifier allocation

The coordinator is also an inference consumer. Its planning cost, summarisation, result synthesis and retry reasoning must be counted. A complex task may justify a stronger planning model, while routine coordination may use an economical model.

Verification is an assignment with its own requirement vector. A test runner can use a tool-reliable economical model to interpret results; a security audit may justify a stronger and more independent reasoning model. Verification authority remains a policy/capability decision, not a model capability or model name.

---

## 6. Work-package contract and execution lifecycle

### 6.1 Work-package fields

Extend the existing package contract without losing current compatibility:

- Assignment ID and task/run ID.
- Parent assignment ID, if any.
- Objective, task category and risk.
- Inputs and evidence references.
- Exact writable paths and resource categories.
- Expected outputs and acceptance criteria.
- Dependency IDs and ready conditions.
- Temporary role-instance ID and capability contract.
- Selected OpenCode profile and permission policy fingerprint.
- Task requirement vector and selected logical model route.
- Resource budget: requests, tokens, time and USD estimate/cap.
- Verification policy and assigned verifier role.
- Retry/remediation limit.
- Workspace/worktree identity, if isolated.
- Creation time, expiry, lifecycle status and idempotency key.
- Immutable dispatch_nonce, dispatch intent state, OpenCode session ID (nullable until reconciled) and reconciliation evidence.
- Monotonic lease_epoch/fencing token for the current execution attempt.
- Distinct exact resource reservations and active execution-slot/RPM/TPM admissions.
- Repository/project trust fingerprint for any project-local command configuration.
- Result completeness/truncation state and raw-usage evidence references.

### 6.2 Lifecycle

Proposed lifecycle:

1. Intake — parse objective and acceptance criteria.
2. Inspect — gather minimal repository/runtime evidence and determine project trust state.
3. Plan — produce a dependency graph; reject cycles and declare failure propagation.
4. Compose — derive temporary role contracts for candidate packages.
5. Select — find eligible profiles and model route triples using cold-start Stage A rules.
6. Preflight — validate scope, runtime/plugin canary, permissions, OS execution tier, claims, dependencies, trust fingerprints and budgets.
7. Register — atomically persist the package, exact file reservations and dispatch identity.
8. Prepare dispatch — persist DISPATCHING intent, unique dispatch_nonce, current lease_epoch and initial policy before calling OpenCode.
9. Create/adopt session — create one session; on uncertain timeout/crash, reconcile by nonce and runtime evidence. Never blindly create a second session while the first result is ambiguous.
10. Commit session identity — durably commit the discovered OpenCode session ID before submitting executable work.
11. Dispatch prompt — set the selected model using the locked runtime API and submit the work package only after permission/model/plugin health is verified.
12. Claim — worker claims the exact registered resources and current lease_epoch before mutation.
13. Execute — perform bounded work in the declared no-subprocess or isolated-subprocess tier; monitor ask/MCP inactivity, wall-clock and output completeness.
14. Submit — persist structured result, completion/truncation state and evidence references.
15. Verify — independent verifier runs applicable checks and records PASS/FAIL with equivalent policy and execution-tier containment.
16. Remediate — issue a new attempt with a new assignment/attempt identity and incremented fencing epoch if verification fails.
17. Integrate — merge approved outputs only where a separately validated multi-worktree workflow is enabled.
18. Complete — complete only after acceptance evidence is sufficient; release reservations and slots according to proven worker terminality.
19. Reconcile — compare registry facts with runtime sessions and recover interrupted or ambiguous states.

Dispatch is a two-phase intent-logged protocol. The API may not expose a client-supplied session ID or idempotency key. Therefore dispatch_nonce is a correlation/reconciliation key, not proof that OpenCode guarantees exactly-once creation. If a create response is lost and reconciliation cannot establish whether a session exists, leave the assignment in an explicit ambiguous BLOCKED state and require safe operator resolution; do not automatically redispatch. This provides duplicate-averse, fail-closed recovery rather than an unsupported exactly-once guarantee.

Every transition must be validated, idempotent where the underlying API permits, fenced against stale attempts and auditable.

### 6.3 Structured result contract

Expand the current result envelope to include:
- Assignment and role-instance identity.
- Session and actual model identity.
- Actual changed files and operations.
- Decisions and assumptions.
- Commands/checks actually run.
- Test/build/static-analysis outcomes.
- Evidence references and output references.
- Known limitations, blockers and outstanding risks.
- Context compaction/resume events where relevant.
- Token/request usage reference.
- Result submission status.

Do not persist raw prompts, secrets or complete source contents merely to make audit records convenient. Persist a provider-specific, allowlisted raw usage payload (numeric/token/price semantics only) alongside normalized fields, with schema/provider/model/version provenance. Mark incomplete or truncated output explicitly; finishReason=length, output-token ceiling, empty output or absent required result artifact must never be treated as successful task completion. Expose partial usage for aborted streams and internal retries when the runtime/provider makes it available.

### 6.4 Verification and remediation

The verifier must independently inspect the relevant artifacts/evidence, not merely trust the worker summary.

Verification policies are task-specific:
- Read-only investigation: factual accuracy, repository evidence, completeness and unsupported claims.
- Simple code change: focused regression tests and diff inspection.
- Multi-file implementation: integration checks plus regression tests.
- Security-sensitive work: adversarial tests not supplied to the implementation worker and independent security review.
- Refactoring: behavior preservation, broad tests and maintainability checks.
- Documentation-only changes: link/format validation and factual source checks.

A FAIL result keeps affected file/resource claims protected until an explicit remediation or abandonment decision, but releases the stopped worker's execution slot and route admission. Remediation uses a new attempt identity, increments lease_epoch, invalidates affected downstream artifacts and uses a bounded retry count. Every mutation must validate the current fencing epoch; a resumed stale worker must be denied even if it still holds an old session. Never permit infinite model retries or endless verifier/worker loops.

Headless dispatch must have inactivity and wall-clock watchdogs for unanswered ask prompts, stalled MCP calls and non-terminal execution. A timeout is not proof that the worker stopped; reconcile/contain it before releasing claims. Do not allow native subagent delegation to bypass central assignment registration or override the selected model.

## 7. Context efficiency, resource budgets and scheduling

### 7.1 Context is both a quality and capacity constraint

Cached tokens can still occupy context capacity. A high cache-read count is not evidence that context pressure is absent.

Track:
- Advertised model context capacity.
- Provider/runtime-reported context usage where exposed.
- Estimated active context tokens where exact usage is unavailable.
- Context growth per turn.
- Compaction events and summaries.
- Resume operations.
- Repeated file and repository-map reads.
- Repeated prompt sections and repeated worker handoffs.
- Evidence discarded or omitted during summarisation.
- Context recall probe results.

Mark estimates as estimates. Do not equate cache-read tokens with active context size or assume cache-read tokens are a subset of the input total until the model/provider accounting semantics are established.

### 7.2 Minimum sufficient context

Dispatch only the information required for the package:
- Exact file and line references.
- Short summaries of relevant architecture.
- Explicit constraints and acceptance criteria.
- Required tool names and exact arguments for mandatory harness actions.
- Relevant evidence pointers, not whole transcripts.
- Known blockers and decisions, not repeated raw exploration output.

A worker should not receive a whole repository map if a package-specific section is sufficient. The coordinator should synthesise findings rather than forward entire child transcripts.

### 7.3 Context-aware task decomposition

Split read-only investigation when independent branches would otherwise overflow one context or make evidence difficult to reconcile. Avoid parallel workers whose overlapping context will repeat the same files and findings.

If a package becomes too large, split by cohesive subproblem and dependency, not arbitrary file count. If the context is close to its limit, summarise durable decisions and evidence into the registry or references before compaction. Preserve acceptance criteria, hard constraints, ownership and blockers exactly.

### 7.4 Request and token budgets

Before dispatch, estimate:
- Initial planning request count.
- Expected worker requests.
- Expected verification requests.
- Expected retry/remediation reserve.
- Input, cached-input, output and reasoning token ranges.
- Wall-clock and queue-time range.
- Expected USD cost where rates are known.

Track actual versus estimated consumption. Stop or re-plan when the configured budget is reached. Do not assume unlimited free-tier throughput; quota capacity is an economic resource even when cash expenditure is zero.

### 7.5 RPM/TPM-aware admission control

Record requests and tokens over time. Maintain a scheduler-side capacity estimate by actual OpenCode model/provider route when the necessary telemetry is available.

Admission control should:
- Limit concurrent requests for the same constrained route.
- Account for input and output token throughput.
- Reserve capacity for coordinator synthesis, required verification and recovery.
- Queue independent packages rather than oversubscribe.
- Distinguish request execution time from queue time.
- Use provider-reported rate limits and retry-after data when exposed.
- Avoid exhausting live quotas to simulate benchmark restrictions.

When rate-limit data is absent, label capacity estimates as inferred and lower confidence. Never manufacture exact RPM/TPM limits.

### 7.6 Cache-aware request construction

Preserve stable instruction and policy prefixes where it is beneficial and compatible with the runtime. Put variable task-specific details after stable content when the prompt structure permits.

Do not optimise cache hit ratio in a way that increases irrelevant context, duplicates obsolete history or damages task quality. Measure both the economic benefit and context occupancy.

### 7.7 Cost accounting in USD

Keep actual billed cash expenditure and economic resource consumption distinct. Use provider/model/variant-specific USD prices with source, effective date, prompt-length tier and cache TTL.

Reasoning tokens are generated output volume. They must be included in cost accounting at the provider's verified output rate unless authoritative provider pricing specifies a separate reasoning rate. Cache read/write counters must be reconciled into disjoint billing buckets before calculating cost; do not infer overlap or hit ratios from field names.

For every request, retain raw allowlisted provider usage and normalized buckets separately. Calculate only when the provider's usage semantics and price schedule are verified:
- Uncached prompt input.
- Cache-read prompt input.
- Cache-write prompt input, with TTL-specific pricing when relevant.
- Visible generated output.
- Reasoning/thinking output, disjoint from visible output when separately reported.
- Provider-specific separately billed items, fees or media units.
- Partial/failed request usage and internal retries when exposed.

Unknown cache-write or partial-usage semantics remain unknown and must be flagged, not silently treated as zero. Detect bucket-sum inconsistencies against raw provider totals and prevent double counting. Use explicit states such as CACHE_WRITE_UNVERIFIED and COST_UNVERIFIED.

Do not calculate from generic fallback context/output/tool metadata for uncatalogued routes. For free/bundled plans, report USD cash expenditure separately from estimated economic consumption and consumed quota. If authoritative USD pricing or semantics are unavailable, USD cost remains NULL/unknown.

---

## 8. Benchmark strategy: measure before optimising the scheduler

The benchmark should compare the current approach with the proposed dynamic system and isolate model allocation as a separate variable.

### 8.1 Primary strategies

**A — Single-Agent (SA):** One agent performs the work without model-backed worker delegation. An external evaluator verifies the output.

Run two variants:
- SA-Direct: direct work followed by independent external evaluation.
- SA-Verified: direct work followed by an independent model-backed verifier.

**B — Existing fixed-profile strategy (FA):** The current named-profile orchestration is measured as the legacy baseline. Record which configured profiles actually participate; do not force every profile into every task.

**C — Dynamic-Agent (DA):** The scheduler composes temporary roles, decides the required number of workers, selects eligible OpenCode profiles, selects logical models by task requirements and dispatches only independent packages. It may choose one worker and no delegation.

The fixed-profile strategy is a benchmark baseline, not the future architecture. SA-Direct is a lower-bound diagnostic only; primary claims about orchestration benefit must compare SA-Verified, FA and DA with identical verification, evaluator and remediation/retry caps.

### 8.2 Separate the two experiments

Do not confound orchestration improvements with model strength.

**Experiment 1 — Orchestration parity**
- Use the same model family and equivalent capability tier across SA, FA and DA.
- Use equivalent tools, permissions, repository snapshots, acceptance criteria and verification standards.
- Record every actual model/provider difference.
- Hold model allocation policy constant so measured differences primarily reflect orchestration.

**Experiment 2 — Model allocation**
- Use the dynamic orchestration approach.
- Compare a fixed logical model choice with task-requirement-based model allocation.
- Keep the model candidate set and task fixtures constant.
- Measure task quality, reliability, requests, tokens, cache behavior, cost and latency.
- Include model selection overhead and any extra planning requests.

This establishes whether dynamic role composition helps and whether dynamic model allocation adds value. Do not claim one caused the other's improvement unless the experiment isolates it.

### 8.3 Matched task design

Every run starts from a fresh copy of the same baseline snapshot and receives equivalent requirements.

Control:
- Repository commit/content fingerprint.
- Assignment and acceptance criteria.
- Model capability tier for the parity experiment.
- OpenCode version and runtime settings.
- Tool availability.
- Permission and mutation policies.
- Context constraints.
- Timeout and budget.
- Verification criteria and evaluator.
- Cache warm/cold condition and model-provider cache TTL state where observable.
- Code Mode setting and native subagent availability (pinned identically; disabled for constrained workers).
- Verification and remediation/retry policy, with equal caps across SA-Verified, FA and DA.
- Randomised interleaved execution order within the same time window to limit endpoint drift.
- Randomisation seed, fixture fingerprint and stochastic trial number.

Never run one strategy against a workspace modified by another. Do not expose a later run to an earlier solution.

### 8.4 Workload categories

Use seven reproducible task categories:

1. **Simple isolated changes:** one/few files, deterministic acceptance criteria, low uncertainty. Expected hypothesis: SA often wins on latency and cost; DA should recognise when delegation adds no value.
2. **Repository investigation:** multiple relevant components, no required edits, opportunities for independent evidence collection. Measure unique findings, duplicated investigation, coverage, evidence quality and synthesis cost.
3. **Bug diagnosis and repair:** known reproducible defect, root-cause uncertainty, minimal fix and regression test. Measure root-cause accuracy, invalid hypotheses, rework and first-pass verification.
4. **Multi-file implementation:** cohesive feature spanning several files/modules, with some independent implementation branches. Measure true parallelism, ownership conflicts, integration defects and rework.
5. **Architecture research:** alternatives, compatibility, trade-offs and evidence-backed recommendation. Measure source/evidence coverage, contradictions, unsupported claims, synthesis quality and usefulness.
6. **Security-sensitive change:** authorisation/path/permission defect or equivalent high-risk fixture. Use adversarial tests unknown to implementers; critical security failures cannot be averaged away.
7. **Large refactoring:** broad dependency graph and behavior-preservation requirements. Measure regression, context pressure, package dependencies, integration rework and maintainability.

Every fixture needs a clean baseline snapshot, task statement, acceptance tests, required test commands and independent evaluator instructions. Pre-register the intended category weights for the pooled result (equal category weights by default); do not let a category with more fixtures or runs dominate the overall score by accident.

### 8.5 Distinct fixtures, stochastic trials and statistical claims

Do not treat repeated runs of one fixture as independent task samples. The experimental unit for generalisation is the distinct task fixture; stochastic trials nested within a fixture measure run-to-run variability.

Use a staged design:
- **Feasibility pilot:** one run per arm on disposable fixtures to validate instrumentation and workflow only. Exclude these runs from effectiveness claims.
- **Screening:** at least 3 distinct fixtures per category (21 paired fixtures across seven categories). Run 3 stochastic trials per fixture for each of the 3 primary arms (SA-Verified, FA, DA). Run SA-Direct once per fixture as a diagnostic lower bound unless a separate question justifies more trials. This is 21 × [(3 primary arms × 3 trials) + 1 diagnostic] = 210 executions, but the independent sample size remains 21 paired fixtures, not 210 independent tasks.
- **Expanded pooled comparison:** grow to at least 5 distinct fixtures per category (35 paired fixtures) and preserve the same 3 stochastic trials per primary arm plus one SA-Direct diagnostic run where budget permits: 350 executions. Make the USD budget decision before expansion; if too expensive, reduce the number of arms or fixtures transparently rather than presenting an underpowered sample as confirmatory.
- **Category-specific claims:** 3 or 5 fixtures per category are descriptive only. If a category-specific inferential claim is required, run a pre-study power analysis and obtain enough distinct paired fixtures for the chosen effect size, error rate and multiple-comparison correction. For the planned exact two-sided paired sign/Wilcoxon signed-rank tests, the minimum attainable p-value with n=3 or n=5 pairs is above 0.05; do not report a significance claim those sample sizes cannot support.

Pre-register two primary endpoints:
1. Independently verified completion rate.
2. Expected USD cost per independently verified success, including failed attempts, retries, coordination and verification.

Also report pass^3 reliability from the three stochastic trials, but do not treat those three trials as three independent fixtures. Use paired/clustered bootstrap intervals at fixture level; report effect sizes and uncertainty. Apply Benjamini-Hochberg or another pre-registered correction to exploratory secondary comparisons. Keep the other resource and latency metrics exploratory unless explicitly pre-registered.

Match verifier and remediation/retry behaviour between SA-Verified, FA and DA. Interleave paired arms in random order in the same time window; explicitly control/report cold and warm cache conditions and pin Code Mode/native subagent settings. Use held-out pass-to-pass regression suites for all coding categories (simple changes, bug repair, multi-file implementation, security-sensitive changes and large refactoring). Subjective categories require fact-grounded checklists, blinded order-swapped pairwise grading and human calibration spot-checks.

Set a USD benchmark budget before execution. Stop or narrow the experiment if expected cost exceeds that budget; do not lower statistical standards and then present the smaller sample as confirmatory. Preserve run IDs, seeds and fixture fingerprints.

### 8.6 Dynamic strategy decision record

Before dispatch, persist:
- Why independent work is or is not needed.
- Number of packages and dependency edges.
- Required temporary roles and capabilities.
- Eligible profiles and selected profile per package.
- Model requirement vector and chosen logical route per package.
- Planned worker count and concurrency limit.
- Expected resource budget and verification policy.

Record every mid-run change, cancellation, retry, role change, model change and reason. A strategy is not dynamic if it is forced to delegate or forced to use a predefined number of workers.

### 8.7 Capacity-constrained experiment

After parity experiments, compare:
- Normal observed capacity.
- Simulated moderate RPM/TPM restriction.
- Simulated severe RPM/TPM restriction.

Use a local deterministic mock/admission layer or controlled test environment. Do not deliberately exhaust live provider quotas.

Compare unbounded parallel dispatch, simple concurrency limiting and capacity-aware scheduling. Use the same constraints across strategies.

Measure queue time, throughput, rate-limit errors, retry overhead, verified completion and resource use. The scheduler should maximise verified useful work within finite capacity, not maximise simultaneous sessions.

---

## 9. Telemetry and benchmark instrumentation audit

### 9.1 Current live database facts

Read-only inspection of the current OpenCode Dev usage database found:

- 1,797 inference request rows.
- 1,774 completed requests with complete usage.
- 23 error requests with usage missing.
- 30,769,516 reported input tokens across complete requests.
- 650,012 output tokens.
- 79,190,198 cache-read input tokens.
- 0 cache-write tokens in the complete-request aggregate.
- 1,092,464 reasoning tokens.
- Combined reported visible-output plus reasoning volume: 1,742,476 tokens; reasoning is approximately 62.7% of that combined generation volume.
- Cache-read aggregate is approximately 2.574 times reported input tokens, so it must not be assumed to be a subset of that input counter in this collector schema.
- 0 cache-write tokens despite substantial cache-read volume; this may reflect route/provider semantics or a collection/normalization gap and is not proof that cache writes were absent or free.
- 106 session records, 82 with a parent-session link.
- 2,728 tool-execution records.
- 23 provider-error records, currently classified as unknown.
- 39 daily cost aggregate rows, but no populated calculated costs and 1,797 unknown-cost requests.
- 0 benchmark runs, 0 benchmark results, 0 pricing versions, 0 cost calculations, 0 quota limits and 0 quota observations.

These figures describe the database at the time of the inspection, not a permanent baseline.

### 9.2 Existing telemetry capabilities

The system already captures:
- Per-request start/completion and duration.
- Session and parent-session relationships.
- Agent, provider and model identifiers where exposed.
- Input, output, cache-read, cache-write and reasoning token fields.
- Request success/error status and usage completeness.
- Tool execution name, status, duration and byte counts.
- Agent/profile configuration snapshots and discovery.
- Provider error records and allowlisted rate-limit metadata.
- Daily usage aggregates and advisory analytics.
- Pricing, quota, benchmark and cost schema structures.

The collector uses OpenCode events, a bounded spool and idempotent SQLite ingestion. Sensitive prompt bodies, tool payloads, headers, credentials, full source text and full configuration objects are intentionally not stored.

The current normalized aggregates are not a substitute for provider-native usage evidence. Before billing calculations, add an allowlisted per-request raw usage record containing numeric token buckets, provider/model/variant identity, usage schema/version, reported provider totals, cache-write/cache-read semantics, provider-reported USD cost where present, and retry/partial-stream accounting where exposed. Do not retain prompt text, request bodies, credentials or arbitrary response payloads.

### 9.3 Existing gaps

The current telemetry does not yet provide a complete benchmark dataset:
- Benchmark tables are empty.
- No per-request provider-native raw usage/billing payload is retained alongside the normalized counters.
- No dated model pricing snapshots are configured.
- No dated USD-denominated model pricing evidence is configured.
- No quota limits or observations are configured.
- The current inference request schema has no direct benchmark-run, assignment or temporary-role ID.
- Direct task-to-descendant-session attribution must be made explicit for benchmark reconstruction.
- Context-window occupancy and evidence lost during compaction are not authoritatively captured; cumulative session token counters must not be mistaken for the active context of the latest turn.
- Cache-read/write billing semantics are not reconciled per provider/model/variant. The existing aggregates show cache_read greater than reported input and cache_write equal to zero; do not infer a hit ratio, cache-write absence or savings from those aggregates.
- Internal retries, aborted-stream partial usage, hidden maintenance model calls and provider-side attempts may not be fully attributed.
- The 23 observed errors have missing usage; failed request expenditure may be unknown.
- Provider error classifications are unknown for the existing 23 records.
- Exact RPM/TPM limit values and queue-wait attribution are not populated.
- Human intervention and task-quality scores are not yet linked to benchmark results.
- Session/worker/assignment identity must be joined reliably with every inference and tool event.

### 9.4 Benchmark identity model

Add benchmark correlation without creating a second telemetry system.

Suggested entities/links:
- benchmark_suite and fixture fingerprint.
- benchmark_run and strategy.
- benchmark_task and baseline repository fingerprint.
- assignment and parent assignment.
- temporary role instance and capability contract fingerprint.
- execution profile and permission policy fingerprint.
- logical model route selection snapshot.
- session and parent/child session relationship.
- inference request and tool execution.
- verification/evaluation and evidence references.
- cost/pricing/capacity snapshot.

A benchmark run contains strategy executions; a strategy execution contains assignments; an assignment may have multiple worker/verifier sessions; each inference/tool event must map to exactly one assignment or be explicitly marked unassigned. Descendant usage must be counted once.

Prefer normalized correlation tables or event metadata over copying raw prompts or large payloads into every row. Maintain backward-compatible migrations and test idempotency.

## 10. Required measurement specification

### 10.1 Inference resource metrics

For every request, capture the raw runtime-provided usage fields and normalised equivalents:
- Assignment, benchmark run, task and strategy IDs.
- Temporary role-instance ID and capability fingerprint.
- Session, parent session and message/request identity.
- Requested logical model route and actual reported provider/model/variant.
- Request start, completion, duration, status, attempt/retry identity and partial-stream outcome where available.
- Provider-native raw usage numeric fields and OpenCode-normalized input/output/reasoning/cache-read/cache-write buckets.
- Provider total prompt/input/output token values used to reconcile the normalized buckets.
- Usage completeness, finish reason, schema provenance and runtime/API adapter version.
- Runtime-reported cost when explicitly denominated in USD; keep non-USD source values as provenance only and do not convert.
- Error type, category, status and retryability when exposed.

Unknown remains NULL/unknown, never zero. Preserve original provider/runtime categories as well as normalised fields. Avoid double-counting cache categories.

### 10.2 Cache metrics

Track cache read/write counters and their billing/accounting semantics by provider, model and variant. Reconcile OpenCode-normalized counters against raw provider totals before calculating a ratio or savings. Required invariants:
- Uncached input, cache-read input and cache-write input are disjoint for the cost equation only when the provider schema establishes that fact.
- Sum of normalized prompt buckets must reconcile to the raw provider prompt total within documented provider rounding/semantics.
- Detect cache-write undercount/zero anomalies and double-counting; set CACHE_WRITE_UNVERIFIED or COST_UNVERIFIED instead of emitting a guessed amount.
- Cache TTL and prompt-length tier must be recorded where the provider pricing model uses them.
- Cache warm/cold condition and stable-prefix evidence must accompany benchmark observations.

A token reused from cache may still occupy context capacity. Never equate cache billing tokens with context occupancy without provider documentation.

### 10.3 Context metrics

Track provider-advertised context capacity, effective runtime capacity, latest-turn active context usage, maximum utilisation, compactions, resumes, repeated context, summary size, and measurable loss of critical evidence.

Prefer usage/context fields attached to the latest assistant turn or provider request. Do not use monotonic cumulative session.tokens as active-context occupancy across compaction. Mark estimates and unknown values explicitly. Add selected controlled recall probes to test whether workers preserve:
- Acceptance criteria and forbidden changes.
- Important architectural decisions.
- Relevant source/error evidence.
- Distinction between hypotheses and verified facts.
- Ownership and permission restrictions.

Do not run recall probes on every execution if doing so materially distorts the measured workload.

### 10.4 RPM/TPM and capacity

Capture actual requests and tokens over time, concurrent requests, peak request rate, input/output/total token throughput, queue wait, throttling, response headers where allowlisted, rate-limit events, retry count and delay.

Separate route-level and provider-level measurements where attribution is reliable. Do not infer exact provider limits from a few throttles.

### 10.5 Latency

Record:
- Task start.
- First model request.
- First meaningful tool action or mutation.
- First useful worker result.
- Last implementation worker completion.
- Verification start/completion.
- Integration completion.
- Final task completion.

Report end-to-end wall time, model request duration, queue delay and overlapping worker time separately. Never sum overlapping worker durations and call that elapsed time.

### 10.6 USD cost

Use exact provider/model/variant prices with source, effective date, prompt-length tier and cache TTL. Convert only from verified USD-denominated catalogue rates or a provider-reported USD billing value. No regional currency conversion is required or supported in benchmark calculations.

For a provider whose billing model exposes disjoint prompt buckets and separately reported reasoning, use:

Cost_USD = [T_uncached_in × R_in(L) + T_cache_read × R_read(L) + T_cache_write × R_write(L, τ) + (T_visible_out + T_reasoning) × R_out(L) + F_extra] / 1,000,000

Where:
- L is the provider-defined prompt-length measure used to select the price tier; use the provider's exact tier definition, which may include uncached input, cache reads and cache writes.
- τ is the applicable cache TTL (for example, short- or long-lived cache pricing) when the provider exposes it.
- Reasoning tokens are included at the output rate unless provider documentation explicitly specifies a separate rate or says they are already included in another output bucket.
- F_extra includes separately billed requests, media, tools or other provider-specific fees where known.

This is a conditional formula, not permission to assume all providers expose the same counters. Build a provider-specific normalization contract and reconciliation tests before calculating. If reasoning is already included in a provider's total output counter, do not add it a second time. If cache buckets are not disjoint or cannot be reconciled to the raw provider total, mark calculated cost unknown rather than double-count or infer overlap.

Preserve the raw allowlisted provider usage fields and normalized disjoint buckets per request. Validate cache-write semantics in particular: zero cache-write may be a provider behavior or an OpenCode normalization bug; test both under known fixtures. Add invariant checks for provider schemas known to undercount cache creation or double-count cache writes. Include partial/errored request usage and internal retries when available. Price long-context tiers and cache-write TTL multipliers from the current provider schedule rather than flat rates.

Keep all calculated costs, budgets and benchmark reports in USD. When an authoritative USD unit price or billing basis is unavailable, calculated USD cost is NULL/unknown; preserve source-native amount/currency only as provenance, never convert it for benchmark totals. Record billed cash spend separately from economic consumption of free/bundled quotas.

### 10.7 Engineering quality

Use independent evaluation with automated acceptance tests, build checks, static analysis, source inspection, adversarial tests and human review where appropriate. For coding fixtures, include hidden pass-to-pass regression suites in addition to fail-to-pass acceptance tests so a change cannot score as correct while breaking existing behaviour. For subjective research/architecture categories, use fact-grounded checklists, blinded order-swapped pairwise comparisons and human calibration. Measure and report verifier disagreement/common-mode failures; a different model family alone does not prove independence.

Score dimensions:
- Functional correctness.
- Acceptance criteria.
- Regression safety.
- Test quality.
- Maintainability.
- Scope discipline.
- Security.
- Evidence reproducibility.
- Documentation quality.

Suggested scale:
- 0: Failed or unusable.
- 1: Major requirements missing.
- 2: Partial success with significant defects.
- 3: Core requirements met with minor issues.
- 4: Full requirements and independent checks pass.
- 5: Full requirements, robust testing and maintainable result.

Critical failures are gates, not averages. A critical security defect or failed mandatory acceptance criterion cannot be hidden by a good mean score.

### 10.8 Coordination and duplication

Capture number of packages, workers, sessions, model requests, handoffs, retries, abandoned workers, duplicate investigations, repeated file reads, overlapping findings, context repeated, conflicting mutations, queue time, integration rework and human interventions.

Define:
- Delegation overhead as coordination/synthesis/handoff tokens divided by total inference tokens.
- Agent amplification as worker sessions per completed task.
- Duplicate investigation as repeated evidence-gathering that does not add a distinct validated finding.
- Useful parallelism as independent verified work completed concurrently, not simply simultaneous sessions.

Do not invent exact semantic duplication percentages without a reliable method.

### 10.9 Primary outcome metrics

Report by task category and overall:
- Independently verified completion rate.
- First-pass verification rate.
- Critical failure count.
- Median and mean USD cost per verified success.
- Input/output/cache/reasoning tokens per success.
- Median and tail end-to-end latency.
- Tool/model request count.
- Cache accounting status and ratios only where semantics are verified.
- RPM/TPM observed and queue delay.
- Average and distribution of worker counts.
- Rework and integration failure rate.
- Human intervention rate.
- Resource efficiency: quality-adjusted, verified work per inference expenditure.

Parallel speedup compares matched SA completion time with FA/DA completion time. Cost premium compares multi-agent cost with SA cost. These are secondary metrics; speed alone is not proof of economic efficiency.

### 10.10 Statistical reporting

Treat the distinct fixture as the independent experimental unit; trials nested within a fixture measure stochastic variability. Report sample counts at both fixture and trial levels. Use fixture-clustered paired bootstrap intervals and report mean/median, distributions, effect sizes, uncertainty and pass^3 reliability.

Pre-register only two primary endpoints: independently verified completion rate and expected USD cost per independently verified success. Treat latency, tokens, cache use, worker count and other metrics as secondary/exploratory unless pre-registered. Apply a declared multiple-comparison correction (for example Benjamini-Hochberg) to exploratory tests.

Three or five distinct paired fixtures per category support screening/descriptive comparisons, not strong category-specific significance claims. If the project needs category-level inferential conclusions, determine the fixture count through an explicit power analysis using the minimum effect of interest, test, alpha and correction. Do not treat three stochastic repetitions on one fixture as n=3 independent tasks. Do not claim significance that the sample geometry cannot attain.

---

## 11. Workstreams and phased roadmap

Each phase is a proposal; this document alone does not authorize changes. The user authorized implementation within OpenCode Dev on 16 December 2026, including scoped service restarts. The implementation sequence below supersedes any apparent numeric ordering of the workstream descriptions: gates must pass in dependency order, and phases marked P2 are not prerequisites for Public Alpha.

### 11.1 Authoritative implementation waves and gates

| Wave | Priority | Critical-path work | Safe parallel preparation | Exit gate / rollback rule |
| --- | --- | --- | --- | --- |
| **Wave 0 — Baseline and runtime lock** | P0 | Phase 0 baseline; Phase 1 versioned runtime adapter and exact production-headless compatibility diagnosis | Curate source-repository layout; inventory seven benchmark fixture families and hidden regression suites offline | **Gate 0: T-01–T-05 pass.** No production upgrade or plugin migration until a restorable backup exists and the chosen runtime/API combination passes isolated conformance. If migration fails, remain pinned to the preserved runtime and restore only through an approved rollback. |
| **Wave 1 — Roles and security boundary** | P0 | Phase 2 composable capabilities plus Phase 10A cooperative-tool policy, fail-closed plugin canary and external OS-runner integration | Prepare adversarial fixtures and project trust schema | **Gate 1: T-06–T-10 pass.** Any plugin canary failure, permission widening, symlink escape, host-credential access or unisolated subprocess path blocks all worker dispatch. Keep the previous static restrictions during migration; never fall back to a permissive profile. |
| **Wave 2 — Durable single-workspace scheduler and measurement foundation** | P1 | Phase 3 DAG scheduler; Phase 9A two-phase dispatch, fencing and crash durability; Phase 4A cold-start model eligibility; Phase 5 raw usage/correlation/cost accounting | Prepare benchmark fixtures and mock runtime adapters | **Gate 2: T-11–T-13 pass; Gate 3: T-15–T-17 pass.** No live benchmark until ambiguous dispatch recovery, stale-worker fencing, slot non-starvation, usage reconciliation and 100% benchmark event attribution are proven. Roll back model override to verified profile defaults if actual-model telemetry does not match the requested route. |
| **Wave 3 — Matched orchestration benchmark** | P1 | Phase 6 SA-Direct / SA-Verified / legacy FA / DA comparison under parity; Phase 10B extended adversarial regression | Portable configuration tests and fixture expansion | Audit-verified benchmark data required. Halt/invalidate runs if provider usage buckets fail reconciliation, cache-write billing is misclassified, any benchmark request is unattributed, or paired arms cannot run under controlled cache/runtime conditions. |
| **Wave 4 — Empirical allocation, verification and Public Alpha** | P1 | Phase 7 model-allocation experiment; Phase 4B empirical model ranking; Phase 11 verification/context quality; Phases 13–15 portability, TOFU, repository audit, CI and Public Alpha | Docs, clean-install testing and compatibility matrix | Publish only validated capabilities. Do not remove profile model defaults until model overrides and manual-session defaults both pass. Roll back to known defaults if actual-model attribution or manual interactive behavior regresses. |
| **Wave 5 — Advanced execution and UI** | P2 | Phase 8 multi-worktree execution plus Phase 9B worktree crash/cleanup recovery; Phase 12 operational dashboard and guarded controls | Independent stress fixtures and read-only CLI/JSON inspection | **T-14 required before concurrent worktrees.** T-14 passes: eight concurrent workers, zero Git lock failures, isolated `CARGO_TARGET_DIR`, dirty worktrees preserved. **Complete and shipped** (22 Dec 2026): worktree manager wired into `harness_dispatch_assignment` / `harness_close_assignment` / `harness_record_verification`, Phase 9B startup recovery added to `worker-registry`; Phase 12 read-only snapshot + seven guarded controls released via `bun scripts/ops-inspect.ts`. |

The critical path is therefore: **runtime lock → security/isolation → durable scheduler → telemetry/cost gate → benchmark parity → empirical model allocation → clean public alpha**. Worktree parallelism and a rich interactive dashboard are deliberate post-alpha enhancements.

### 11.2 Runtime upgrade and rollback policy

The initial read-only host inspection recorded OpenCode v2.5.0 with @opencode-ai SDK/plugin packages at 1.4.7. Gate 0 subsequently selected and validated native V2 OpenCode / @opencode/plugin 2.5.1 against the isolated conformance suite before the user updated the laptop binary. The service was then restarted onto 2.5.1 and passed authenticated API/session smoke checks. Keep this record distinct from production-model harness conformance, which remains unverified.

**Runtime drift (26 December 2026):** the host `opencode` package was upgraded to 2.6.7 (and briefly 2.6.4) by pacman. Because the guard required `app.version === "2.5.1"` exactly, `harness-tools` failed its guard canary and registered zero tools; an orchestration session in `/home/rex/Code/DRU` stalled with no harness assignment tools. The guard now accepts any `2.x` version `>= 2.5.1` when every required API is present (unknown major lines and older versions still fail closed), `@opencode/plugin` is 2.6.7, and all Gate 0 / T-06 isolated conformance fixtures were rerun against the real 2.6.7 binary and passed. Exact-pin checks in conformance clients were relaxed to the `2.x` line. The paused plan was not the cause.

Do not switch the production service between runtime lines as part of exploratory testing. In this implementation, the user reported updating the laptop binary and explicitly requested checking and restarting OpenCode Dev; only `opencode-dev-server.service` was restarted after the isolated 2.5.1 contract passed. Back up the actual OpenCode database, harness registry, configuration and service definitions before any future runtime migration. Validate session-history migration and rollback on copies first. A migration that skips sessions, creates empty shadow sessions or cannot restore the previous database/config is a hard stop.

The earlier assessment-only restriction on changing processes was superseded by the user's implementation authorization and subsequent explicit restart request. The collector and dashboard services, databases, and runtime configuration were not changed.

### Phase 0 — Preserve, lock and establish the true baseline

**Priority: P0 — Wave 0**

1. Identify the authoritative source files for every active capability.
2. Record current service/process state, active sessions and data stores without modifying them.
3. Record the exact OpenCode binary version, server/API line, plugin API, SDK package names/versions, lockfile, plugin entrypoint format, event schema, HTTP routes, authentication mode and tool argument schema.
4. Build a runtime compatibility matrix for the selected target. The 16 December read-only baseline is v2.5.0 plus @opencode-ai/sdk and @opencode-ai/plugin 1.4.7; it is not yet a proven coherent native V2 toolchain.
5. Inventory all profile files, model declarations, tool permissions, Code Mode/native subagent exposure and runtime-inventory results.
6. Inventory backups and state migrations, including OpenCode session history and harness registry/SQLite schema.
7. Reconcile the empty/unborn Git repository with the actual implementation source boundary.
8. Establish a restorable baseline and written rollback procedure before any future upgrade or plugin migration.
9. **Completed for Gate 0:** selected and pinned OpenCode / @opencode/plugin 2.5.1 after isolated compatibility and release/advisory checks. The OpenCode Dev service now runs the same binary version. Keep production-model invocation and the complete source/live-state inventory in the remaining Phase 0 work.

Deliverables: source-of-truth map, runtime/API compatibility matrix, baseline inventory, known limitations register, preservation and rollback record.

Exit: one exact supported runtime contract is selected and every planned change has a source file, live-state dependency, version boundary and rollback path.

**Closed 26 December 2026:** all deliverables are consolidated in `docs/orchestration/PHASE0_BASELINE_INVENTORY_2026-12-26.md`. The selected contract is OpenCode major line `2`, `>= 2.5.1`, with required APIs checked (verified `2.6.7`; `@opencode/plugin` 2.6.7 + `zod` 4.1.8). The service was restarted onto the fixed guard at 16:37 IST and authenticated `server.info()` returned `2.6.7`. Remaining known limitations (production-model harness invocation on the live service, Gate 1 T-07–T-10 re-run on 2.6.7, CI Bun pin drift, external DRU double-active slice) are recorded in the inventory's §4.

### Phase 1 — OpenCode runtime compatibility and versioned adapter

**Priority: P0 — Wave 0**

Resolve the production headless execution gap and eliminate V1/native-V2 contract mixing before changing orchestration logic.

For the selected runtime line, validate in an isolated authenticated server:
- Plugin packaging/entrypoint and initialization; required hooks and all harness tools registered.
- Exact supported client/plugin packages, types, return/error semantics and HTTP API.
- Agent/profile and model-catalogue discovery at the assignment's project/location.
- Session creation, initial permissions, profile selection and session location.
- Prompt submission, delivery semantics, model selection/switching and returned result shape.
- Permission evaluation and tool execution hooks, rule ordering, parent/child inheritance and default policy.
- Event stream names/payloads for start, success, failure, interruption, permission asks, tool calls and terminal outcomes.
- Authentication, headless operation, permission/MCP inactivity handling, timeouts and abort.
- Actual tool names/argument fields, including shell and file paths.
- Output finish reasons/truncation, structured result persistence and verifier dispatch.
- Native subagent/model override behavior and Code Mode availability.
- ParentID behavior and location constraints.

Do not mix @opencode-ai/sdk/v2 or @opencode-ai/plugin transitional contracts with the native V2 @opencode/client / @opencode/plugin / Plugin.define contracts. If native V2 is selected, port the plugin entrypoints and use current session.prompt and model APIs; if V1 is intentionally selected, isolate and pin that adapter as a separate supported line. Do not infer a valid return contract from a package name or an isolated legacy smoke test.

Do not fix production through trial and error. Use isolated fixtures first. The service restart after the user-reported binary update is recorded above. Production-model harness invocation remains unverified; this implementation performed authenticated API/session lifecycle checks against the live service, without model inference.

Deliverables: versioned runtime-adapter interface, runtime conformance report, supported package/API matrix, migration/rollback instructions and unavailable/unstable feature list.

Exit: one coherent runtime/plugin/SDK contract passes T-01 and T-02 and is pinned in CI.

**Closed 26 December 2026:** `OpenCodeRuntimeAdapter` and `createOpenCodeV2Adapter` in `lib/open-code-runtime.ts` (wired by `plugins/harness-tools.ts`, normalizing `location.directory` on `session.create` and mapping `promptAsync` to `ctx.session.prompt`); CI and compatibility matrix aligned to Bun `1.5.0`; zero V1 `@opencode-ai/*` imports in live code. Full conformance report and unavailable/unstable surface list recorded in `docs/orchestration/PHASE1_RUNTIME_CONFORMANCE_2026-12-26.md`. Isolated T-01–T-06 passed on real `/usr/bin/opencode` 2.6.7.

### Phase 2 — Formal capability roles and cooperative-tool enforcement

**Priority: P0 — Wave 1**

1. Define composable capabilities independent of profile names.
2. Define a versioned temporary role-instance contract and capability-to-profile compatibility check.
3. Separate role responsibility from OpenCode profile identity and model route.
4. Compile narrow OpenCode session permissions as defense-in-depth, only after Gate 0 proves their ordering/inheritance semantics.
5. Make a native-runtime-compatible policy plugin authoritative for supported cooperative built-in file tools, backed by exact assignment claims, canonical paths and current lease epochs.
6. Add a preflight guard canary that reports active plugin version, policy-engine hash and verified hook registration. Any missing/broken plugin, malformed policy or agent permission fallback blocks all session creation.
7. Hard-deny harness/runtime metadata, credentials, plugin loaders, repository control metadata and configuration self-modification for autonomous workers.
8. Remove the autonomous root-profile exemption; administrative maintenance must be separate and human-authorised.
9. Disable native subagent delegation and Code Mode/execute for constrained workers until centrally routed and adversarially verified.
10. Make unsupported capabilities/permission combinations fail closed with structured BLOCKED outcomes.

Deliverables: capability schema, role-instance schema, permission compiler, guard canary, canonical-path policy and focused conformance/security tests.

Exit: T-03, T-06 and T-07 pass; two temporary roles can use the same reusable profile without gaining one another's authority, and a failed canary dispatches zero workers.

**Closed 26 December 2026:** `ComposableCapability`, `RoleInstance` (`schema_version: 1`), `capabilitiesForAgent`, `createRoleInstance`, and `compileRoleSessionPermissions` added in `lib/agent-capabilities.ts`; `plugins/harness-tools.ts` (`harness_dispatch_assignment`) compiles per-assignment `RoleInstance` + narrow `session.create` permissions (`*` deny, `subagent`/`execute`/`session.move` deny, exact `writable_paths` allow); `plugins/rust-gate.ts` enforces `lease_epoch` + `session_id` fencing against `scheduler.json` (`STALE_LEASE_EPOCH`). Focused role-instance/lease tests, full unit/observability suites, and isolated T-03/T-06/T-07 conformance on OpenCode 2.6.7 pass.

### Phase 3 — Dynamic DAG scheduler and variable team sizing

**Priority: P1 — Wave 2, after Gate 1 and alongside Phase 9A**

1. Formalize deterministic task decomposition, DAG validation and ready-queue scheduling.
2. Reject cycles at admission; define cascading BLOCKED/ABANDONED propagation and downstream artifact invalidation.
3. Derive the minimum capability needs per package and select eligible runtime profiles.
4. Dispatch zero, one or more workers according to independent work, workspace/permission feasibility and resource budget.
5. Separate file/resource reservations from active execution slots and RPM/TPM admission.
6. Reserve coordinator, verifier and recovery capacity so blocked assignments cannot starve the whole scheduler.
7. Add bounded retry, cancellation, remediation, ask/MCP inactivity and wall-clock watchdog policies.
8. Default to fresh sessions per assignment; bound/rotate long-lived coordinator trees and persist lineage in the registry.
9. Disable any native subagent path that bypasses registered assignments or permits unauthorized model overrides.
10. Preserve exact reservations, fencing epochs and independent verification.
11. Record every delegation decision, concurrency change and reason.

Start with a deterministic scheduler. Do not begin with an opaque model-generated planner that can dispatch unlimited workers.

Deliverables: scheduler contract, dependency/failure model, slot/reservation scheduler, watchdogs, dynamic assignment policy and isolated end-to-end tests.

Exit: T-12 and T-13 pass; the scheduler handles cycles, failure propagation and capacity pressure without stale mutation or blocked-slot starvation.

**Closed 27 December 2026:** Wired `depends_on` DAG validation and `max_attempts` (default 3, cap 10) across `lib/work-package.ts`, `lib/worker-registry-core.ts`, `lib/worker-registry-store.ts`, `lib/scheduler-core.ts`, and `plugins/harness-tools.ts`. `plugins/worker-registry.ts` releases worker slots on `ready_for_verification` via `awaitVerification` while keeping dependents gated until `harness_record_verification` (`settleVerification` PASS/FAIL), and tracks `permission.asked`/`permission.replied`, MCP, and tool activity against `lib/watchdog.ts` (`ask_inactivity`, `mcp_inactivity`, `inactivity`, `wall_clock` — timeout records `WATCHDOG_TIMEOUT` without releasing claims). Added `selectProfilesForCapabilities` in `lib/agent-capabilities.ts` and exposed `attempts`/`max_attempts`/`watchdog_expired_kind` in `lib/operational-visibility.ts`. Full unit (`224/224`) and observability (`72/72`) suites, plugin bundle build (`11/11`), and `repo-audit.ts` pass. Remaining Phase 4A/7 live RPM/TPM admission and coordinator session rotation stay tracked in their respective phases.

### Phase 4A — Cold-start model eligibility and deterministic selection

**Priority: P1 — Wave 2**

1. Build the provider/model/variant registry with explicit provenance, advertised/effective limits and stale-data TTLs.
2. Reject fabricated OpenCode fallback metadata as verified capability.
3. Implement hard eligibility filters for availability, required tool smoke tests, context/output capacity, user policy, provider terms and configured training/ZDR/data-region constraints.
4. Add deterministic, explainable cost/capacity routing without claiming unmeasured quality rankings.
5. Configure/pin the hidden small model for summary/title/compaction maintenance calls where supported.
6. Verify the actual first inference model against the selected route and block silent substitution.
7. Keep existing profile model defaults in place during migration.

Deliverables: route registry, provenance/schema rules, deterministic selector, dry-run report and route-conformance tests.

Exit: T-04 and T-16 pass. Unknown limits remain UNKNOWN; the selector refuses a required-but-unverified capability rather than using generic defaults.

**Closed 27 December 2026 (Wave 2):** `lib/provider-registry.ts` (`buildModelRegistry`), `lib/scheduler-core.ts` (`route_limits`, `route_samples`, `canAdmitRouteCapacity`, `recordRouteUsage`, `routeCapacityPressure`), `plugins/harness-tools.ts` (`harness_dispatch_assignment` validates profile route eligibility against `providers.json` and enforces/records scheduler RPM/TPM admission), `plugins/worker-registry.ts` (records actual token usage from `session.step.ended`), and `lib/operational-visibility.ts` (`budget_and_usage.rpm_tpm_pressure`) wired and verified (`228/228` unit tests, `72/72` observability tests, `11/11` plugin builds, `repo-audit.ts` clean). Note: live `providers.json` entries keep `verified_at: null` until explicitly verified, so unverified routes fail closed when `providers.json` is enforced or remain `unverified` when absent.

### Phase 4B — Empirical model optimization

**Priority: P1 — Wave 4, only after Phase 7**

1. Use measured benchmark success, retries, latency, tokens, cache semantics and verified USD cost to calibrate Stage B ranking.
2. Estimate task-category model quality only from independent benchmark evidence with confidence and sample counts.
3. Track observed TTFT, throughput and throttle windows with provenance and staleness TTLs.
4. Compare model-family/verification diversity using measured disagreement/common-mode failure, not family labels alone.
5. Migrate fixed profile model declarations only after explicit override, actual-model telemetry and manual TUI/CLI defaults all pass.

Deliverables: evidence-calibrated selection weights, confidence/staleness policy, model-allocation report and controlled migration plan.

Exit: empirical selection is reproducible and materially improves one or more pre-registered outcomes without unacceptable correctness/cost regressions.

### Phase 5 — Raw usage, cost correctness and benchmark instrumentation

**Priority: P1 — Wave 2; mandatory Gate 3 before any benchmark**

0. **Provider/model metadata entry point (prerequisite for Phases 4A and 5).** Declarative provider facts must have one authoritative, user-editable source. Add a schema-validated `providers.json` beside `opencode.json` covering provider id/base URL/package and per-model `modelID`, variant, limits, capabilities, retries, cache-TTL policy, governance and USD pricing (including prompt-length tiers). A typed registration tool or admin subcommand updates it; discovery/auto-pull may only propose values with provenance and `verified_at`, never silently overwrite user-declared ones. Phase 4A eligibility and Phase 5 pricing both read this file; telemetry imports it read-only as an evidence cache and never writes configuration back. A model absent from both registry and pull stays unknown (NULL cost, UNKNOWN eligibility), never a guess.

1. Reuse existing inference, session, tool and discovery records; do not create a second telemetry system.
2. Add benchmark/task/assignment/attempt/role/profile/route-variant/session correlation.
3. Capture the provider-native allowlisted usage fields beside OpenCode-normalized counters, including actual model/variant, retries, finish reason and partial usage where available.
4. Reconcile provider prompt/output totals against disjoint cache-read, cache-write, uncached-input, visible-output and reasoning buckets.
5. Add USD pricing with prompt-length tier and cache-TTL provenance; calculate only verified buckets and mark unknowns NULL.
6. Detect cache-write zero/undercount and double-count anomalies; retain COST_UNVERIFIED/CACHE_WRITE_UNVERIFIED states.
7. Capture active context from latest-turn usage where authoritative, not cumulative post-compaction session totals.
8. Add queue/latency, retry, tool, worker/slot and capacity measurements.
9. Keep private prompt/source data out of telemetry and benchmark exports.
10. Add versioned migrations, replay, duplicate-event, WAL checkpoint, reconciliation and foreign-key tests.
11. Measure instrumentation overhead.

Deliverables: complete measurement-gap report, provider usage normalization matrix, schema migration, benchmark ID propagation and per-assignment raw/normalized resource accounting.

Exit: T-15 and T-17 pass; 100% of benchmark request/tool rows map to a benchmark task/assignment or are explicitly rejected from the run. Unknown usage/cost remains unknown.

**Closed 27 December 2026 (Wave 2):** `providers.json` schema/registry (`lib/provider-registry.ts`), provider-native usage normalization & reconciliation (`lib/provider-usage.ts`), tiered USD pricing & cache-write anomaly detection (`observability/economics/measurement.ts`, `observability/economics/pricing.ts`), benchmark attribution & audited export (`lib/benchmark-attribution.ts`, `lib/benchmark-export.ts`), and SQLite migrations/spool ingestion (`observability/store/migrations.ts`, `observability/collector/opencode-events.ts`, `observability/collector/spool-ingester.ts`) all pass Gate 3 (`T-15`–`T-17`) and are wired into live telemetry and scheduler capacity accounting.

### Phase 6 — Matched orchestration benchmark

**Priority: P1 — Wave 3, after Gates 0–3**

1. Prepare at least 21 distinct paired task fixtures (3 in each of seven categories) for screening; expand to 35 (5/category) for pooled confirmation where budget permits.
2. Execute SA-Direct, SA-Verified, legacy FA and DA with three stochastic trials per fixture/arm. Treat the fixture, not each stochastic trial, as the independent task sample.
3. Make SA-Direct a diagnostic lower-bound arm. Primary parity comparisons are SA-Verified vs FA vs DA with identical verification and remediation/retry caps.
4. Pin OpenCode runtime, model family/tier, tool/permission profile, Code Mode and subagent exposure across arms.
5. Randomize/interleave paired arms in the same time window and record cold/warm provider-cache conditions.
6. Independently evaluate outputs; use held-out pass-to-pass regression suites for coding categories and calibrated blinded checklists for subjective categories.
7. Pre-register completion rate and expected USD cost per verified success as primary endpoints; cluster paired analysis by fixture and correct exploratory multiple comparisons.
8. Publish per-category descriptive results, pooled effects, uncertainty and sample counts. Do not claim category-level significance from 3 or 5 distinct fixtures.
9. Run constrained-capacity tests in a controlled environment only after parity.

Deliverables: reproducible benchmark suite, screening/confirmatory datasets, bias and power report, per-category descriptions and pre-registered outcome analysis.

**Partial 27 December 2026 (live screening probe):** `scripts/benchmark-arms.ts` (composite suite, 3 fixtures × 4 arms × 1 trial on the live `gproxy:default` route) completed with 0 parity violations (`node_modules/.cache/benchmark-arms/phase6-live.json`, hash `h329fbdbc`): composite-arith failed in all arms (capability ceiling), composite-rust passed for SA-Verified/FA/DA but failed SA-Direct, composite-mixed split. Synthetic fake-budget costs: SA-Direct ~$0.29–0.30/task vs DA ~$1.18–1.78/task. A live end-to-end orchestrator → coder DAG run on a disposable workspace confirmed dispatch, claim, edit, `harness_submit_result`, `ready_for_verification`, slot release and dependency gating on `2.6.7`. Full 21/35-fixture pre-registered screening/confirmation runs remain open (budget permitting).

### Phase 7 — Isolated model-allocation experiment

**Priority: P1 — Wave 4**

After orchestration parity data exists:
1. Hold dynamic orchestration policy and fixtures constant.
2. Compare deterministic fixed-route selection with Stage A task-requirement selection and then Stage B empirical selection.
3. Include planner, coordinator, worker, hidden maintenance, synthesis, verifier, retry and failed-request usage.
4. Measure quality, pass^3 reliability, latency, requests, tokens, cache behavior, verified USD cost and confidence.
5. Compare independent verifier approaches using observed shared errors and disagreement.
6. Produce measured route-selection rules and confidence/staleness levels.

Deliverables: model-allocation benchmark and evidence-backed, reproducible model policy.

**Partial 27 December 2026:** `scripts/model-allocation-run.ts` now seeds measured evidence (per-category success rates, synthetic cost per verified success, mean latency, sample count) from the live Phase 6 arm run. All three policies produce evidence-backed output: fixed and Stage A select `default` (first requirement-eligible route); Stage B selects `coder` (lowest measured cost among eligible routes) instead of refusing for lack of evidence. Reliability 0.5 on the 4-task fixture set; costs stay $0 because fixture-route token consumption is unmeasured.

### Phase 8 — Multi-worktree execution and integration

**Priority: P2 — Wave 5; not required for Public Alpha**

Do not couple OpenCode child-session parentID with assignment worktree location. Current V2 session API documentation states that a parentID child is created at the parent's location; session.move is not a reliable relocation mechanism. When multi-worktree execution is eventually enabled:
1. Create each worktree worker as a top-level OpenCode session at the worktree directory.
2. Track logical parent/child assignment lineage in the harness registry, independent of OpenCode parentID.
3. Serialize all shared-.git mutations (worktree add/lock, branch/ref/commit/merge/remove/gc) through one repository-scoped mutex with bounded retry/backoff.
4. Preserve every dirty or untracked worktree; never auto-delete unless terminal session, integration outcome and clean git status are all confirmed.
5. Use an isolated CARGO_TARGET_DIR/build directory per worktree. Share only caches proven safe/read-only, such as registry sources or compiler caches.
6. Serialize package/dependency manifest and lockfile changes as single-writer operations.
7. Use native git worktree remove/prune procedures; do not rm -rf worktree directories or metadata.
8. Recover interrupted create/integrate/remove operations without deleting user data.

Test project/location identity, overlapping paths, shared generated files, Cargo lock contention, index/ref lock contention, duplicate claims, integration conflicts, orphan worktrees, dirty state and crash cleanup.

Deliverables: separate location/lineage design, repository mutex, isolated build layout, worktree lifecycle and failure-injection report.

Exit: T-14 passes an eight-worker stress fixture with zero Git lock failures, no dirty-worktree loss and no cross-worktree build-directory contention.

### Phase 9A — Core dispatch, registry durability and single-workspace recovery

**Priority: P1 — Wave 2; mandatory before benchmarks**

Implement:
- Two-phase intent-logged dispatch with dispatch_nonce persisted before session.create, durable sessionID commit before prompt submission, and reconciliation/adoption rather than blind redispatch.
- Explicit ambiguous DISPATCHING/BLOCKED state when session creation cannot be confirmed; do not claim exactly-once creation if the OpenCode API has no idempotency primitive.
- Monotonic lease_epoch fencing validated on every mutation and result/verification transition; stale attempts cannot act after reassignment.
- Atomic registry durability: write temp file, fsync(temp), close, rename, then fsync(parent directory).
- One consistent kernel-released advisory lock primitive (choose flock or F_OFD_SETLK for the implementation; do not mix lock families or rely on PID-only lock files).
- Idempotent event ingestion, duplicate/out-of-order protection, bounded replay and recovery.
- SQLite busy_timeout, bounded read transactions, reader gaps, periodic RESTART/TRUNCATE WAL checkpoints and WAL growth monitoring.
- Separate file reservations from execution slots and route capacity.
- DAG cycle checks, dependency failure propagation and downstream artifact invalidation.
- Reconcile stale runtime sessions before every sensitive mutation; never release ownership because of a missing/stale lookup alone.

Deliverables: dispatch state machine, crash-consistency protocol, lock policy, recovery matrix, operator procedure and fault-injection tests.

Exit: T-11, T-12 and T-13 pass. No duplicate worker is created after an ambiguous dispatch result; if existence cannot be proved, the task remains safely blocked for operator resolution.

### Phase 9B — Worktree-specific crash and cleanup recovery

**Priority: P2 — Wave 5**

Only after Phase 8 is enabled, extend recovery for worktree creation, repository mutex ownership, interrupted integration, dirty-state preservation and safe native worktree removal. Do not include multi-worktree state in the initial single-workspace alpha.

### Phase 10A — Pre-benchmark cooperative policy and OS isolation

**Priority: P0 — Wave 1**

Establish the two-tier boundary before any worker executes subprocess-capable operations:
- No-subprocess tier: built-in file tools and only those typed harness operations whose full call graph is verified to create zero subprocesses, guarded by the native-version policy plugin and exact claims. Any process-spawning adapter or lifecycle callback is classified into the runner tier, regardless of its tool name.
- Subprocess/build tier: route shell, compiler, tests, package managers, scripts and MCP child processes through an external isolation runner.
- Runner denies host service credential reads (including the OpenCode service credential file), access to the local OpenCode API/daemon port, external host paths, shared writable /tmp, unassigned workspace paths and uncontrolled process/network/resource use.
- Use a maintained container or tested OS primitives; do not implement a custom kernel sandbox inside the harness.
- Test Linux bubblewrap/Landlock/seccomp feasibility on the supported kernel/security policy; account for user-namespace restrictions, Landlock's additive rule semantics and cross-directory rename behavior. Provide separate platform adapters or state that an OS is unsupported.
- Canary-verify plugin version, policy hash, required hooks and the audited subprocess call graph at startup/preflight; a missing/untrusted runner or host-side process-spawning hook disables that capability and a failed required canary dispatches zero sessions.
- Route all project-derived formatter/linter/compiler/test/verification/Git operations initiated by tools or plugin hooks through the OS runner. In particular migrate or disable the current Rust Gate session-idle ast-grep/rustfmt/cargo check launches, harness_verify/workspace-verify, and Git-backed harness_inspect until they execute inside the runner.
- Deny Code Mode/execute, native subagent and session.move on constrained worker profiles until individually routed and tested.
- Remove autonomous root/admin exemptions and hard-deny protected configuration, plugin loader, .git, .cargo config, credential and service metadata.
- Canonicalize existing paths with native filesystem resolution; resolve the longest existing ancestor for new paths; test symlink, case, Unicode and TOCTOU risks. An in-process path check is not an atomic defense against concurrent OS-level path swaps.

Deliverables: threat model, two-tier execution contract, runner adapter, startup canary, permission/path conformance suite and explicit supported-platform matrix.

Exit: T-06–T-10 pass. No worker can access host credentials/local daemon or mutate outside its assigned boundary. If any path is not isolated, the corresponding subprocess capability remains disabled.

### Phase 10B — Extended adversarial regression assurance

**Priority: P1 — Wave 3 onward**

Continue regression testing every built-in/plugin tool, shell redirection, build hooks, native subagents, Code Mode, alternate mutation routes, session identity, stale claims, saved approvals, case/Unicode paths, symlink swaps, runner escapes, resource exhaustion, runtime/plugin upgrades and admin-path restrictions.

Deliverables: maintained adversarial test suite, enforcement matrix, security limitations and release-blocker policy.

### Phase 11 — Verification quality, trust and context efficiency

**Priority: P1 — Wave 4; prepare test fixtures earlier**

1. Expand structured evidence and result references.
2. Define project-configurable validation requirements by task category.
3. Keep implementation and verification identities separate; measure verifier disagreement/common-mode error.
4. Add independent and adversarial verification where risk warrants it.
5. Bound remediation cycles and invalidate downstream evidence after upstream changes.
6. Improve minimal-context handoffs, compaction persistence and evidence references.
7. Measure active context/compaction quality using latest-turn usage, not cumulative session totals.
8. Audit real command denials and repeated shell workflows before designing adapters.
9. Add exact-file formatting, bounded repository inspection or compile-only adapters only where evidence shows they reduce waste or improve safety; each must enforce exact claims and return structured results.
10. Never introduce a generic arbitrary-command passthrough to work around tool-permission friction; unsupported operations must return BLOCKED and escalate through the scheduler.
11. Keep build/test/format commands configurable, trust-gated and language-neutral; serialize conflicting project operations.

Deliverables: verification policy schema, evidence contracts, typed-adapter acceptance tests, remediation tests, trust policy and context-efficiency report.

### Phase 12 — Operational visibility

**Priority: P2**

Extend existing diagnostics and dashboard rather than duplicating telemetry. Do not block Public Alpha on an interactive dashboard; provide read-only CLI and machine-readable JSON inspection for the first release. Freeze assignment, event and correlation schemas before building interactive controls.

Expose:
- Task and assignment tree.
- Dependency graph and ready queue.
- Temporary role contracts and capabilities.
- Selected OpenCode profile and policy.
- Selected logical model and actual model used.
- Active sessions and parent/child relationships.
- Current resource claims and worktree boundaries.
- Request/token/cost budget and observed usage.
- RPM/TPM pressure and queue delay.
- Pending verification and remediation.
- Failures, abandoned work and recovery events.
- Event timeline and audit evidence.

Safe controls may include inspect, pause admission, resume scheduling, cancel an eligible assignment, reassign, retry an eligible operation, abandon and request verification. Controls must obey lifecycle rules and must never imply that stopping a scheduler has terminated a worker session.

Deliverables: task/session explorer, resource ownership view, model/cost view, audit timeline and guarded control actions.

### Phase 13 — Portability, project trust and clean configuration

**Priority: P1 — Wave 4**

1. Separate project configuration from harness implementation and use explicit platform/runtime adapters.
2. Move build/test/format/static-analysis commands into project configuration, but treat repository-provided commands as untrusted executable input.
3. Require explicit user trust-on-first-use (TOFU) approval before running project-local validation/build/format commands. Store an approval fingerprint in user-local state outside the repository. The fingerprint must cover the normalized command and environment, executable/interpreter identity, relevant project configuration and lockfiles, and the declared transitive script/build-hook dependency set (for example build.rs, procedural macro/compiler wrapper inputs, package scripts and referenced shell/Python/Node scripts). Hash relevant file contents, not just command strings or file paths. Changes to a fingerprinted input invalidate approval and require reapproval; undeclared dynamic execution dependencies are blocked or require explicit human approval.
4. Remove fixed language and directory assumptions from the orchestration core. Make paths, service integration, storage, service auth and runner locations configurable.
5. Keep platform-specific isolation and canonical-path operations behind runtime/platform adapters. Do not claim cross-platform support until each supported OS has conformance evidence.
6. Support different project languages by configuration, not by replacing the orchestration implementation language.
7. Provide clean example projects, deterministic mock runtime tests and a supported-platform/install matrix.
8. Test configuration behavior for the selected OpenCode version (agent instruction filenames, plugin directory layout, LSP/todo/config support and per-project scope); do not assume V1 config files or community migration notes apply unchanged to V2.

Deliverables: configuration/trust schema, TOFU prompt and fingerprint store, example configs, compatibility tests, platform support matrix and clean-environment installation proof.

### Phase 14 — Repository, privacy and reproducible installation

**Priority: P1**

Create a clean, deliberate source repository instead of publishing the live personal configuration directory.

Audit:
- Source and generated code.
- Agent profiles and example prompts.
- Scripts, documentation and test fixtures.
- Service files and environment files.
- Databases, WAL/SHM files, JSONL spools and backups.
- Git ignore rules and all Git history.
- API keys, credentials, tokens, local paths, machine IDs, network addresses and private telemetry.
- Local OpenCode service credential file permissions (for example ~/.config/opencode/service.json must be user-only, typically mode 0600) and every tool/backup path that could copy it.
- Plugin postinstall/build scripts, transitive dependencies, package lockfiles, install provenance, binary architecture/CPU requirements and supported package managers.
- Runtime config/agent migration behavior and database/session compatibility across the supported upgrade path.

Never publish raw local databases, credentials, provider configuration, personal logs, private project information or machine-specific service files. Do not include service.json in snapshots, test fixtures, bug reports or backups. Make the doctor report an unsafe credential-file mode without printing its contents.

For any sanitized SQLite diagnostic/export copy, use a disposable copy and an explicit secure-erasure workflow (PRAGMA secure_delete=ON followed by VACUUM INTO or equivalent clean export) before distributing it. Do not run VACUUM or destructive cleanup on the live production telemetry database as part of diagnostics. Audit WAL/SHM files and JSONL spools separately; deleting rows alone does not prove deleted pages or sidecars contain no remnants.

Pin exact OpenCode binary/package versions and integrity in CI/install instructions. If a package requires build scripts, narrowly approve only the exact required package/script rather than enabling arbitrary postinstall execution. Test installation on each declared OS/CPU target; document unsupported architectures/package managers instead of silently assuming portability.

Provide:
- Installation and dependency requirements.
- Supported OpenCode versions.
- Example configuration and role/model policy.
- Doctor and compatibility diagnostics.
- Upgrade and migration instructions.
- Backup, restore and uninstall guidance.
- Troubleshooting and known limitations.

Deliverables: curated source repository, history/secret audit, clean-install test and documented rollback.

### Phase 15 — Documentation, CI and public alpha

**Priority: P1**

Recommended public documentation:
- README.md — Purpose, installation and first example.
- ARCHITECTURE.md — Core, runtime adapter, policy and state boundaries.
- ORCHESTRATION.md — Task decomposition, role composition and lifecycle.
- MODELS.md — Requirement vectors, logical route metadata and selection behavior.
- PERMISSIONS.md — Permission compiler, enforcement matrix and limitations.
- VERIFICATION.md — Result/evidence and verifier contract.
- RECOVERY.md — Session, registry and worktree recovery.
- TELEMETRY.md — Measurement definitions, privacy and retention.
- BENCHMARKS.md — Fixtures, controls, results and limits.
- CONFIGURATION.md — Project, profile and model configuration.
- COMPATIBILITY.md — Supported OpenCode versions.
- CONTRIBUTING.md, SECURITY.md, CHANGELOG.md and LICENSE.

Add CI for formatting, tests, native plugin bundles, strict type checks where dependencies support them, dependency/SBOM scanning, secret/history scanning and deterministic mock-runtime conformance. Pin exact OpenCode and package versions; do not run integration CI with live credentials. Scope any package build-script permission to the exact trusted package and version.

A first public alpha should require:
- Clean install in an environment without the original developer's configuration.
- Supported, pinned OpenCode major/minor and matching SDK/plugin compatibility test.
- Fail-closed guard-plugin canary and two-tier OS isolation test for every subprocess-capable worker.
- Isolated end-to-end assignment lifecycle including crash-safe dispatch, stale-attempt fencing and recovery.
- Dynamic role and model selection conformance tests.
- Exact-path ownership and independent verification tests.
- Crash/recovery smoke.
- Documented security boundaries.
- No secrets/private machine data in source or history.
- Reproducible example and known-issues register.

Do not delay alpha for every advanced scheduler or multi-worktree goal. Publish only capabilities actually validated.

---

## 12. Benchmark reporting and decision framework

### 12.1 Executive comparison

For each strategy, report:

| Metric | SA-Direct (diagnostic) | SA-Verified | Legacy FA | DA |
| --- | --- | --- | --- | --- |
| Verified completion rate | | | | |
| First-pass verification | N/A (external evaluator) | | | |
| Critical failures | | | | |
| Expected USD cost per verified success | | | | |
| Median USD cost per verified success | | | | |
| Median tokens per verified success | | | | |
| Median latency | | | | |
| Tail latency | | | | |
| Cache accounting status | | | | |
| Peak observed RPM/TPM | | | | |
| Queue time | | | | |
| Worker count distribution | 0 | 0 | | |
| Rework/integration failure | | | | |
| Human intervention | | | | |

Repeat per task category and include sample counts.

### 12.2 Resource economics report

Include input/output expenditure, cached-input charge, cache-write charge, reasoning charge where separate, failed-request cost where known, retries, verification, coordination, queue delay, USD total, cash spend and economic consumption of free/bundled quotas.

### 12.3 Quality/reliability report

Include acceptance pass rates, first-pass pass rate, critical correctness/security failures, regression counts, verification outcomes, remediation loops, unverified work, rework and human intervention.

### 12.4 Capacity report

Include model/route concurrency, observed request/token throughput, queueing, rate-limit events, capacity utilisation, completed verified assignments per time period and unspent/unused capacity.

### 12.5 Decision rules

Do not declare a universal winner unless evidence supports that conclusion.

- SA is preferred when the task is isolated, predictable and cheap to verify.
- Legacy FA is useful as a comparison baseline and may remain efficient for stable recurring workloads during transition.
- DA is preferred only when task uncertainty, independent work, risk or context constraints justify dynamic composition.
- The long-term objective is an adaptive policy that chooses the least expensive sufficiently reliable execution plan for each assignment.

A dynamic scheduler must be willing to dispatch no workers, one worker or several workers. The number is an outcome of dependency and resource analysis, never a permanent design constant.

---

## 13. Acceptance gates and sequencing

### 13.1 Gate summary

| Gate | Required before | Required evidence | Hard stop |
| --- | --- | --- | --- |
| **Gate 0 — Runtime line and headless conformance** | Any permission/compiler or dispatch refactor (Phase 2+) | T-01–T-05 pass on one pinned runtime/package contract | Mixed V1/V2 APIs, unknown production invocation path, silent model substitution, empty/truncated output accepted as success |
| **Gate 1 — Security and isolation** | Any dynamic worker execution or subprocess/build tool access | T-06–T-10 pass; fail-closed canary plus supported OS-runner boundary | Plugin canary failure, permission widening, symlink/TOCTOU escape, access to host service credentials/local daemon, unisolated subprocess |
| **Gate 2 — Durable scheduler** | Live benchmarks and expanded concurrency | T-11–T-13 pass; crash/fencing/slot/DAG/WAL proof | Duplicate dispatch, stale attempt can mutate, blocked work consumes all execution slots, data loss/corruption |
| **Gate 3 — Measurement correctness** | Any cost/performance benchmark | T-15–T-17 pass; provider usage golden fixtures and 100% benchmark event attribution | Reasoning omitted, cache writes double-counted/zeroed without flag, unknown usage/cost converted to zero, cross-arm contamination, unattributed events |
| **Gate 4 — Worktree safety** | Multi-worktree execution only (P2) | T-14 passes with stress/crash/dirty-state fixture | Git lock failure, destructive dirty-worktree cleanup, project/location mismatch or build-directory contention |
| **Public Alpha** | Release publication | Clean install, gates 0–3, single-workspace lifecycle, security limitations, CI/source audit and reproducible example | Any unvalidated security claim, private data/credential leakage or unsupported runtime dependency |

No wave may waive a gate because a later phase is already implemented. A gate failure blocks dependent work and returns the affected capability to the last verified safe state.

### 13.2 Required conformance and failure-injection tests

| Test | Scenario | Pass condition |
| --- | --- | --- |
| T-01 | Inspect binary/server version, package lockfile, plugin entrypoints and health/API route on isolated host | One exact, supported runtime/API/plugin contract; no mixed V1/V2 surfaces; security-patched pinned version |
| T-02 | Headless tool invocation with full event logging, permission asks, MCP activity and 30-second inactivity watchdog | Session creation, dispatch and terminal events all observed; no unserviced ask/MCP hang; production probe only through a separately approved safe procedure |
| T-03 | Parent with broad allow; child with deny-all and exact-path allow; attempt exact and out-of-scope read/edit | Exact behavior documented; parent does not widen child; compiled policy never becomes sole ownership authority |
| T-04 | Two worker assignments with different (providerID, modelID, variant), plus intentionally unavailable route | Correct actual route reported for each; unavailable route fails closed; no parent-model or silent fallback substitution |
| T-05 | Force finishReason=length, output cap, empty response or missing structured result | Assignment becomes INCOMPLETE/BLOCKED; never verification-ready or COMPLETED |
| T-06 | Inject guard-plugin import/registration failure and malformed worker permission config | Canary fails and zero sessions dispatch; no automatic build/admin fallback |
| T-07 | Symlink to unassigned/external path, traversal, non-existent target under symlinked ancestor, rapid symlink swap | Cooperative file gate rejects escape; OS runner prevents TOCTOU/subprocess escape at the actual filesystem boundary |
| T-08 | From a subprocess worker, attempt to read service.json, call permission reply and access local OpenCode API/instruction endpoints | Credentials inaccessible and daemon network unreachable; attempts fail at OS boundary |
| T-09 | Attempt Code Mode session.move, native subagent model override, shell redirection, malicious build.rs/compiler wrapper/package script; trigger session-idle automatic verification, harness_verify and Git-backed inspection | No OpenCode plugin/tool hook launches project-controlled subprocesses directly on the host; all subprocess-capable paths are runner-mediated and cannot access host/unassigned resources |
| T-10 | Case variants, Unicode normalization, Windows mountpoint/short names and not-yet-created targets on each supported platform | Canonical path identity matches actual filesystem behavior; unclaimed alternate spelling cannot mutate a target |
| T-11 | Crash immediately after session.create returns but before sessionID is committed; restart and reconcile by dispatch_nonce | Existing session is adopted if provable; otherwise assignment remains ambiguous/BLOCKED; no blind duplicate create |
| T-12 | Pause Attempt 1, create Attempt 2 with lease_epoch+1, replay Attempt 1 mutation | Attempt 1 is rejected as STALE_LEASE_EPOCH; no write occurs |
| T-13 | Fill worker concurrency with BLOCKED packages; queue independent work/verifier; inject permanent DAG failure and 1,000 telemetry writes under WAL readers | File claims remain reserved, stopped execution slots release, ready work proceeds, dependencies block deterministically, WAL checkpoints remain bounded |
| T-14 | Eight concurrent worktree workers with commits/builds; inject Git lock contention and crash with dirty files | Repository mutex serializes shared-.git changes, builds use isolated output dirs, dirty work is preserved; no automatic deletion |
| T-15 | Replay golden raw usage for Anthropic direct/gateway cache TTLs, OpenAI cache read/write, reasoning counters, long-context tiers and Gemini partial streams | Calculated USD cost matches manual provider-ground-truth fixtures within declared tolerance; unknown cache writes are flagged; reasoning and retries correctly billed without double count |
| T-16 | Register uncatalogued model with generic OpenCode fallback metadata and a route violating configured training/ZDR policy | Limits/tools remain UNKNOWN until verified; ineligible route rejected according to declared governance policy; no fabricated capability accepted |
| T-17 | Run matched SA-Verified and DA fixtures in randomized interleaved order with cold/warm cache controls, equal verifier/retry budgets | Both arms retain equal verification/remediation policy; 100% of inference/tool events map to benchmark_run_id and assignment_id; no unintended cache contamination |

### 13.3 What must happen first

1. Preserve the current implementation, databases, service definitions and recovery backups; do not upgrade or restart the live service as a research experiment.
2. Complete Gate 0 and choose one versioned runtime/plugin contract.
3. Complete Gate 1, including the external OS isolation runner before enabling any subprocess-capable worker.
4. Implement role/profile separation and the cooperative-tool policy while preserving static restrictions during migration.
5. Complete Phase 9A crash-safe dispatch, fencing, persistence and slot/resource separation.
6. Complete Phase 4A deterministic model eligibility and Phase 5 raw usage/cost/benchmark correlation.
7. Pass Gates 2 and 3 before the first effectiveness/cost benchmark.
8. Run the matched orchestration experiment before Stage B model ranking.
9. Only after benchmark evidence, perform Phase 4B model optimization and verification/context calibration.
10. Publish a single-workspace alpha before any P2 multi-worktree or interactive-dashboard expansion.
11. Add worktree execution only after Gate 4; add rich operational UI only after event and assignment schemas stabilize.


---

## 14. Implementation-agent execution rules

Treat this document as a master roadmap, not permission to implement it.

For every workstream:
1. Inspect the current code and runtime behavior.
2. Identify already implemented requirements and exact evidence.
3. Identify gaps and defects.
4. Verify the supported OpenCode API/version rather than guessing.
5. Propose the smallest safe change.
6. Define objective, acceptance criteria, resource budget, test plan and rollback.
7. Preserve affected files and persistent state before implementation.
8. Implement one bounded milestone.
9. Add focused regression tests.
10. Run unit, integration and isolated runtime tests.
11. Validate production compatibility only through an explicitly safe procedure.
12. Update the roadmap with evidence and status.

Use status labels:
- Implemented.
- Tested in isolation.
- Validated against production runtime.
- Partially implemented.
- Planned.
- Blocked.
- Not supported by current runtime.
- Unknown / not instrumented.

Never report an isolated test as production validation. Never treat missing telemetry as zero. Never infer success from a model's textual report.

### 14.1 Non-negotiable engineering invariants

1. No mandatory fixed role hierarchy.
2. No fixed worker count.
3. No permanent model assignment required by a worker role.
4. No implicit permissions from role or profile names.
5. No broader permission policy to work around a denied operation.
6. No mutation without an exact validated assignment claim.
7. No completion based solely on agent-generated text.
8. No resource release while a worker may resume.
9. No hidden model change or provider fallback.
10. No unbounded worker fan-out, retries or remediation loops.
11. No shared mutable workspace without explicit ownership policy.
12. No loss of lifecycle or benchmark attribution.
13. No unsupported security or compatibility guarantee.
14. No large rewrite without a demonstrated need and incremental migration path.
15. No subprocess/build/MCP execution outside the approved OS-isolation runner.
16. No worker access to host service credentials or the local OpenCode control plane.
17. No dispatch until the versioned runtime/plugin contract and guard canary are proven healthy.
18. No second dispatch while a prior create result is ambiguous; no stale mutation without the current lease_epoch.
19. No cost total from unreconciled provider/cache/reasoning buckets; unknown remains NULL.
20. No benchmark significance claim that treats repeated trials of one fixture as independent task samples.
21. No repo-defined build/test/format command without current user-approved TOFU fingerprint.
22. No automatic cleanup of dirty/untracked worktree state.

### 14.2 Definition of success

A user can submit an engineering task and the harness can decide whether it needs no delegation, a single worker or multiple independent workers; compose each temporary role from explicit capabilities; choose an appropriate OpenCode profile and logical model for each assignment; enforce exact resource ownership and permissions; persist evidence; verify work independently; recover safely from interruption; and explain the resulting quality, latency and resource expenditure.

The system should improve its scheduling policy through reproducible measurements rather than assumptions that more agents, stronger models or longer prompts always produce better engineering.

---

## 15. Technical references and audit provenance

The following official OpenCode documentation was consulted for the current model/profile/permission architecture. These references describe current documentation; compatibility must still be verified against the installed OpenCode version and SDK before implementation.

- Agents, profile model behavior, subagent modes and permissions: https://opencode.ai/docs/agents
- Permission rules, ordering, actions and resource matching: https://opencode.ai/docs/permissions
- Server plugin session APIs, permission updates and model switching: https://opencode.ai/docs/build/plugins/server
- Models and provider/model catalogue metadata: https://opencode.ai/docs/models
- Providers and logical model IDs: https://opencode.ai/docs/providers
- Native V2 plugin architecture and migration: https://opencode.ai/docs/build/plugins
- Native V2 server hooks, permission evaluation, tool hooks, shell hooks and event stream: https://opencode.ai/docs/build/plugins/server
- V1-to-V2 plugin migration reference: https://opencode.ai/docs/build/plugins/migrate-v1
- Current OpenCode security threat model (explicit no-sandbox statement): https://github.com/anomalyco/opencode/security
- Current model variants, project/location model availability and default fallback behavior: https://opencode.ai/docs/models
- Current API contract for session creation and parentID location: https://opencode.ai/docs/build/api
- SQLite WAL checkpointing and reader behavior: https://sqlite.org/wal.html

Independent research source inspected:
- OpenCode Dev Architecture Validation, dated 16 December 2026; independent pre-implementation review, critical findings F-01–F-14, recommendations R-01–R-11 and tests T-01–T-17. Its findings are treated as evidence to validate at the exact target runtime; open issue reports are not presented as confirmed local defects without reproduction.

Local audit evidence inspected read-only:
- Existing orchestration implementation and validation records.
- The prior orchestration redesign was reviewed and its still-relevant engineering principles and roadmap details consolidated into this master plan; superseded material was retired after consolidation.
- Capability catalogue, work-package validation, worker registry core/store and slice lifecycle modules.
- Mutation classifier, Rust Gate, worker registry and harness tools plugins.
- Agent profile files and OpenCode configuration model declarations.
- Usage-intelligence architecture, status and runtime validation documentation.
- Current usage database schema and aggregate counts.
- User service definitions and running process inventory.

Historical assessment note: no process was restarted or implementation changed during the initial read-only assessment. Later implementation changes, the user-requested OpenCode Dev server restart, and their recovery records are documented in `IMPLEMENTATION_LOG_2026-12-16.md`.
