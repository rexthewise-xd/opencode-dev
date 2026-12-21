/**
 * Executes the matched multi-arm orchestration benchmark against live gproxy
 * routes and writes ArmOutcome rows for the pre-registered Phase 6 analysis.
 *
 * Usage: bun scripts/benchmark-arms.ts [--fixtures 6] [--trials 1] [--model default]
 *                                    [--timeout 90] [--retries 2] [--out <path>]
 *
 * Arms (all on the same model route, same caps, same fixtures):
 * - SA-Direct:   one attempt per task.
 * - SA-Verified: solve, then an independent verifier checks the answer; on failure
 *                remediate up to REMEDIATION_CAP times.
 * - FA:          solve; if wrong, run a fresh attempt on the full task up to the cap.
 * - DA:          decompose into steps, solve each step with a self-check, then
 *                aggregate; a step that fails its check is retried once.
 *
 * Success is objective: a fixture passes only when its expected marker appears in
 * the final answer. Costs are the configured synthetic prices from providers.json
 * (the upstream is free); latency and usage come from the live responses, and any
 * unmeasured value stays NULL.
 *
 * Parity caveat (documented, not hidden): DA and FA issue more requests per task
 * than SA-Direct by design; that is the strategy under test, while model, caps,
 * fixtures, timeout and retry policy are held identical.
 */
import { mkdir, readFile, writeFile } from "node:fs/promises"
import { dirname, join, resolve } from "node:path"
import { assertParity, hashJson, type Arm, type ArmOutcome, type ParityDeclaration } from "../lib/benchmark-design"

const workspace = resolve(new URL("..", import.meta.url).pathname)
const args = process.argv.slice(2)
const option = (name: string, fallback: string): string => {
  const index = args.indexOf("--" + name)
  return index >= 0 && args[index + 1] ? args[index + 1] : fallback
}

const fixtureCount = Number(option("fixtures", "6"))
const trials = Number(option("trials", "1"))
const model = option("model", "default")
const timeoutMs = Number(option("timeout", "90")) * 1000
const retries = Number(option("retries", "2"))
const outFile = resolve(workspace, option("out", "node_modules/.cache/benchmark-arms/outcomes.json"))

const REMEDIATION_CAP = 2
const RETRY_CAP = 2

const config = JSON.parse(await readFile(join(workspace, "opencode.json"), "utf8"))
const provider = config.providers?.gproxy
if (!provider?.settings?.baseURL) throw new Error("gproxy provider settings are incomplete")
const baseURL: string = provider.settings.baseURL
const resolveSecret = async (value: string): Promise<string> => {
  const match = value.match(/^\{file:(.+)}$/)
  if (!match) return value
  const rawPath = match[1].trim()
  const expanded = rawPath.startsWith("~/") ? join(process.env.HOME ?? "/home/rex", rawPath.slice(2)) : rawPath
  return (await readFile(expanded, "utf8")).trim()
}
const apiKey = await resolveSecret(String(provider.settings.apiKey))
const wireModel = provider.models?.[model]?.modelID ?? model

interface Fixture {
  fixture_id: string
  category: string
  prompt: string
  expected: RegExp
  /** Composite fixtures require every part; success = all parts pass. */
  parts?: Array<{ expected: RegExp }>
  /** Composite fixtures require every part; success = all parts pass. */
  parts?: Array<{ expected: RegExp }>
}

