export interface SessionMetrics {
  calls: number
  failures: number
  durationMs: number
  inputBytes: number
  outputBytes: number
  tools: Map<string, number>
}

export function boundedName(value: unknown, max = 96): string {
  return String(value ?? "unknown").replace(/[^a-zA-Z0-9_.:-]/g, "_").slice(0, max) || "unknown"
}

export function payloadBytes(value: unknown, cap = 1_000_000): number {
  if (value === undefined || value === null) return 0
  try {
    const encoded = JSON.stringify(value)
    return Math.min(Buffer.byteLength(encoded ?? "", "utf8"), cap)
  } catch {
    return Math.min(Buffer.byteLength(String(value), "utf8"), cap)
  }
}

export function createSessionMetrics(): SessionMetrics {
  return { calls: 0, failures: 0, durationMs: 0, inputBytes: 0, outputBytes: 0, tools: new Map() }
}

export function addToolMetric(
  metrics: SessionMetrics,
  toolName: unknown,
  status: "success" | "error",
  durationMs: number,
  inputBytes: number,
  outputBytes: number,
): void {
  const tool = boundedName(toolName)
  metrics.calls += 1
  if (status === "error") metrics.failures += 1
  metrics.durationMs += Math.max(0, Math.min(durationMs, 86_400_000))
  metrics.inputBytes += Math.max(0, inputBytes)
  metrics.outputBytes += Math.max(0, outputBytes)
  metrics.tools.set(tool, (metrics.tools.get(tool) ?? 0) + 1)
}

export function summarizeSessionMetrics(metrics: SessionMetrics): Record<string, unknown> {
  return {
    calls: metrics.calls,
    failures: metrics.failures,
    duration_ms: metrics.durationMs,
    input_bytes: metrics.inputBytes,
    output_bytes: metrics.outputBytes,
    tool_counts: Object.fromEntries([...metrics.tools.entries()].sort(([a], [b]) => a.localeCompare(b))),
  }
}
