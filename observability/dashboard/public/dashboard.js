import { chart, decimal, inputField, integer, legend, money, node, percent, selectField, table } from "./dashboard-ui.js"
import { renderInsights } from "./dashboard-insights.js"

const $ = (selector) => document.querySelector(selector)
const content = $("#content")
const notice = $("#notice")
const nav = [...document.querySelectorAll("[data-page]")]
const state = { page: "overview", granularity: "day", filters: {}, showHistoricalAgents: true, requestOffset: 0 }

const TITLES = {
  overview: "Usage overview", consumption: "Consumption trends", agents: "Agent analytics",
  providers: "Provider analytics", models: "Model analytics", sessions: "Sessions and tasks",
  economics: "Pricing and quotas", planning: "Forecast and benchmarks",
}

function showNotice(message) {
  notice.hidden = !message
  notice.textContent = message ?? ""
}

async function getJson(path) {
  const response = await fetch(path, { headers: { accept: "application/json" }, cache: "no-store" })
  if (!response.ok) throw new Error(`Request failed (${response.status})`)
  return response.json()
}

async function postJson(path, body) {
  const response = await fetch(path, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify(body),
    cache: "no-store",
  })
  const value = await response.json().catch(() => ({}))
  if (!response.ok) throw new Error(value.error ?? `Request failed (${response.status})`)
  return value
}

function query(params = {}) {
  const values = new URLSearchParams()
  const range = getRange()
  for (const [key, value] of Object.entries({ ...range, ...state.filters, ...params })) {
    if (value !== undefined && value !== null && value !== "") values.set(key, String(value))
  }
  return values.toString()
}

function getRange() {
  const selection = $("#range").value
  if (selection === "all") return {}
  if (selection === "custom") {
    return { from: $("#from").value || undefined, until: $("#until").value ? addDays($("#until").value, 1) : undefined }
  }
  const until = new Date()
  const from = new Date(until)
  const days = selection === "24h" ? 1 : selection === "7d" ? 7 : selection === "30d" ? 30 : selection === "90d" ? 90 : 365
  from.setTime(until.getTime() - (selection === "24h" ? 24 * 60 * 60_000 : days * 86_400_000))
  return { from: from.toISOString(), until: until.toISOString() }
}

function addDays(date, days) {
  const value = new Date(`${date}T00:00:00.000Z`)
  value.setUTCDate(value.getUTCDate() + days)
  return value.toISOString()
}

function previousRange(range) {
  if (!range.from || !range.until) return null
  const start = new Date(range.from).getTime()
  const end = new Date(range.until).getTime()
  const duration = end - start
  return { from: new Date(start - duration).toISOString(), until: new Date(start).toISOString() }
}

function metric(label, value, note = "") {
  const card = node("article", "card")
  card.append(node("span", "metric-label", label), node("strong", "metric-value", value), node("span", "metric-note", note))
  return card
}

function panel(title, child) {
  const box = node("section", "panel")
  box.append(node("h2", "", title), child)
  return box
}

function comparisonNote(current, previous, field) {
  if (!previous || previous[field] === null || previous[field] === undefined || Number(previous[field]) === 0 || current[field] === null || current[field] === undefined) return "No comparable prior data"
  const delta = (Number(current[field]) - Number(previous[field])) / Math.abs(Number(previous[field]))
  const note = `${delta >= 0 ? "+" : ""}${decimal(delta * 100, 1)}% vs previous period`
  return note
}