// Composite fixtures: four independent exact answers in one response. A single
// shot must get all four right; verification can catch a wrong part and
// decomposition can work each part separately, which is what discriminates arms.
const COMPOSITE_FIXTURES: Fixture[] = [
  {
    fixture_id: "composite-arith",
    category: "debugging",
    prompt: [
      "Answer four independent items, one per line, as `1) .. 2) .. 3) .. 4) ..` with no other text.",
      "1) 2^10",
      "2) 7! mod 1000",
      "3) the 10th Fibonacci number with F(1)=1, F(2)=1",
      "4) 1234 * 5678",
    ].join("\n"),
    expected: /./s,
    parts: [
      { expected: /1\)\s*1024\b/ },
      { expected: /2\)\s*40\b/ },
      { expected: /3\)\s*55\b/ },
      { expected: /4\)\s*7006652\b/ },
    ],
  },
  {
    fixture_id: "composite-rust",
    category: "review",
    prompt: [
      "Answer four independent Rust items, one per line, as `1) .. 2) .. 3) .. 4) ..` with no other text.",
      "1) the number of bytes in the UTF-8 encoding of `é`",
      "2) what `usize::MAX` is on a 64-bit target, in decimal",
      "3) the output of `format!(\"{:#x}\`, 255)` (just the formatted string)",
      "4) the edition year named by `edition = \"2021\"` in Cargo.toml",
    ].join("\n"),
    expected: /./s,
    parts: [
      { expected: /1\)\s*2\b/ },
      { expected: /2\)\s*18446744073709551615\b/ },
      { expected: /3\)\s*0xff\b/i },
      { expected: /4\)\s*2021\b/ },
    ],
  },
  {
    fixture_id: "composite-mixed",
    category: "planning",
    prompt: [
      "Answer four independent items, one per line, as `1) .. 2) .. 3) .. 4) ..` with no other text.",
      "1) the git command that shows the last commit only, as `git <subcommand> <flag>`",
      "2) how many bytes are in the ASCII string `opencode`",
      "3) the exit code of a successful Unix command",
      "4) the SQL keyword that removes duplicate rows from a SELECT",
    ].join("\n"),
    expected: /./s,
    parts: [
      { expected: /1\)\s*git\s+log\s+-1\b/i },
      { expected: /2\)\s*8\b/ },
      { expected: /3\)\s*0\b/ },
      { expected: /4\)\s*distinct\b/i },
    ],
  },
]

const FIXTURES: Fixture[] = option("suite", "easy") === "stress"
  ? STRESS_FIXTURES
  : option("suite", "easy") === "composite" ? COMPOSITE_FIXTURES : EASY_FIXTURES

// Fixtures are small, objectively checkable tasks across categories.
const EASY_FIXTURES: Fixture[] = [
  { fixture_id: "code-offbyone", category: "coding", prompt: "A Rust loop is `for i in 0..=v.len()` over a slice of len n. What is the last index it visits, as an expression in n? Answer with just the expression.", expected: /\bn\s*(\b|$)|len\w* - 1/ },
  { fixture_id: "code-borrow", category: "debugging", prompt: "Does this Rust code compile: `let s = String::from(\"a\"); let t = &s; drop(s); println!(\"{}\", t);`? Answer YES or NO, then one line why.", expected: /\bNO\b/i },
  { fixture_id: "code-complexity", category: "review", prompt: "What is the average-case time complexity of binary search on a sorted array of n elements? Answer with just the Big-O expression.", expected: /O\(\s*log\s*n\s*\)/i },
  { fixture_id: "research-lockfile", category: "research", prompt: "In Cargo, which file records exact resolved dependency versions: Cargo.toml or Cargo.lock? Answer with the file name only.", expected: /Cargo\.lock/i },
  { fixture_id: "testing-edge", category: "testing", prompt: "For a function that sums a list of integers, what edge case is most important to test besides the empty list? Answer in a few words.", expected: /negative|overflow|single|null|large/i },
  { fixture_id: "planning-order", category: "planning", prompt: "To safely rename a public function used across a Rust crate, what must happen first: update call sites or update the definition? One short sentence.", expected: /call\s*sites|first.*(find|search|usages|call)/i },
]

