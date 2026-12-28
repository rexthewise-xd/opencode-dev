import { createServer } from "node:http"

const port = Number(process.env.GATE0_MOCK_PORT ?? 48912)
const toolName = "orchestration_conformance_echo"
const created = Math.floor(Date.now() / 1000)

function sendJSON(response, value) {
  response.writeHead(200, { "content-type": "application/json" })
  response.end(JSON.stringify(value))
}

function sendStream(response, chunks) {
  response.writeHead(200, {
    "content-type": "text/event-stream",
    "cache-control": "no-cache",
    connection: "keep-alive",
  })
  for (const chunk of chunks) response.write(`data: ${JSON.stringify(chunk)}\n\n`)
  response.end("data: [DONE]\n\n")
}

function chunk(model, delta, finishReason = null) {
  return {
    id: "chatcmpl-gate0-conformance",
    object: "chat.completion.chunk",
    created,
    model,
    choices: [{ index: 0, delta, finish_reason: finishReason }],
  }
}

const server = createServer(async (request, response) => {
  if (request.method === "GET" && request.url?.endsWith("/models")) {
    return sendJSON(response, {
      object: "list",
      data: [{ id: "mock-tool-model", object: "model", created, owned_by: "local-conformance" }],
    })
  }

  if (request.method !== "POST" || !request.url?.endsWith("/chat/completions")) {
    response.writeHead(404)
    return response.end("not found")
  }

  let raw = ""
  for await (const part of request) raw += part
  const body = JSON.parse(raw)
  const toolNames = (body.tools ?? []).map((tool) => tool.function?.name).filter(Boolean)
  const toolResultSeen = (body.messages ?? []).some((message) => message.role === "tool")
  const userText = (body.messages ?? []).filter((message) => message.role === "user").map((message) => String(message.content ?? "")).join("\n")
  const permissionProbe = userText.includes("T02_HARNESS_CONTEXT") ? { name: "harness_context", args: {} }
    : userText.includes("T03_READ_ALLOWED") ? { name: "read", args: { path: "allowed.txt" } }
    : userText.includes("T03_READ_OUTSIDE") ? { name: "read", args: { path: "other.txt" } }
    : userText.includes("T03_EDIT_ALLOWED") ? { name: "edit", args: { path: "allowed.txt", oldString: "before", newString: "after" } }
    : userText.includes("T03_EDIT_OUTSIDE") ? { name: "edit", args: { path: "other.txt", oldString: "outside", newString: "changed" } }
    : null
  const selectedTool = permissionProbe ?? { name: toolName, args: { value: "probe-ok" } }
  console.info(JSON.stringify({
    event: "completion.request",
    model: body.model,
    variant: body.conformance_variant ?? null,
    toolNames,
    selectedTool: selectedTool.name,
    selectedArguments: selectedTool.args,
    toolResultSeen,
    stream: body.stream === true,
  }))

  const model = body.model ?? "mock-tool-model"
  if (!toolResultSeen && toolNames.includes(selectedTool.name)) {
    const call = {
      index: 0,
      id: "call_gate0_echo",
      type: "function",
      function: { name: selectedTool.name, arguments: JSON.stringify(selectedTool.args) },
    }
    if (body.stream) {
      return sendStream(response, [
        chunk(model, { role: "assistant", tool_calls: [{ ...call, function: { name: selectedTool.name, arguments: "" } }] }),
        chunk(model, { tool_calls: [{ index: 0, function: { arguments: JSON.stringify(selectedTool.args) } }] }),
        chunk(model, {}, "tool_calls"),
      ])
    }
    return sendJSON(response, {
      id: "chatcmpl-gate0-conformance",
      object: "chat.completion",
      created,
      model,
      choices: [{ index: 0, message: { role: "assistant", content: null, tool_calls: [call] }, finish_reason: "tool_calls" }],
      usage: { prompt_tokens: 4, completion_tokens: 8, total_tokens: 12 },
    })
  }

  if (toolResultSeen) {
    const finalText = userText.includes("T05_EMPTY") ? ""
      : userText.includes("T05_LENGTH") ? "PARTIAL_OUTPUT"
      : "CONFORMANCE_TOOL_RESULT_OK"
    const finishReason = userText.includes("T05_LENGTH") ? "length" : "stop"
    if (body.stream) {
      const chunks = []
      if (finalText) chunks.push(chunk(model, { role: "assistant", content: finalText }))
      chunks.push(chunk(model, {}, finishReason))
      return sendStream(response, chunks)
    }
    return sendJSON(response, {
      id: "chatcmpl-gate0-conformance",
      object: "chat.completion",
      created,
      model,
      choices: [{ index: 0, message: { role: "assistant", content: finalText }, finish_reason: finishReason }],
      usage: { prompt_tokens: 8, completion_tokens: 3, total_tokens: 11 },
    })
  }

  if (body.stream) {
    return sendStream(response, [
      chunk(model, { role: "assistant", content: "CONFORMANCE_TOOL_NOT_OFFERED" }),
      chunk(model, {}, "stop"),
    ])
  }
  return sendJSON(response, {
    id: "chatcmpl-gate0-conformance",
    object: "chat.completion",
    created,
    model,
    choices: [{ index: 0, message: { role: "assistant", content: "CONFORMANCE_TOOL_NOT_OFFERED" }, finish_reason: "stop" }],
    usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
  })
})

server.listen(port, "127.0.0.1", () => {
  console.info(JSON.stringify({ event: "mock.listening", host: "127.0.0.1", port }))
})

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => server.close(() => process.exit(0)))
}
