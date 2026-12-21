import { randomUUID } from "node:crypto"
import { basename, join, resolve } from "node:path"
import { homedir } from "node:os"
import { UsageDatabase } from "../store/database"
import type { AnalyticsFilter } from "../store/analytics"
import type { PricingVersion } from "../economics/pricing"

const DEFAULT_PORT = 49376
const MAX_BODY_BYTES = 16 * 1024
const SECURITY_HEADERS = {
  "content-security-policy": "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "cross-origin-resource-policy": "same-origin",
  "cache-control": "no-store",
}

function observabilityDirectory(): string {
  const override = process.env.OPENCODE_OBSERVABILITY_DIR
  if (override) return resolve(override)
  const configured = process.env.XDG_STATE_HOME
  const stateRoot = configured
    ? basename(resolve(configured)) === "opencode-dev" ? resolve(configured) : join(resolve(configured), "opencode-dev")
    : join(homedir(), ".local", "state", "opencode-dev")
  return join(stateRoot, "observability")
}

function response(body: BodyInit | null, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(body, { status, headers: { ...SECURITY_HEADERS, ...headers } })
}

function json(value: unknown, status = 200): Response {
  return response(JSON.stringify(value), status, { "content-type": "application/json; charset=utf-8" })
}

function filterFrom(url: URL): AnalyticsFilter {
  return {
    from: url.searchParams.get("from") || undefined,
    until: url.searchParams.get("until") || undefined,
    agentId: url.searchParams.get("agentId") || undefined,
    providerId: url.searchParams.get("providerId") || undefined,
    modelId: url.searchParams.get("modelId") || undefined,
  }
}

function safeCsv(value: unknown): string {
  let cell = value === null || value === undefined ? "" : String(value)
  if (/^[=+\-@\t\r]/.test(cell)) cell = `'${cell}`
  return `"${cell.replaceAll('"', '""')}"`
}

function requestPage(database: UsageDatabase, url: URL) {
  const filter = filterFrom(url)
  const limit = Number(url.searchParams.get("limit") ?? 100)
  const offset = Number(url.searchParams.get("offset") ?? 0)
  const status = url.searchParams.get("status") ?? undefined
  return database.analytics.requests({ ...filter, limit, offset, status })
}

async function parseBody(request: Request): Promise<Record<string, unknown>> {
  const declaredLength = Number(request.headers.get("content-length") ?? 0)
  if (declaredLength > MAX_BODY_BYTES) throw new TypeError("request body is too large")
  const body = await request.text()
  if (Buffer.byteLength(body, "utf8") > MAX_BODY_BYTES) throw new TypeError("request body is too large")
  const value = JSON.parse(body) as unknown
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new TypeError("request body must be an object")
  return value as Record<string, unknown>
}