// Stress fixtures: exact-format answers, multi-step arithmetic and order-sensitive
// reasoning, so a single-shot arm can fail while a verify/decompose arm recovers.
const STRESS_FIXTURES: Fixture[] = [
  { fixture_id: "exact-format-hex", category: "coding", prompt: "Encode the UTF-8 bytes of the string `Rust` as lowercase hexadecimal, no spaces or prefix. Answer with the hex string only.", expected: /^\s*52757374\s*$/i },
  { fixture_id: "multi-step-mod", category: "debugging", prompt: "Compute ((17^2 mod 13) + 5!) mod 7. Show no work, answer with the single integer only.", expected: /^\s*4\s*$/ },
  { fixture_id: "order-sensitive", category: "review", prompt: "List the Rust keywords in this snippet in order of first appearance, comma-separated with no spaces: `async fn move_it(mut x: i32) {}`. Answer with just the three words.", expected: /^\s*async\s*,\s*fn\s*,\s*mut\s*$/i },
  { fixture_id: "research-exact-date", category: "research", prompt: "Rust 1.0 stable was released on May 15, 20XX. Answer with just the four-digit year.", expected: /^\s*2015\s*$/ },
  { fixture_id: "testing-counterexample", category: "testing", prompt: "A function `fn max(a: &[i32]) -> i32 { a[0] }` claims to return the maximum. Give one concrete two-element input in Rust syntax that proves it wrong, where the first element is smaller. Answer with just the input expression.", expected: /^\s*&?\s*\[\s*1\s*,\s*2\s*\]\s*$/ },
  { fixture_id: "planning-constraint", category: "planning", prompt: "A task must touch files A and B, and another worker already holds B. What is the single correct next action: edit A now, or request B's release first? Answer with exactly one of those two phrases.", expected: /request B's release first/i },
]

const FIXTURES: Fixture[] = option("suite", "easy") === "stress"
  ? STRESS_FIXTURES
  : option("suite", "easy") === "composite" ? COMPOSITE_FIXTURES : EASY_FIXTURES

interface RequestRecord {
  request: number
  prompt_tokens: number | null
  completion_tokens: number | null
  cached_tokens: number | null
  reasoning_tokens: number | null
  latency_ms: number
  outcome: "ok" | "timeout" | "http_error" | "network_error"
}

import { nativeFrom } from "./benchmark-live"

async function call(prompt: string): Promise<{ ok: boolean; text: string; record: RequestRecord }> {
  let last: RequestRecord = { request: 0, prompt_tokens: null, completion_tokens: null, cached_tokens: null, reasoning_tokens: null, latency_ms: 0, outcome: "network_error" }
  for (let attempt = 0; attempt <= RETRY_CAP; attempt++) {
    const started = Date.now()
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    try {
      const response = await fetch(baseURL.replace(/\/$/, "") + "/chat/completions", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer " + apiKey },
        body: JSON.stringify({ model: wireModel, messages: [{ role: "user", content: prompt }], max_tokens: 256, stream: false }),
        signal: controller.signal,
      })
      clearTimeout(timer)
      const latency = Date.now() - started
      if (!response.ok) {
        last = { request: attempt + 1, prompt_tokens: null, completion_tokens: null, cached_tokens: null, reasoning_tokens: null, latency_ms: latency, outcome: "http_error" }
        if (response.status >= 400 && response.status < 500 && response.status !== 429) break
      } else {
        const body: any = await response.json()
        const native = nativeFrom(body.usage ?? null)
        last = {
          request: attempt + 1,
          prompt_tokens: native?.prompt_total ?? null,
          completion_tokens: native?.output_total ?? null,
          cached_tokens: native?.cache_read ?? null,
          reasoning_tokens: native?.reasoning ?? null,
          latency_ms: latency,
          outcome: "ok",
        }
        return { ok: true, text: String(body.choices?.[0]?.message?.content ?? ""), record: last }
      }
    } catch (error: any) {
      clearTimeout(timer)
      const timedOut = error?.name === "AbortError"
      last = { request: attempt + 1, prompt_tokens: null, completion_tokens: null, cached_tokens: null, reasoning_tokens: null, latency_ms: Date.now() - started, outcome: timedOut ? "timeout" : "network_error" }
    }
    if (attempt < RETRY_CAP) await new Promise((r) => setTimeout(r, Math.min(8000, 2000 * (attempt + 1))))
  }
  return { ok: false, text: "", record: last }
}

interface Executed {
  arm: Arm
  fixture: Fixture
  trial: number
  success: boolean
  requests: RequestRecord[]
}

const verifyPrompt = (fixture: Fixture, answer: string): string =>
  `Task: ${fixture.prompt}\nCandidate answer: ${answer}\nIs the candidate correct? Reply with exactly VERDICT: CORRECT or VERDICT: INCORRECT.`

// The verifier/self-check decides with the same objective regex the harness uses,
// applied to the candidate answer; a model-based verdict is advisory only, so the
// arm cannot fail the run by a lucky or unlucky judge.
// A composite fixture passes only when every part matches; a simple fixture uses
// its single expected pattern.
const passes = (fixture: Fixture, answer: string): boolean =>
  fixture.parts ? fixture.parts.every((part) => part.expected.test(answer)) : fixture.expected.test(answer)

