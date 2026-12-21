export function node(tag, className, text) {
  const item = document.createElement(tag)
  if (className) item.className = className
  if (text !== undefined && text !== null) item.textContent = String(text)
  return item
}

export function integer(value) {
  if (value === null || value === undefined || !Number.isFinite(Number(value))) return "—"
  return new Intl.NumberFormat().format(Number(value))
}

export function decimal(value, digits = 2) {
  if (value === null || value === undefined || !Number.isFinite(Number(value))) return "—"
  return new Intl.NumberFormat(undefined, { maximumFractionDigits: digits }).format(Number(value))
}

export function percent(value) {
  return value === null || value === undefined ? "—" : `${decimal(Number(value) * 100, 1)}%`
}

export function money(amount, currency) {
  if (amount === null || amount === undefined) return "Unknown"
  if (!currency) return `${decimal(amount, 6)} runtime units · currency unavailable`
  try { return new Intl.NumberFormat(undefined, { style: "currency", currency, maximumFractionDigits: 6 }).format(amount) }
  catch { return `${decimal(amount, 6)} ${currency}` }
}

export function table(columns, rows, options = {}) {
  if (!rows.length) return node("div", "empty", options.empty ?? "No matching records in this date range.")
  const wrap = node("div", "table-wrap")
  const tableElement = node("table", "data-table")
  const head = node("thead")
  const headRow = node("tr")
  for (const column of columns) headRow.append(node("th", "", column.label))
  if (options.action) headRow.append(node("th", "", "Details"))
  head.append(headRow)
  const body = node("tbody")
  for (const row of rows) {
    const tr = node("tr")
    for (const column of columns) {
      const value = column.render ? column.render(row) : row[column.key]
      tr.append(node("td", column.numeric ? "numeric" : "", value ?? "—"))
    }
    if (options.action) {
      const td = node("td")
      const button = node("button", "small-button", "View requests")
      button.type = "button"
      button.addEventListener("click", () => options.action(row))
      td.append(button)
      tr.append(td)
    }
    body.append(tr)
  }
  tableElement.append(head, body)
  wrap.append(tableElement)
  return wrap
}

function linePath(points, maxValue) {
  let open = false
  let path = ""
  const count = Math.max(points.length, 2)
  points.forEach((value, index) => {
    if (value === null || value === undefined || !Number.isFinite(Number(value))) { open = false; return }
    const x = 48 + index * (820 / (count - 1))
    const y = 196 - Number(value) / maxValue * 160
    path += `${open ? " L" : " M"}${x.toFixed(1)} ${y.toFixed(1)}`
    open = true
  })
  return path
}

export function chart(rows) {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg")
  svg.setAttribute("viewBox", "0 0 900 230")
  svg.setAttribute("role", "img")
  svg.setAttribute("aria-label", "Input and output token usage over time")
  svg.classList.add("chart")
  const inputs = rows.map((row) => row.input_tokens === null ? null : Number(row.input_tokens))
  const outputs = rows.map((row) => row.output_tokens === null ? null : Number(row.output_tokens))
  const max = Math.max(1, ...inputs.filter(Number.isFinite), ...outputs.filter(Number.isFinite))
  for (let index = 0; index < 4; index += 1) {
    const y = 36 + index * 53
    const line = document.createElementNS(svg.namespaceURI, "line")
    line.setAttribute("x1", "44"); line.setAttribute("x2", "880")
    line.setAttribute("y1", String(y)); line.setAttribute("y2", String(y))
    line.classList.add("gridline"); svg.append(line)
  }
  for (const [values, className] of [[inputs, "input-line"], [outputs, "output-line"]]) {
    const path = document.createElementNS(svg.namespaceURI, "path")
    path.setAttribute("d", linePath(values, max)); path.classList.add(className); svg.append(path)
  }
  const labels = rows.length > 1 ? [rows[0], rows[Math.floor(rows.length / 2)], rows.at(-1)] : rows
  labels.forEach((row, index) => {
    const text = document.createElementNS(svg.namespaceURI, "text")
    const x = index === 0 ? 48 : index === labels.length - 1 ? 830 : 430
    text.setAttribute("x", String(x)); text.setAttribute("y", "222")
    text.textContent = String(row.bucket ?? "")
    svg.append(text)
  })
  return svg
}

export function legend() {
  const value = node("div", "legend")
  const input = node("span"); input.append(node("i", "input-key"), document.createTextNode("Input tokens"))
  const output = node("span"); output.append(node("i", "output-key"), document.createTextNode("Output tokens"))
  value.append(input, output)
  return value
}

export function inputField(labelText, name, value, type, wide = false) {
  const wrap = node("label", wide ? "wide" : "")
  wrap.append(document.createTextNode(labelText))
  const input = node("input"); input.name = name; input.type = type; input.value = value
  if (type === "number") { input.step = "any"; input.min = "0" }
  wrap.append(input)
  return { wrap, input }
}

export function selectField(labelText, options) {
  const wrap = node("label")
  wrap.append(document.createTextNode(labelText))
  const select = node("select")
  for (const [value, label] of options) { const option = node("option", "", label); option.value = value ?? ""; select.append(option) }
  wrap.append(select)
  return { wrap, select }
}

export function checkboxField(labelText, name, checked) {
  const wrap = node("label", "wide check-row")
  const input = node("input"); input.type = "checkbox"; input.name = name; input.checked = checked
  wrap.append(input, document.createTextNode(labelText))
  wrap.input = input
  return wrap
}