function assertSameOrigin(request: Request, url: URL, port: number): void {
  if (!["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)) throw new TypeError("dashboard host is not local")
  const declaredPort = url.port || (url.protocol === "https:" ? "443" : "80")
  if (declaredPort !== String(port)) {
    throw new TypeError("dashboard host port is not the configured local port")
  }
  const origin = request.headers.get("origin")
  if (origin && origin !== url.origin) throw new TypeError("cross-origin request rejected")
}

function entityRows(database: UsageDatabase, kind: "agent" | "provider" | "model", filter: AnalyticsFilter) {
  const usage = database.analytics.entities(kind, filter)
  const entities = database.listDiscoveredEntities(kind)
  const byId = new Map<string, Record<string, unknown>>()
  const key = (entity: Record<string, unknown>) => kind === "agent"
    ? String(entity.internal_id)
    : kind === "provider"
      ? String(entity.raw_id)
      : `${entity.provider_id ?? ""}\0${entity.model_id ?? entity.raw_id ?? ""}`
  for (const entity of entities) byId.set(key(entity), entity)
  const byUsage = new Map(usage.map((row) => [kind === "agent"
    ? String(row.internal_id)
    : kind === "provider"
      ? String(row.raw_id)
      : `${row.provider_id ?? ""}\0${row.raw_id ?? ""}`, row]))
  const keys = new Set([...byId.keys(), ...byUsage.keys()])
  const rows = [...keys].map((entry) => ({ ...(byId.get(entry) ?? {}), ...(byUsage.get(entry) ?? {}) }))
  if (kind === "agent") {
    const links = new Map(database.listAgentIdentityMap().map((row) => [String(row.historical_entity_id), row]))
    for (const row of rows) {
      const link = links.get(String(row.internal_id))
      if (link) Object.assign(row, { reconciled_to_id: link.current_entity_id, reconciled_to_name: link.current_name, reconciliation_reason: link.reason })
    }
  }
  return rows
    .sort((left, right) => Number(right.requests ?? 0) - Number(left.requests ?? 0)
      || String(left.display_name ?? left.raw_id ?? "").localeCompare(String(right.display_name ?? right.raw_id ?? "")))
}

function contentType(path: string): string {
  if (path.endsWith(".css")) return "text/css; charset=utf-8"
  if (path.endsWith(".js")) return "text/javascript; charset=utf-8"
  return "text/html; charset=utf-8"
}

export function createDashboardHandler(database: UsageDatabase, port = DEFAULT_PORT) {
  return async (request: Request): Promise<Response> => {
    const url = new URL(request.url)
    const method = request.method.toUpperCase()
    try {
      if (method === "GET" && url.pathname === "/api/health") {
        const integrity = database.integrityCheck()
        const foreignKeys = database.foreignKeyCheck()
        return json({
          status: integrity.length === 1 && integrity[0] === "ok" && foreignKeys.length === 0 ? "ok" : "error",
          integrity,
          foreignKeys: foreignKeys.length,
          migrations: database.getMigrationVersions(),
          inferenceRequests: database.countInferenceRequests(),
          toolExecutions: database.countToolExecutions(),
          discoveryRuns: database.countDiscoveryRuns(),
        })
      }
      if (method === "GET" && url.pathname === "/api/overview") {
        return json(database.analytics.overview(filterFrom(url)))
      }
      if (method === "GET" && url.pathname === "/api/series") {
        const requested = url.searchParams.get("granularity")
        const granularity = requested === "hour" || requested === "month" ? requested : "day"
        return json(database.analytics.series({ ...filterFrom(url), granularity }))
      }
      if (method === "GET" && url.pathname === "/api/entities") {
        const kind = url.searchParams.get("kind")
        if (kind !== "agent" && kind !== "provider" && kind !== "model") return json({ error: "unsupported entity kind" }, 400)
        return json(entityRows(database, kind, filterFrom(url)))
      }
      if (method === "GET" && url.pathname === "/api/requests") {
        return json(requestPage(database, url))
      }
      if (method === "GET" && url.pathname === "/api/tasks") {
        return json(database.analytics.tasks(filterFrom(url)))
      }
      if (method === "GET" && url.pathname === "/api/pricing") {
        return json(database.listPricingVersions())
      }
      if (method === "GET" && url.pathname === "/api/quotas") {
        return json(database.listQuotaStatus())
      }
      if (method === "GET" && url.pathname === "/api/agents/identities") {
        return json(database.listAgentIdentityMap())
      }
      if (method === "GET" && url.pathname === "/api/forecast") {
        return json({ settings: database.insights.getForecastSettings(), forecast: database.insights.forecast() })
      }
      if (method === "GET" && url.pathname === "/api/benchmarks") {
        return json(database.insights.benchmarkResults())
      }
      if (method === "GET" && url.pathname === "/api/recommendations") {
        return json(database.insights.recommendations())
      }
      if (method === "GET" && url.pathname === "/api/export") {
        const format = url.searchParams.get("format")
        if (format !== "csv" && format !== "json") return json({ error: "format must be csv or json" }, 400)
        const rows: Record<string, unknown>[] = []
        for (let offset = 0; offset < 50_000; offset += 500) {
          const page = database.analytics.requests({ ...filterFrom(url), limit: 500, offset })
          rows.push(...page)
          if (page.length < 500) break
        }
        if (rows.length === 50_000 && database.analytics.requests({ ...filterFrom(url), limit: 1, offset: 50_000 }).length) {
          return json({ error: "export exceeds 50,000 rows; narrow the date or entity filters" }, 413)
        }
        if (format === "json") return response(JSON.stringify(rows), 200, {
          "content-type": "application/json; charset=utf-8",
          "content-disposition": "attachment; filename=opencode-usage.json",
        })
        const fields = rows.length ? Object.keys(rows[0]) : ["request_id"]
        const csv = [fields.map(safeCsv).join(","), ...rows.map((row) => fields.map((field) => safeCsv(row[field])).join(","))].join("\r\n")
        return response(csv, 200, {
          "content-type": "text/csv; charset=utf-8",
          "content-disposition": "attachment; filename=opencode-usage.csv",
        })
      }
      if (method === "POST") {
        assertSameOrigin(request, url, port)
        if (url.pathname === "/api/pricing") {
          const body = await parseBody(request)
          const version = { ...body, pricingVersionId: typeof body.pricingVersionId === "string" ? body.pricingVersionId : randomUUID() }
          const id = database.addPricingVersion(version as unknown as PricingVersion)
          const calculated = database.calculateRequestCosts()
          database.analytics.rebuildDailyAggregates()
          return json({ pricingVersionId: id, recalculatedRequests: calculated }, 201)
        }
        if (url.pathname === "/api/quotas") {
          const body = await parseBody(request)
          const id = database.addQuotaLimit(body as never)
          return json({ quotaLimitId: id }, 201)
        }
        if (url.pathname === "/api/agents/reconcile") {
          const body = await parseBody(request)
          database.reconcileEntityIdentity(
            String(body.historicalEntityId ?? ""),
            String(body.currentEntityId ?? ""),
            String(body.reason ?? "user_confirmed_identity"),
          )
          return json({ reconciled: true }, 201)
        }
        if (url.pathname === "/api/costs/recalculate") {
          const body = await parseBody(request)
          const calculated = database.calculateRequestCosts({
            from: typeof body.from === "string" ? body.from : undefined,
            until: typeof body.until === "string" ? body.until : undefined,
          })
          database.analytics.rebuildDailyAggregates()
          return json({ calculatedRequests: calculated })
        }
        if (url.pathname === "/api/forecast/settings") {
          const body = await parseBody(request)
          database.insights.saveForecastSettings({
            monthlyTokenBudget: body.monthlyTokenBudget === null || body.monthlyTokenBudget === "" ? null : Number(body.monthlyTokenBudget),
            monthlyFinancialBudget: body.monthlyFinancialBudget === null || body.monthlyFinancialBudget === "" ? null : Number(body.monthlyFinancialBudget),
            budgetCurrency: body.budgetCurrency === null || body.budgetCurrency === "" ? null : String(body.budgetCurrency).toUpperCase(),
            activityChangePercent: Number(body.activityChangePercent),
            assumedInputShare: Number(body.assumedInputShare),
            assumedCacheHitRatio: Number(body.assumedCacheHitRatio),
          })
          return json(database.insights.getForecastSettings())
        }
        if (url.pathname === "/api/benchmarks") {
          const body = await parseBody(request)
          const result = database.insights.addBenchmarkResult({
            taskDefinitionKey: String(body.taskDefinitionKey ?? ""),
            taskFingerprint: String(body.taskFingerprint ?? ""),
            toolsetFingerprint: String(body.toolsetFingerprint ?? ""),
            providerId: String(body.providerId ?? ""), modelId: String(body.modelId ?? ""),
            durationMs: body.durationMs === null || body.durationMs === "" ? null : Number(body.durationMs),
            inputTokens: body.inputTokens === null || body.inputTokens === "" ? null : Number(body.inputTokens),
            outputTokens: body.outputTokens === null || body.outputTokens === "" ? null : Number(body.outputTokens),
            calculatedCost: body.calculatedCost === null || body.calculatedCost === "" ? null : Number(body.calculatedCost),
            currency: body.currency === null || body.currency === "" ? null : String(body.currency).toUpperCase(),
            costSource: String(body.costSource ?? "manual_entry"),
            outcome: body.outcome as "success" | "failure" | "incomplete",
            testPassed: body.testPassed === null || body.testPassed === undefined ? null : body.testPassed === true,
            accepted: body.accepted === null || body.accepted === undefined ? null : body.accepted === true,
            reviewerScore: body.reviewerScore === null || body.reviewerScore === "" ? null : Number(body.reviewerScore),
            failureClass: body.failureClass === null || body.failureClass === "" ? null : String(body.failureClass),
            source: String(body.source ?? "manual_observation"),
            recordedAt: typeof body.recordedAt === "string" ? body.recordedAt : new Date().toISOString(),
          })
          return json(result, 201)
        }
        if (url.pathname === "/api/recommendations/generate") {
          const body = await parseBody(request)
          const count = database.insights.generateRecommendations({
            taskDefinitionKey: String(body.taskDefinitionKey ?? ""),
            currentProviderId: String(body.currentProviderId ?? ""),
            currentModelId: String(body.currentModelId ?? ""),
          })
          return json({ recommendationsCreated: count }, 201)
        }
        const recommendationMatch = /^\/api\/recommendations\/([a-f0-9-]+)\/(archive|dismiss)$/.exec(url.pathname)
        if (recommendationMatch) {
          database.insights.archiveRecommendation(recommendationMatch[1]!, recommendationMatch[2] === "archive" ? "archived" : "dismissed")
          return json({ updated: true })
        }
      }

      if (method === "GET" && (url.pathname === "/" || url.pathname.startsWith("/assets/"))) {
        const asset = url.pathname === "/" ? "index.html" : url.pathname.slice("/assets/".length)
        if (!/^[a-zA-Z0-9_.-]+$/.test(asset)) return response("Not found", 404)
        const file = Bun.file(new URL(`./public/${asset}`, import.meta.url))
        if (!await file.exists()) return response("Not found", 404)
        return response(file, 200, { "content-type": contentType(asset) })
      }
      return json({ error: "not found" }, 404)
    } catch (error) {
      const status = error instanceof TypeError || error instanceof SyntaxError ? 400 : 500
      return json({ error: status === 400 ? "invalid request" : "dashboard request failed" }, status)
    }
  }
}

export function startDashboard(options: { port?: number } = {}) {
  const port = options.port ?? Number(process.env.OPENCODE_OBSERVABILITY_PORT ?? DEFAULT_PORT)
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new TypeError("dashboard port is invalid")
  const database = new UsageDatabase(join(observabilityDirectory(), "usage.sqlite3"))
  const handler = createDashboardHandler(database, port)
  const server = Bun.serve({ hostname: "127.0.0.1", port, fetch: handler })
  console.info(`[opencode-dev-observability] dashboard listening at ${server.url}`)
  const stop = () => {
    server.stop(true)
    database.close()
  }
  process.on("SIGINT", stop)
  process.on("SIGTERM", stop)
  return { server, database, stop }
}

if (import.meta.main) startDashboard()