async function renderOverview() {
  const filters = getRange()
  const current = await getJson(`/api/overview?${query()}`)
  let previous = null
  if ($("#compare").checked) {
    const range = previousRange(filters)
    if (range) {
      const params = new URLSearchParams()
      for (const [key, value] of Object.entries({ ...range, ...state.filters })) {
        if (value !== undefined && value !== null && value !== "") params.set(key, String(value))
      }
      previous = await getJson(`/api/overview?${params}`)
    }
  }
  const metrics = node("div", "grid metrics")
  const cacheReadRatio = current.cache_read_tokens !== null && current.input_tokens !== null && Number(current.input_tokens) > 0
    ? Number(current.cache_read_tokens) / Number(current.input_tokens) : null
  const averageTokens = current.input_tokens !== null && current.output_tokens !== null && Number(current.requests) > 0
    ? (Number(current.input_tokens) + Number(current.output_tokens)) / Number(current.requests) : null
  const errorRate = Number(current.requests) > 0 && current.error_requests !== null
    ? Number(current.error_requests) / Number(current.requests) : null
  metrics.append(
    metric("Input tokens", integer(current.input_tokens), comparisonNote(current, previous, "input_tokens")),
    metric("Output tokens", integer(current.output_tokens), comparisonNote(current, previous, "output_tokens")),
    metric("Cache read tokens", integer(current.cache_read_tokens), "Provider counter; cache-hit semantics vary by route"),
    metric("Cache read / input", percent(cacheReadRatio), "Counter ratio only; not normalized across providers"),
    metric("Requests", integer(current.requests), comparisonNote(current, previous, "requests")),
    metric("Average tokens / request", integer(averageTokens), "Input plus output when both counters are known"),
    metric("Error rate", percent(errorRate), `${integer(current.error_requests)} failed inference requests`),
    metric("Calculated cost", current.calculated_costs.map((entry) => `${money(entry.amount, entry.currency)} · ${entry.calculated_requests} requests`).join(" / ") || "Unknown", "Versioned price catalogue; currencies kept separate"),
    metric("Runtime reported amount", current.actual_runtime_reported_amounts.map((entry) => `${money(entry.amount, entry.currency)} · ${entry.requests} requests`).join(" / ") || "Not reported", "OpenCode runtime value, not a verified provider invoice"),
    metric("Average latency", current.average_latency_ms === null ? "—" : `${decimal(current.average_latency_ms, 0)} ms`, "Reported assistant message duration"),
    metric("Usage completeness", percent(current.usage_coverage), `${integer(current.complete_usage_requests)} of ${integer(current.requests)} requests have complete token fields`),
  )
  const left = node("div", "panel")
  left.append(node("h2", "", "Input and output over time"))
  const series = await getJson(`/api/series?${query({ granularity: state.granularity })}`)
  if (series.length) left.append(chart(series), legend())
  else left.append(node("div", "empty", "No persisted request data is available for this range."))
  const right = node("div", "panel")
  right.append(node("h2", "", "Data coverage"))
  const completeness = node("p", "", `Complete usage: ${integer(current.complete_usage_requests)} requests`)
  right.append(completeness, node("p", "", `Input known: ${integer(current.input_known_requests)} · Output known: ${integer(current.output_known_requests)}`), node("p", "", `Rate-limit errors: ${integer(current.rate_limit_errors)}`), node("p", "subtle", "Unknown counters remain unknown. Estimated and runtime-reported costs are kept separate."))
  const lower = node("div", "grid section-grid")
  lower.append(left, right)
  content.replaceChildren(metrics, lower)
}

async function renderConsumption() {
  const controls = node("div", "table-actions")
  const label = node("label", "", "Granularity ")
  const select = node("select")
  for (const [value, text] of [["hour", "Hour"], ["day", "Day"], ["month", "Month"]]) {
    const option = node("option", "", text); option.value = value; option.selected = state.granularity === value; select.append(option)
  }
  select.addEventListener("change", () => { state.granularity = select.value; render().catch(showFailure) })
  label.append(select); controls.append(label)
  const rows = await getJson(`/api/series?${query({ granularity: state.granularity })}`)
  const box = node("div", "panel")
  box.append(node("h2", "", "Token counters by time bucket"), controls)
  if (rows.length) box.append(chart(rows), legend())
  else box.append(node("div", "empty", "No stored token usage is available for this range."))
  const tableBox = node("div", "panel")
  tableBox.append(node("h2", "", "Buckets"), table([
    { key: "bucket", label: "Period" }, { key: "requests", label: "Requests", numeric: true },
    { key: "input_tokens", label: "Input tokens", numeric: true }, { key: "output_tokens", label: "Output tokens", numeric: true },
    { key: "cache_read_tokens", label: "Cache read", numeric: true }, { key: "cache_write_tokens", label: "Cache write", numeric: true },
  ], rows.map((row) => ({ ...row, requests: integer(row.requests), input_tokens: integer(row.input_tokens), output_tokens: integer(row.output_tokens), cache_read_tokens: integer(row.cache_read_tokens), cache_write_tokens: integer(row.cache_write_tokens) }))))
  const grid = node("div", "grid section-grid"); grid.append(box, tableBox); content.replaceChildren(grid)
}

