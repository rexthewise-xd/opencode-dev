/**
 * Live benchmark probe against the gproxy logical model routes.
 *
 * These upstreams are free but slow and intermittently unavailable, so every
 * request uses a bounded timeout and bounded retries with backoff. The probe
 * records real raw usage objects; it never prints credentials.
 *
 * Usage: bun scripts/benchmark-live.ts [--models default,coder] [--prompt "..."] [--timeout 90] [--retries 3]
 * Writes a JSON report to the path given by --out (default: node_modules/.cache/benchmark-live/report.json).
 *
 * Import-safe: only `nativeFrom` and the types are exported; the probe runs
 * solely when the file is executed directly.
 */
import { mkdir, readFile, writeFile } from "node:fs/promises"
import { dirname, join, resolve } from "node:path"

export interface ProbeAttempt {
  attempt: number
  started_at: string
  duration_ms: number
  outcome: "ok" | "timeout" | "http_error" | "network_error"
  http_status?: number
  error?: string
  raw_usage?: Record<string, unknown> | null
  content?: string
}

export interface ProbeModel {
  model: string
  available: boolean
  attempts: ProbeAttempt[]
  raw_usage: Record<string, unknown> | null
  native: {
    prompt_total: number | null
    output_total: number | null
    cache_read: number | null
    cache_write: number | null
    visible_output: number | null
    reasoning: number | null
  } | null
  accounting: { cacheIncludedInPrompt: boolean; reasoningIncludedInOutput: boolean }
  latency_ms: number | null
}

/** Maps an OpenAI-compatible usage object to disjoint provider-native fields. */
export function nativeFrom(raw: Record<string, any> | null): ProbeModel["native"] {
  if (!raw) return null
  return {
    prompt_total: typeof raw.prompt_tokens === "number" ? raw.prompt_tokens : null,
    output_total: typeof raw.completion_tokens === "number" ? raw.completion_tokens : null,
    cache_read: typeof raw.prompt_tokens_details?.cached_tokens === "number" ? raw.prompt_tokens_details.cached_tokens : null,
    cache_write: null,
    visible_output: null,
    reasoning: typeof raw.completion_tokens_details?.reasoning_tokens === "number" ? raw.completion_tokens_details.reasoning_tokens : null,
  }
}