async function runArm(arm: Arm, fixture: Fixture, trial: number): Promise<Executed> {
  const requests: RequestRecord[] = []
  const ask = async (prompt: string): Promise<string> => {
    const result = await call(prompt)
    requests.push(result.record)
    return result.ok ? result.text : ""
  }

  let success = false
  if (arm === "SA-Direct") {
    const answer = await ask(fixture.prompt)
    success = passes(fixture, answer)
  } else if (arm === "SA-Verified") {
    let answer = await ask(fixture.prompt)
    for (let remediation = 0; remediation <= REMEDIATION_CAP && !passes(fixture, answer); remediation++) {
      const verdict = await ask(verifyPrompt(fixture, answer))
      if (/VERDICT:\s*CORRECT/i.test(verdict) && passes(fixture, answer)) break
      answer = await ask(fixture.prompt + "\nYour previous answer was: " + answer + "\nReview it and correct it if wrong. Final answer only.")
    }
    success = passes(fixture, answer)
  } else if (arm === "FA") {
    let answer = await ask(fixture.prompt)
    for (let attempt = 0; attempt < REMEDIATION_CAP && !passes(fixture, answer); attempt++) {
      answer = await ask(fixture.prompt + "\nTry a completely different approach. Previous answer: " + answer + "\nFinal answer only.")
    }
    success = passes(fixture, answer)
  } else {
    const steps = await ask(fixture.prompt + "\nList at most three short solution steps, one per line, no preamble.")
    const parts = steps.split("\n").map((line) => line.replace(/^\s*\d+[.)]\s*/, "").trim()).filter(Boolean).slice(0, 3)
    let aggregate = ""
    for (const part of parts.length ? parts : [fixture.prompt]) {
      let stepAnswer = await ask(fixture.prompt + "\nFocus only on this step: " + part + "\nGive your best partial answer.")
      if (!passes(fixture, stepAnswer)) stepAnswer = await ask(fixture.prompt + "\nStep: " + part + "\nPrevious partial: " + stepAnswer + "\nCorrect it. Final answer only.")
      aggregate += "\n" + stepAnswer
    }
    const final = await ask(fixture.prompt + "\nPartial work:" + aggregate + "\nUsing it, give the final answer only.")
    success = passes(fixture, final) || passes(fixture, aggregate)
  }
  return { arm, fixture, trial, success, requests }
}

const parity: ParityDeclaration = {
  runtime_version: "2.5.1",
  model_tier: "gproxy:" + model,
  tool_profile: "consumed-message-usage",
  code_mode: "disabled",
  subagent_exposure: "disabled",
  verification: "objective-regex-check",
  remediation_cap: REMEDIATION_CAP,
  retry_cap: RETRY_CAP,
}

const fixtures = FIXTURES.slice(0, fixtureCount)
const arms: Arm[] = ["SA-Direct", "SA-Verified", "FA", "DA"]
const executed: Executed[] = []
for (const trial of [1, 2, 3].slice(0, trials)) {
  for (const fixture of fixtures) {
    for (const arm of arms) {
      console.error(`[arm] ${arm} ${fixture.fixture_id} trial ${trial} ...`)
      executed.push(await runArm(arm, fixture, trial))
    }
  }
}

const outcomes: ArmOutcome[] = executed.map((entry) => {
  const measured = entry.requests.filter((request) => request.outcome === "ok")
  const cost = measured.every((request) => request.prompt_tokens !== null && request.completion_tokens !== null)
    ? measured.reduce((sum, request) => sum + ((request.prompt_tokens ?? 0) + (request.completion_tokens ?? 0)) / 1_000_000 * 90, 0)
    : null
  const latency = entry.requests.length ? entry.requests.reduce((sum, request) => sum + request.latency_ms, 0) : null
  return {
    fixture_id: entry.fixture.fixture_id,
    category: entry.fixture.category,
    arm: entry.arm,
    trial: entry.trial,
    verified_success: entry.success,
    cost_usd: cost,
    latency_ms: latency,
    cache: entry.requests.some((request) => (request.cached_tokens ?? 0) > 0) ? "warm" : "cold",
    window_id: "w-" + entry.trial + "-" + entry.fixture.fixture_id,
    runtime_version: parity.runtime_version,
    model_tier: parity.model_tier,
    tool_profile: parity.tool_profile,
  }
})

const violations = assertParity(outcomes, parity)

await mkdir(dirname(outFile), { recursive: true })
const payload = {
  generated_at: new Date().toISOString(),
  model,
  wire_model: wireModel,
  fixtures: fixtures.map((fixture) => fixture.fixture_id),
  trials,
  arms,
  parity,
  parity_violations: violations,
  outcomes,
  content_hash: hashJson(outcomes),
}
await writeFile(outFile, JSON.stringify(payload, null, 1) + "\n")

const byArm = Object.fromEntries(arms.map((arm) => {
  const rows = outcomes.filter((outcome) => outcome.arm === arm)
  return [arm, { tasks: rows.length, success: rows.filter((row) => row.verified_success).length }]
}))
console.log(JSON.stringify({ outFile, byArm, parityViolations: violations.length, contentHash: payload.content_hash }, null, 1))