function showUnderlyingRequests(filter) {
  state.filters = { ...state.filters, ...filter }
  state.requestOffset = 0
  renderRequestTable().catch(showFailure)
}

async function renderEntities(kind) {
  const rows = await getJson(`/api/entities?${query({ kind })}`)
  let columns
  if (kind === "agent") columns = [
    { key: "display_name", label: "Agent" },
    { key: "source", label: "Discovery", render: (row) => row.reconciled_to_name ? `Reconciled into ${row.reconciled_to_name}` : row.retired_at ? "Historical" : row.source },
    { key: "configured_provider_id", label: "Configured provider" },
    { key: "configured_model_id", label: "Configured model" },
    { key: "requests", label: "Requests", numeric: true, render: (row) => integer(row.requests) },
    { key: "input_tokens", label: "Input tokens", numeric: true, render: (row) => integer(row.input_tokens) },
    { key: "output_tokens", label: "Output tokens", numeric: true, render: (row) => integer(row.output_tokens) },
    { key: "average_latency_ms", label: "Avg latency", numeric: true, render: (row) => row.average_latency_ms === null ? "—" : `${decimal(row.average_latency_ms, 0)} ms` },
  ]
  else if (kind === "provider") columns = [
    { key: "display_name", label: "Provider" }, { key: "raw_id", label: "Provider ID" },
    { key: "requests", label: "Requests", numeric: true, render: (row) => integer(row.requests) },
    { key: "input_tokens", label: "Input tokens", numeric: true, render: (row) => integer(row.input_tokens) },
    { key: "output_tokens", label: "Output tokens", numeric: true, render: (row) => integer(row.output_tokens) },
    { key: "rate_limit_errors", label: "Rate limits", numeric: true, render: (row) => integer(row.rate_limit_errors) },
  ]
  else columns = [
    { key: "display_name", label: "Model" }, { key: "provider_id", label: "Provider" }, { key: "raw_id", label: "Model ID" },
    { key: "requests", label: "Requests", numeric: true, render: (row) => integer(row.requests) },
    { key: "input_tokens", label: "Input tokens", numeric: true, render: (row) => integer(row.input_tokens) },
    { key: "output_tokens", label: "Output tokens", numeric: true, render: (row) => integer(row.output_tokens) },
    { key: "cache_read_tokens", label: "Cache read", numeric: true, render: (row) => integer(row.cache_read_tokens) },
  ]
  const action = kind === "agent" ? (row) => showUnderlyingRequests({ agentId: row.internal_id })
    : kind === "provider" ? (row) => showUnderlyingRequests({ providerId: row.raw_id })
      : (row) => showUnderlyingRequests({ providerId: row.provider_id, modelId: row.model_id ?? row.raw_id })
  const visibleRows = kind === "agent" && !state.showHistoricalAgents
    ? rows.filter((row) => !row.retired_at && !row.reconciled_to_id)
    : rows
  const inventory = table(columns, visibleRows, { action, empty: `No ${kind} records have been discovered yet.` })
  if (kind !== "agent") { content.replaceChildren(inventory); return }
  const reconciliation = await agentIdentityForm(rows)
  const controls = node("div", "table-actions")
  const toggleLabel = node("label", "compare", "Show merged and retired agent history")
  const toggle = node("input"); toggle.type = "checkbox"; toggle.checked = state.showHistoricalAgents
  toggle.addEventListener("change", () => { state.showHistoricalAgents = toggle.checked; renderEntities("agent").catch(showFailure) })
  toggleLabel.prepend(toggle); controls.append(toggleLabel)
  content.replaceChildren(controls, inventory, reconciliation)
}

