import type { Database } from "bun:sqlite"

function cutoff(now: Date, days: number): string {
  if (!Number.isSafeInteger(days) || days < 1 || days > 36_500) throw new TypeError("retention days must be between 1 and 36500")
  const value = new Date(now)
  value.setUTCDate(value.getUTCDate() - days)
  return value.toISOString()
}

export class MaintenanceRepository {
  constructor(private readonly db: Database) {}

  pruneRawData(options: { now?: Date; inferenceDays?: number; toolEventDays?: number; systemEventDays?: number } = {}): Record<string, number> {
    const now = options.now ?? new Date()
    const inferenceCutoff = cutoff(now, options.inferenceDays ?? 395)
    const toolCutoff = cutoff(now, options.toolEventDays ?? 90)
    const eventCutoff = cutoff(now, options.systemEventDays ?? 395)
    const transaction = this.db.transaction(() => {
      const costs = this.db.prepare(`DELETE FROM cost_calculations WHERE request_id IN (
        SELECT request_id FROM inference_requests WHERE COALESCE(started_at, completed_at, observed_at) < ?
      )`).run(inferenceCutoff)
      const errors = this.db.prepare(`DELETE FROM provider_errors WHERE request_id IN (
        SELECT request_id FROM inference_requests WHERE COALESCE(started_at, completed_at, observed_at) < ?
      )`).run(inferenceCutoff)
      const requests = this.db.prepare("DELETE FROM inference_requests WHERE COALESCE(started_at, completed_at, observed_at) < ?").run(inferenceCutoff)
      const tools = this.db.prepare("DELETE FROM tool_executions WHERE occurred_at < ?").run(toolCutoff)
      const summaries = this.db.prepare("DELETE FROM session_tool_summaries WHERE observed_at < ?").run(toolCutoff)
      const events = this.db.prepare("DELETE FROM system_events WHERE observed_at < ?").run(eventCutoff)
      return { costCalculations: costs.changes, providerErrors: errors.changes, inferenceRequests: requests.changes,
        toolExecutions: tools.changes, sessionToolSummaries: summaries.changes, systemEvents: events.changes }
    })
    return transaction.immediate()
  }
}
