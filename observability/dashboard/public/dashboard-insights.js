import { decimal, inputField, integer, money, node, percent, selectField, table } from "./dashboard-ui.js"

function numberField(label, name, value, type = "number") {
  return inputField(label, name, value ?? "", type)
}

function ratioField(label, name, value) {
  return inputField(label, name, value, "number")
}

function routeOptions(models) {
  return models.map((model) => [`${model.provider_id}\0${model.raw_id}`, `${model.provider_id} / ${model.display_name ?? model.raw_id}`])
}

export async function renderInsights(content, getJson, postJson) {
  const [forecastData, benchmarks, recommendations, models, providers] = await Promise.all([
    getJson("/api/forecast"), getJson("/api/benchmarks"), getJson("/api/recommendations"),
    getJson("/api/entities?kind=model"), getJson("/api/entities?kind=provider"),
  ])
  const forecast = forecastData.forecast
  const settings = forecastData.settings
  const forecastPanel = node("section", "panel")
  forecastPanel.append(node("h2", "", "Month-end planning"), node("p", "", `${forecast.period.from} through ${forecast.period.through}; ${forecast.period.daysElapsed} of ${forecast.period.daysInMonth} days observed.`))
  const projectedTokens = forecast.projected.tokens
  const metrics = node("div", "grid metrics")
  const card = (label, value, note) => {
    const item = node("article", "card")
    item.append(node("span", "metric-label", label), node("strong", "metric-value", value), node("span", "metric-note", note))
    return item
  }
  metrics.append(
    card("Projected tokens", integer(projectedTokens.base), `Range ${integer(projectedTokens.low)} – ${integer(projectedTokens.high)} · coverage ${percent(projectedTokens.coverage)}`),
    card("Token budget", settings.monthlyTokenBudget === null ? "Not set" : integer(settings.monthlyTokenBudget), forecast.projected.tokenBudgetRatio === null ? "Set a budget to compare" : `${percent(forecast.projected.tokenBudgetRatio)} projected`),
    card("Calculated cost", forecast.projected.calculatedCosts.map((row) => `${money(row.projected_calculated_cost, row.currency)} projected`).join(" / ") || "Unknown", "Historical catalogue pricing; unknown requests stay out of the numeric total"),
    card("Runtime reported", forecast.projected.runtimeReportedCosts.map((row) => `${money(row.projected_amount, row.currency)} projected`).join(" / ") || "Not reported", "OpenCode runtime amounts, not an invoice"),
    card("Token mix scenario", `${integer(forecast.projected.tokenMixScenario.input)} input`, `${integer(forecast.projected.tokenMixScenario.cachedInput)} cached input · ${integer(forecast.projected.tokenMixScenario.output)} output`),
  )
  const settingsForm = node("form", "form-grid")
  const tokenBudget = numberField("Monthly token budget", "monthlyTokenBudget", settings.monthlyTokenBudget)
  const moneyBudget = numberField("Monthly financial budget", "monthlyFinancialBudget", settings.monthlyFinancialBudget)
  const currency = numberField("Budget currency (ISO 4217)", "budgetCurrency", settings.budgetCurrency ?? "USD", "text")
  const activity = ratioField("Expected activity change (%)", "activityChangePercent", settings.activityChangePercent)
  const inputShare = ratioField("Assumed input share (0–1)", "assumedInputShare", settings.assumedInputShare)
  const cacheRatio = ratioField("Future assumed cache-hit ratio (0–1)", "assumedCacheHitRatio", settings.assumedCacheHitRatio)
  for (const field of [tokenBudget, moneyBudget, currency, activity, inputShare, cacheRatio]) settingsForm.append(field.wrap)
  const save = node("button", "primary", "Save assumptions"); save.type = "submit"; settingsForm.append(save)
  const settingsMessage = node("div", "form-message"); settingsForm.append(settingsMessage)
  settingsForm.addEventListener("submit", async (event) => {
    event.preventDefault()
    try {
      await postJson("/api/forecast/settings", {
        monthlyTokenBudget: tokenBudget.input.value.trim() ? Number(tokenBudget.input.value) : null,
        monthlyFinancialBudget: moneyBudget.input.value.trim() ? Number(moneyBudget.input.value) : null,
        budgetCurrency: currency.input.value.trim().toUpperCase() || null,
        activityChangePercent: Number(activity.input.value), assumedInputShare: Number(inputShare.input.value),
        assumedCacheHitRatio: Number(cacheRatio.input.value),
      })
      settingsMessage.textContent = "Forecast assumptions saved."
      await renderInsights(content, getJson, postJson)
    } catch (error) { settingsMessage.textContent = error.message }
  })
  forecastPanel.append(metrics, node("p", "subtle", forecast.assumptions.note), settingsForm)

  const quotaPanel = node("section", "panel")
  quotaPanel.append(node("h2", "", "Quota exhaustion projections"), table([
    { key: "scopeKey", label: "Scope" }, { key: "category", label: "Category" },
    { key: "remainingAmount", label: "Reported remaining", numeric: true },
    { key: "estimatedDaysToExhaustion", label: "Days at recent rate", numeric: true, render: (row) => row.estimatedDaysToExhaustion === null ? "Unknown" : decimal(row.estimatedDaysToExhaustion, 1) },
    { key: "confidence", label: "Evidence" }, { key: "status", label: "Projection status" },
  ], forecast.quotaProjections, { empty: "No scoped quota observations are available. Unknown quota data is not estimated." }))

  const benchmarkPanel = node("section", "panel")
  benchmarkPanel.append(node("h2", "", "Record a controlled benchmark result"), node("p", "", "Use the same task fingerprint and toolset fingerprint for comparable models. Record fingerprints only; this form does not accept or store prompts or source contents."))
  const benchmarkForm = node("form", "form-grid")
  const taskKey = numberField("Task definition key", "taskDefinitionKey", "", "text")
  const taskHash = numberField("Task fingerprint (SHA-256)", "taskFingerprint", "", "text")
  const toolsHash = numberField("Toolset fingerprint (SHA-256)", "toolsetFingerprint", "", "text")
  const provider = selectField("Provider", providers.map((item) => [item.raw_id, item.display_name ?? item.raw_id]))
  const model = selectField("Model route", routeOptions(models))
  model.select.name = "modelRoute"
  model.select.addEventListener("change", () => { provider.select.value = model.select.value.split("\0")[0] ?? "" })
  const duration = numberField("Latency (ms)", "durationMs", "")
  const inputTokens = numberField("Input tokens", "inputTokens", "")
  const outputTokens = numberField("Output tokens", "outputTokens", "")
  const cost = numberField("Recorded cost per run", "calculatedCost", "")
  const costCurrency = numberField("Cost currency", "currency", "USD", "text")
  const costSource = numberField("Cost evidence source", "costSource", "manual_entry", "text")
  const outcome = selectField("Outcome", [["success", "Success"], ["failure", "Failure"], ["incomplete", "Incomplete"]])
  const testPassed = selectField("Test result", [["", "Unknown"], ["true", "Passed"], ["false", "Failed"]])
  const accepted = selectField("Accepted result", [["", "Unknown"], ["true", "Accepted"], ["false", "Not accepted"]])
  const score = numberField("Reviewer score (0–5)", "reviewerScore", "")
  const failure = numberField("Failure class", "failureClass", "", "text")
  for (const field of [taskKey.wrap, taskHash.wrap, toolsHash.wrap, provider.wrap, model.wrap, duration.wrap,
    inputTokens.wrap, outputTokens.wrap, cost.wrap, costCurrency.wrap, costSource.wrap, outcome.wrap, testPassed.wrap,
    accepted.wrap, score.wrap, failure.wrap]) benchmarkForm.append(field)
  const submitBenchmark = node("button", "primary", "Save benchmark result"); submitBenchmark.type = "submit"; benchmarkForm.append(submitBenchmark)
  const benchmarkMessage = node("div", "form-message"); benchmarkForm.append(benchmarkMessage)
  benchmarkForm.addEventListener("submit", async (event) => {
    event.preventDefault()
    try {
      const [providerId, modelId] = model.select.value.split("\0")
      if (!modelId || provider.select.value !== providerId) throw new Error("Select a model route matching the provider.")
      const nullableNumber = (field) => field.input.value.trim() ? Number(field.input.value) : null
      await postJson("/api/benchmarks", {
        taskDefinitionKey: taskKey.input.value.trim(), taskFingerprint: taskHash.input.value.trim(),
        toolsetFingerprint: toolsHash.input.value.trim(), providerId, modelId,
        durationMs: nullableNumber(duration), inputTokens: nullableNumber(inputTokens), outputTokens: nullableNumber(outputTokens),
        calculatedCost: nullableNumber(cost), currency: cost.input.value.trim() ? costCurrency.input.value.trim().toUpperCase() : null,
        costSource: costSource.input.value.trim(),
        outcome: outcome.select.value, testPassed: testPassed.select.value === "" ? null : testPassed.select.value === "true",
        accepted: accepted.select.value === "" ? null : accepted.select.value === "true",
        reviewerScore: nullableNumber(score), failureClass: failure.input.value.trim() || null, source: "manual_benchmark_record",
      })
      benchmarkMessage.textContent = "Benchmark metadata saved. Repeat the same task and toolset for stronger evidence."
      await renderInsights(content, getJson, postJson)
    } catch (error) { benchmarkMessage.textContent = error.message }
  })

  const recommendPanel = node("section", "panel")
  recommendPanel.append(node("h2", "", "Compare cheaper alternatives"), node("p", "", "Recommendations require at least three same-task, same-toolset results for both routes, a known benchmark cost, and recent route volume. Runtime task attribution is unavailable, so savings are a route-wide scenario. No OpenCode configuration is changed."))
  const recommendForm = node("form", "form-grid")
  const recommendTask = numberField("Task definition key", "taskDefinitionKey", "", "text")
  const currentModel = selectField("Current model route", routeOptions(models)); currentModel.select.name = "currentModel"
  recommendForm.append(recommendTask.wrap, currentModel.wrap)
  const generate = node("button", "primary", "Generate advisory comparisons"); generate.type = "submit"; recommendForm.append(generate)
  const recommendationMessage = node("div", "form-message"); recommendForm.append(recommendationMessage)
  recommendForm.addEventListener("submit", async (event) => {
    event.preventDefault()
    try {
      const [currentProviderId, currentModelId] = currentModel.select.value.split("\0")
      const result = await postJson("/api/recommendations/generate", {
        taskDefinitionKey: recommendTask.input.value.trim(), currentProviderId, currentModelId,
      })
      recommendationMessage.textContent = result.recommendationsCreated
        ? `Created ${result.recommendationsCreated} advisory comparison(s).`
        : "No alternative met the evidence, quality, cost, and usage-volume requirements."
      await renderInsights(content, getJson, postJson)
    } catch (error) { recommendationMessage.textContent = error.message }
  })

  const recommendationTable = table([
    { key: "task_definition_key", label: "Task" }, { key: "current_model_id", label: "Current model" },
    { key: "alternative_model_id", label: "Alternative" }, { key: "monthly_requests", label: "Monthly requests", numeric: true, render: (row) => integer(row.monthly_requests) },
    { key: "monthly_savings", label: "Route-wide savings scenario", numeric: true, render: (row) => money(row.monthly_savings, row.currency) },
    { key: "confidence", label: "Confidence" }, { key: "quality_evidence", label: "Evidence", render: (row) => `Quality Δ ${decimal(row.quality_evidence?.qualityScoreDelta, 2)} · ${integer(row.quality_evidence?.benchmarkSamples?.current)}/${integer(row.quality_evidence?.benchmarkSamples?.alternative)} samples` },
  ], recommendations, { empty: "No evidence-based recommendations are available yet." })
  const benchmarkTable = table([
    { key: "task_definition_key", label: "Task" }, { key: "provider_id", label: "Provider" },
    { key: "model_id", label: "Model" }, { key: "outcome", label: "Outcome" }, { key: "cost_source", label: "Cost evidence" },
    { key: "test_passed", label: "Tests", render: (row) => row.test_passed === null ? "Unknown" : row.test_passed ? "Passed" : "Failed" },
    { key: "accepted", label: "Accepted", render: (row) => row.accepted === null ? "Unknown" : row.accepted ? "Yes" : "No" },
    { key: "reviewer_score", label: "Reviewer score" }, { key: "calculated_cost", label: "Cost", render: (row) => money(row.calculated_cost, row.currency) },
  ], benchmarks, { empty: "No controlled benchmark results are recorded." })

  const recommendationSection = node("section", "panel")
  recommendationSection.append(node("h2", "", "Advisory recommendations"), recommendationTable)
  const benchmarkSection = node("section", "panel")
  benchmarkSection.append(node("h2", "", "Benchmark history"), benchmarkTable)
  content.replaceChildren(forecastPanel, quotaPanel, benchmarkPanel, recommendPanel, recommendationSection, benchmarkSection)
}