async function agentIdentityForm(rows) {
  const links = await getJson("/api/agents/identities")
  const panel = node("section", "panel")
  panel.append(node("h2", "", "Agent identity reconciliation"),
    node("p", "", "Link an earlier or duplicate identity to its canonical same-name identity. Links preserve original configuration history and keep usage attached to the canonical agent."))
  if (links.length) {
    panel.append(table([
      { key: "historical_name", label: "Merged name" }, { key: "current_name", label: "Canonical name" },
      { key: "reason", label: "Reason" }, { key: "reconciled_at", label: "Linked at" },
    ], links))
  }
  const historical = rows.filter((row) => row.retired_at && !row.reconciled_to_id)
  const current = rows.filter((row) => !row.retired_at && !row.reconciled_to_id)
  if (!historical.length || !current.length) {
    panel.append(node("div", "empty", "Reconciliation needs both an unmatched historical agent and a currently configured or observed agent."))
    return panel
  }
  const form = node("form", "form-grid")
  const oldEntity = selectField("Historical identity", historical.map((row) => [row.internal_id, row.display_name]))
  const newEntity = selectField("Current identity", current.map((row) => [row.internal_id, row.display_name]))
  const reason = inputField("Reason", "reason", "verified_rename", "text")
  form.append(oldEntity.wrap, newEntity.wrap, reason.wrap)
  const submit = node("button", "primary", "Link identities"); submit.type = "submit"; form.append(submit)
  const message = node("div", "form-message"); form.append(message)
  form.addEventListener("submit", async (event) => {
    event.preventDefault()
    try {
      await postJson("/api/agents/reconcile", {
        historicalEntityId: oldEntity.select.value, currentEntityId: newEntity.select.value,
        reason: reason.input.value.trim(),
      })
      message.textContent = "Identity link recorded; historical data remains preserved."
      await renderEntities("agent")
    } catch (error) { message.textContent = error.message }
  })
  panel.append(form)
  return panel
}

async function renderTasks() {
  const rows = await getJson(`/api/tasks?${query()}`)
  const rowsWithMeaning = rows.map((row) => ({
    ...row,
    scope: "Parent plus descendant sessions",
    root_session_id: `${String(row.root_session_id ?? "").slice(0, 14)}…`,
    sessions: integer(row.sessions), requests: integer(row.requests),
    input_tokens: integer(row.input_tokens), output_tokens: integer(row.output_tokens),
    cache_read_tokens: integer(row.cache_read_tokens), cache_write_tokens: integer(row.cache_write_tokens),
    error_requests: integer(row.error_requests),
  }))
  content.replaceChildren(table([
    { key: "root_session_id", label: "Root session" }, { key: "scope", label: "Accounting scope" },
    { key: "sessions", label: "Sessions", numeric: true }, { key: "requests", label: "Requests", numeric: true },
    { key: "input_tokens", label: "Input tokens", numeric: true }, { key: "output_tokens", label: "Output tokens", numeric: true },
    { key: "cache_read_tokens", label: "Cache read", numeric: true }, { key: "error_requests", label: "Errors", numeric: true },
  ], rowsWithMeaning, { empty: "No parent and child session groups are available yet." }))
}

async function renderRequestTable(offset = 0, box = null) {
  const rows = await getJson(`/api/requests?${query({ limit: 100, offset })}`)
  const section = box ?? node("section", "panel")
  if (!box) section.append(node("h2", "", "Underlying inference requests"))
  section.append(table([
    { key: "started_at", label: "Started" }, { key: "agent_name_snapshot", label: "Agent" },
    { key: "provider_id", label: "Provider" }, { key: "model_id", label: "Model" },
    { key: "status", label: "Status" }, { key: "input_tokens_reported", label: "Input", numeric: true, render: (row) => integer(row.input_tokens_reported) },
    { key: "output_tokens_reported", label: "Output", numeric: true, render: (row) => integer(row.output_tokens_reported) },
    { key: "usage_completeness", label: "Coverage" }, { key: "error_category", label: "Error category" },
  ], rows))
  if (rows.length === 100) {
    const actions = node("div", "table-actions")
    const next = node("button", "small-button", "Load next 100 requests")
    next.type = "button"
    next.addEventListener("click", () => { next.disabled = true; renderRequestTable(offset + 100, section).catch(showFailure) })
    actions.append(next)
    section.append(actions)
  }
  if (!box) content.append(section)
}