async function main(): Promise<void> {
  const workspace = resolve(new URL("..", import.meta.url).pathname)
  const args = process.argv.slice(2)
  const option = (name: string, fallback: string): string => {
    const index = args.indexOf("--" + name)
    return index >= 0 && args[index + 1] ? args[index + 1] : fallback
  }

  // gproxy-local configuration: gproxy serves every logical model, gproxy-primary
  // is the primary route. The process listens on the tailnet interface only, so
  // loopback is refused; the listening interface is used for live testing.
  const config = JSON.parse(await readFile(join(workspace, "opencode.json"), "utf8"))
  const provider = config.providers?.gproxy
  if (!provider?.settings?.baseURL || !provider?.settings?.apiKey) throw new Error("gproxy provider settings are incomplete")
  const base = option("base-url", provider.settings.baseURL.replace("127.0.0.1", "100.88.198.7"))

  // Resolve `{file:...}` references the way the runtime does. The value is used
  // in-process only and is never printed.
  const resolveSecret = async (value: string): Promise<string> => {
    const match = value.match(/^\{file:(.+)}$/)
    if (!match) return value
    const rawPath = match[1].trim()
    const expanded = rawPath.startsWith("~/") ? join(process.env.HOME ?? "/home/rex", rawPath.slice(2)) : rawPath
    return (await readFile(expanded, "utf8")).trim()
  }

  const baseURL: string = base
  const apiKey: string = await resolveSecret(String(provider.settings.apiKey))
  const declaredModels = Object.keys(provider.models ?? {})
  // Logical route names are local; the wire model is the entry's modelID, exactly
  // as the runtime resolves it (e.g. gproxy-primary -> default).
  const wireModel = (logical: string): string => provider.models?.[logical]?.modelID ?? logical
  const models = option("models", declaredModels.slice(0, 3).join(",")).split(",").map((entry) => entry.trim()).filter(Boolean)
  const prompt = option("prompt", "Reply with exactly the word OK and nothing else.")
  const timeoutMs = Number(option("timeout", "90")) * 1000
  const retries = Number(option("retries", "3"))
  const outFile = resolve(workspace, option("out", "node_modules/.cache/benchmark-live/report.json"))

  const probe = async (model: string): Promise<ProbeModel> => {
    const attempts: ProbeAttempt[] = []
    for (let attempt = 1; attempt <= retries + 1; attempt++) {
      const started = Date.now()
      const startedAt = new Date(started).toISOString()
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), timeoutMs)
      try {
        const response = await fetch(baseURL.replace(/\/$/, "") + "/chat/completions", {
          method: "POST",
          headers: { "content-type": "application/json", authorization: "Bearer " + apiKey },
          body: JSON.stringify({ model: wireModel(model), messages: [{ role: "user", content: prompt }], max_tokens: 32, stream: false }),
          signal: controller.signal,
        })
        clearTimeout(timer)
        const duration = Date.now() - started
        if (!response.ok) {
          const text = (await response.text()).slice(0, 300)
          attempts.push({ attempt, started_at: startedAt, duration_ms: duration, outcome: "http_error", http_status: response.status, error: text })
          // 4xx (except 429) will not improve with retries.
          if (response.status >= 400 && response.status < 500 && response.status !== 429) break
        } else {
          const body: any = await response.json()
          attempts.push({
            attempt, started_at: startedAt, duration_ms: duration, outcome: "ok",
            http_status: response.status,
            raw_usage: body.usage ?? null,
            content: String(body.choices?.[0]?.message?.content ?? "").slice(0, 200),
          })
          return { model, available: true, attempts, raw_usage: body.usage ?? null, native: nativeFrom(body.usage ?? null), accounting: { cacheIncludedInPrompt: true, reasoningIncludedInOutput: true }, latency_ms: duration }
        }
      } catch (error: any) {
        clearTimeout(timer)
        const duration = Date.now() - started
        const timedOut = error?.name === "AbortError"
        attempts.push({ attempt, started_at: startedAt, duration_ms: duration, outcome: timedOut ? "timeout" : "network_error", error: String(error?.message ?? error).slice(0, 300) })
      }
      // Backoff between retries: 2s, 4s, 8s (bounded).
      if (attempt <= retries) await new Promise((r) => setTimeout(r, Math.min(8000, 2000 * attempt)))
    }
    return { model, available: false, attempts, raw_usage: null, native: null, accounting: { cacheIncludedInPrompt: true, reasoningIncludedInOutput: true }, latency_ms: null }
  }

  const results: ProbeModel[] = []
  for (const model of models) {
    console.error("[probe] " + model + " ...")
    const result = await probe(model)
    console.error("[probe] " + model + " -> " + (result.available ? "ok " + result.latency_ms + "ms" : "unavailable after " + result.attempts.length + " attempt(s)"))
    results.push(result)
  }

  await mkdir(dirname(outFile), { recursive: true })
  await writeFile(outFile, JSON.stringify({
    generated_at: new Date().toISOString(),
    provider: "gproxy",
    base_url_host: new URL(baseURL).host,
    timeout_ms: timeoutMs,
    retries,
    prompt,
    models: results,
  }, null, 2) + "\n")
  console.log(JSON.stringify({
    report: outFile,
    available: results.filter((entry) => entry.available).map((entry) => entry.model),
    unavailable: results.filter((entry) => !entry.available).map((entry) => ({ model: entry.model, attempts: entry.attempts.length, last: entry.attempts.at(-1)?.error ?? entry.attempts.at(-1)?.outcome })),
  }, null, 1))
}

if (import.meta.main) await main()