async function renderEconomics() {
  const [prices, quotas, providers, models] = await Promise.all([
    getJson("/api/pricing"), getJson("/api/quotas"), getJson("/api/entities?kind=provider"), getJson("/api/entities?kind=model"),
  ])
  const pricingPanel = node("section", "panel")
  pricingPanel.append(node("h2", "", "Add a verified route price"), node("p", "", "Enter a price source and effective date. Unknown fields remain unknown. No catalog prices are assumed."))
  const priceForm = node("form", "form-grid")
  const providerSelect = selectField("Provider route", providers.map((item) => [item.raw_id, item.display_name ?? item.raw_id]))
  const modelSelect = selectField("Model", models.map((item) => [`${item.provider_id}\0${item.raw_id}`, `${item.provider_id} / ${item.display_name ?? item.raw_id}`]))
  modelSelect.select.addEventListener("change", () => { providerSelect.select.value = modelSelect.select.value.split("\0")[0] ?? "" })
  priceForm.append(providerSelect.wrap, modelSelect.wrap)
  const currency = inputField("Currency (ISO 4217)", "currency", "USD", "text")
  const effective = inputField("Effective from (UTC)", "effectiveFrom", new Date().toISOString().slice(0, 10), "date")
  const inputRate = inputField("Input per million", "input", "", "number")
  const outputRate = inputField("Output per million", "output", "", "number")
  const cacheRead = inputField("Cache read per million", "cacheRead", "", "number")
  const cacheWrite = inputField("Cache write per million", "cacheWrite", "", "number")
  const reasoning = inputField("Reasoning per million", "reasoning", "", "number")
  const fixed = inputField("Fixed request fee (blank = unknown)", "fixedRequestFee", "", "number")
  const source = inputField("Source or documentation URL", "source", "", "text", true)
  for (const field of [currency, effective, inputRate, outputRate, cacheRead, cacheWrite, reasoning, fixed, source]) priceForm.append(field.wrap)
  const cacheReadMode = selectField("Cache read billing semantics", [["unknown", "Unknown"], ["included_in_input", "Included in input counter"], ["separately_billed", "Separately billed"]])
  cacheReadMode.select.name = "cacheReadAccounting"
  const cacheWriteMode = selectField("Cache write billing semantics", [["unknown", "Unknown"], ["included_in_input", "Included in input counter"], ["separately_billed", "Separately billed"]])
  cacheWriteMode.select.name = "cacheWriteAccounting"
  const reasoningMode = selectField("Reasoning billing", [["included_in_output", "Included in output"], ["separately_priced", "Separate rate"], ["unknown", "Unknown"]])
  reasoningMode.select.name = "reasoningBilling"
  priceForm.append(cacheReadMode.wrap, cacheWriteMode.wrap, reasoningMode.wrap)
  const submit = node("button", "primary", "Save price version"); submit.type = "submit"; priceForm.append(submit)
  const message = node("div", "form-message"); priceForm.append(message)
  priceForm.addEventListener("submit", async (event) => {
    event.preventDefault()
    try {
      const provider = providerSelect.select.value
      const [modelProvider, model] = modelSelect.select.value.split("\0")
      if (!provider || !model || provider !== modelProvider) throw new Error("Select a model belonging to the selected provider.")
      const value = (field) => field.value.trim() === "" ? null : Number(field.value)
      const body = {
        providerId: provider, modelId: model, currency: currency.input.value.trim().toUpperCase(),
        effectiveFrom: `${effective.input.value}T00:00:00.000Z`, effectiveUntil: null,
        ratesPerMillion: { input: value(inputRate.input), output: value(outputRate.input), cacheRead: value(cacheRead.input), cacheWrite: value(cacheWrite.input), reasoning: value(reasoning.input) },
        cacheReadAccounting: cacheReadMode.select.value, cacheWriteAccounting: cacheWriteMode.select.value,
        cacheReadTokensIncludedInInput: cacheReadMode.select.value === "included_in_input",
        cacheWriteTokensIncludedInInput: cacheWriteMode.select.value === "included_in_input",
        reasoningBilling: reasoningMode.select.value, fixedRequestFee: value(fixed.input),
        source: source.input.value.trim(), verifiedAt: new Date().toISOString(),
      }
      const result = await postJson("/api/pricing", body)
      message.textContent = `Saved version ${result.pricingVersionId}; recalculated ${result.recalculatedRequests} requests.`
      await renderEconomics()
    } catch (error) { message.textContent = error.message }
  })
  pricingPanel.append(priceForm)

  const quotaPanel = node("section", "panel")
  quotaPanel.append(node("h2", "", "Add an explicit shared quota"), node("p", "", "Use a non-secret scope alias such as a shared account or organization name. The dashboard never assumes per-model limits."))
  const quotaForm = node("form", "form-grid")
  const scopeType = selectField("Scope", [["provider_account", "Provider account"], ["organization", "Organization"], ["project", "Project"], ["api_key_alias", "API key alias"], ["model", "Model"], ["shared_pool", "Shared pool"], ["subscription", "Subscription"]]); scopeType.select.name = "scopeType"
  const scopeKey = inputField("Non-secret scope alias", "scopeKey", "", "text")
  const category = selectField("Limit category", [["requests", "Requests"], ["tokens", "Tokens"], ["credits", "Credits"]]); category.select.name = "category"
  const amount = inputField("Limit amount", "limitAmount", "", "number")
  const unit = inputField("Unit", "unit", "tokens/day", "text")
  const period = inputField("Period seconds (optional)", "periodSeconds", "", "number")
  const quotaProvider = selectField("Provider (optional)", [["", "Unknown / shared"] , ...providers.map((item) => [item.raw_id, item.display_name ?? item.raw_id])])
  const quotaModel = selectField("Model (optional)", [["", "Shared across models"], ...models.map((item) => [`${item.provider_id}\0${item.raw_id}`, `${item.provider_id} / ${item.display_name ?? item.raw_id}`])])
  quotaModel.select.addEventListener("change", () => {
    const selectedRoute = quotaModel.select.value.split("\0")
    if (selectedRoute.length === 2) quotaProvider.select.value = selectedRoute[0] ?? ""
  })
  const timezone = inputField("Reset timezone (optional)", "resetTimezone", "", "text")
  const confidence = selectField("Evidence", [["manual", "Manual"], ["verified", "Verified"], ["inferred", "Inferred"], ["unknown", "Unknown"]]); confidence.select.name = "confidence"
  const quotaSource = inputField("Source", "source", "", "text")
  for (const field of [scopeType.wrap, scopeKey.wrap, category.wrap, amount.wrap, unit.wrap, period.wrap, quotaProvider.wrap, quotaModel.wrap, timezone.wrap, confidence.wrap, quotaSource.wrap]) quotaForm.append(field)
  const quotaSubmit = node("button", "primary", "Save quota"); quotaSubmit.type = "submit"; quotaForm.append(quotaSubmit)
  const quotaMessage = node("div", "form-message"); quotaForm.append(quotaMessage)
  quotaForm.addEventListener("submit", async (event) => {
    event.preventDefault()
    try {
      const body = {
        scopeType: scopeType.select.value, scopeKey: scopeKey.input.value.trim(), providerId: quotaProvider.select.value || null,
        modelId: quotaModel.select.value ? quotaModel.select.value.split("\0")[1] : null, category: category.select.value, limitAmount: Number(amount.input.value),
        unit: unit.input.value.trim(), periodSeconds: period.input.value.trim() ? Number(period.input.value) : null,
        resetTimezone: timezone.input.value.trim() || null, source: quotaSource.input.value.trim(), confidence: confidence.select.value,
        verifiedAt: new Date().toISOString(),
      }
      const selectedModel = quotaModel.select.value.split("\0")
      if (selectedModel.length === 2 && quotaProvider.select.value && quotaProvider.select.value !== selectedModel[0]) {
        throw new Error("Selected model belongs to a different provider.")
      }
      if (selectedModel.length === 2) body.providerId = selectedModel[0]
      await postJson("/api/quotas", body)
      quotaMessage.textContent = "Quota saved with its source and confidence."
      await renderEconomics()
    } catch (error) { quotaMessage.textContent = error.message }
  })
  quotaPanel.append(quotaForm)

  const priceTable = node("section", "panel")
  priceTable.append(node("h2", "", "Price history"), table([
    { key: "providerId", label: "Provider" }, { key: "modelId", label: "Model" }, { key: "effectiveFrom", label: "Effective from" },
    { key: "currency", label: "Currency" }, { key: "source", label: "Source" },
  ], prices, { empty: "No verified or manually entered prices yet. Costs remain unknown until a price is added." }))
  const quotaTable = node("section", "panel")
  quotaTable.append(node("h2", "", "Quota positions"), table([
    { key: "scope_key", label: "Scope alias" }, { key: "scope_type", label: "Scope" }, { key: "category", label: "Category" },
    { key: "limit_amount", label: "Limit", numeric: true }, { key: "observed_used_amount", label: "Observed used", numeric: true },
    { key: "observed_remaining_amount", label: "Reported remaining", numeric: true },
    { key: "confidence", label: "Limit evidence" }, { key: "observation_confidence", label: "Usage evidence" },
  ], quotas, { empty: "No quotas have been configured or observed." }))
  const layout = node("div", "grid forms"); layout.append(pricingPanel, quotaPanel)
  content.replaceChildren(layout, priceTable, quotaTable)
}

async function render() {
  showNotice("")
  $("#page-title").textContent = TITLES[state.page]
  nav.forEach((button) => button.classList.toggle("active", button.dataset.page === state.page))
  updateExports()
  content.replaceChildren(node("div", "empty", "Loading stored metadata…"))
  try {
    if (state.page === "overview") await renderOverview()
    else if (state.page === "consumption") await renderConsumption()
    else if (state.page === "agents" || state.page === "providers" || state.page === "models") await renderEntities(state.page.slice(0, -1))
    else if (state.page === "sessions") await renderTasks()
    else if (state.page === "economics") await renderEconomics()
    else await renderInsights(content, getJson, postJson)
  } catch (error) {
    content.replaceChildren(node("div", "empty", "Dashboard data is not available yet."))
    showNotice(error.message)
  }
}

function updateExports() {
  const suffix = query()
  $("#csv-export").href = `/api/export?format=csv&${suffix}`
  $("#json-export").href = `/api/export?format=json&${suffix}`
}

function showFailure(error) { showNotice(error.message) }

async function fillFilters() {
  const [agents, providers, models] = await Promise.all([
    getJson("/api/entities?kind=agent"), getJson("/api/entities?kind=provider"), getJson("/api/entities?kind=model"),
  ])
  const fill = (select, rows, key, label) => {
    const previous = select.value
    select.replaceChildren(node("option", "", `All ${label}`))
    select.firstElementChild.value = ""
    rows.forEach((row) => {
      const option = node("option", "", row.display_name ?? row.raw_id ?? "Unknown")
      option.value = (typeof key === "function" ? key(row) : row[key]) ?? ""
      select.append(option)
    })
    select.value = previous
  }
  fill($("#agent-filter"), agents, "internal_id", "agents")
  fill($("#provider-filter"), providers, "raw_id", "providers")
  fill($("#model-filter"), models, (row) => `${row.provider_id}\0${row.model_id ?? row.raw_id}`, "models")
  $("#model-filter").addEventListener("change", () => {
    const selected = $("#model-filter").value.split("\0")
    if (selected.length === 2) $("#provider-filter").value = selected[0] ?? ""
  })
  $("#provider-filter").addEventListener("change", () => { $("#model-filter").value = "" })
}

async function updateHealth() {
  try {
    const health = await getJson("/api/health")
    $("#health-dot").parentElement.classList.toggle("ok", health.status === "ok" && health.foreignKeys === 0)
    $("#health-label").textContent = `${integer(health.inferenceRequests)} stored requests`
  } catch {
    $("#health-label").textContent = "Waiting for collector database"
  }
}

nav.forEach((button) => button.addEventListener("click", () => { state.page = button.dataset.page; render().catch(showFailure) }))
$("#range").addEventListener("change", () => {
  const custom = $("#range").value === "custom"
  $("#from").disabled = !custom; $("#until").disabled = !custom
})
$("#apply-filters").addEventListener("click", () => {
  const selectedModel = $("#model-filter").value.split("\0")
  state.filters = {
    agentId: $("#agent-filter").value || undefined,
    providerId: selectedModel.length === 2 ? selectedModel[0] : $("#provider-filter").value || undefined,
    modelId: selectedModel.length === 2 ? selectedModel[1] : undefined,
  }
  render().catch(showFailure)
})

fillFilters().then(updateHealth).then(render).catch(showFailure)
setInterval(updateHealth, 30_000)
