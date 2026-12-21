/**
 * Verification quality, bounded remediation, downstream invalidation,
 * independent-verifier disagreement tracking, and latest-turn context
 * efficiency (Phase 11).
 *
 * Pure domain logic over verification evidence and turn telemetry.
 */

export interface StructuredEvidence {
  evidence_id: string
  assignment_id: string
  attempt: number
  command_id: string
  verifier_agent: string
  verifier_session_id: string
  outcome: "pass" | "fail"
  artifact_refs: string[]
  recorded_at: string
  valid: boolean
  invalidated_reason: string | null
}

export interface VerificationLedger {
  version: 1
  max_remediation_cycles: number
  remediation_counts: Record<string, number>
  evidence: StructuredEvidence[]
}

export function emptyVerificationLedger(maxRemediationCycles = 2): VerificationLedger {
  if (!Number.isInteger(maxRemediationCycles) || maxRemediationCycles < 0 || maxRemediationCycles > 10) {
    throw new Error("max_remediation_cycles must be an integer 0..10")
  }
  return { version: 1, max_remediation_cycles: maxRemediationCycles, remediation_counts: {}, evidence: [] }
}

/**
 * Records structured verification evidence while enforcing:
 * - Separate implementer and verifier identities (author != verifier).
 * - Bounded remediation cycles on failures.
 */
export function recordStructuredEvidence(
  ledger: VerificationLedger,
  input: {
    evidence_id: string
    assignment_id: string
    attempt: number
    command_id: string
    implementer_agent: string
    implementer_session_id: string
    verifier_agent: string
    verifier_session_id: string
    outcome: "pass" | "fail"
    artifact_refs: string[]
    recorded_at?: string
  },
): { ledger: VerificationLedger; blocked_by_remediation_cap: boolean } {
  if (input.implementer_session_id === input.verifier_session_id) {
    throw new Error("VERIFIER_IDENTITY_COLLISION: implementer and verifier cannot share the same session")
  }
  if (input.implementer_agent.toLowerCase() === input.verifier_agent.toLowerCase()) {
    throw new Error("VERIFIER_IDENTITY_COLLISION: implementer and verifier roles must remain separate")
  }
  if (!Array.isArray(input.artifact_refs) || input.artifact_refs.length === 0) {
    throw new Error("structured verification evidence requires at least one artifact/result reference")
  }

  const nextCounts = { ...ledger.remediation_counts }
  let blocked = false
  if (input.outcome === "fail") {
    const count = (nextCounts[input.assignment_id] ?? 0) + 1
    nextCounts[input.assignment_id] = count
    if (count > ledger.max_remediation_cycles) blocked = true
  }

  const entry: StructuredEvidence = {
    evidence_id: input.evidence_id,
    assignment_id: input.assignment_id,
    attempt: input.attempt,
    command_id: input.command_id,
    verifier_agent: input.verifier_agent,
    verifier_session_id: input.verifier_session_id,
    outcome: input.outcome,
    artifact_refs: [...input.artifact_refs],
    recorded_at: input.recorded_at ?? new Date().toISOString(),
    valid: true,
    invalidated_reason: null,
  }

  return {
    ledger: {
      ...ledger,
      remediation_counts: nextCounts,
      evidence: [...ledger.evidence, entry],
    },
    blocked_by_remediation_cap: blocked,
  }
}

/**
 * Invalidates all valid evidence belonging to an upstream assignment and every
 * transitive downstream dependent after an upstream mutation or retry.
 */
export function invalidateDownstreamEvidence(
  ledger: VerificationLedger,
  upstreamAssignmentId: string,
  downstreamDependents: Record<string, string[]>,
  reason: string,
): { ledger: VerificationLedger; invalidated_ids: string[] } {
  const affected = new Set<string>([upstreamAssignmentId])
  const queue = [upstreamAssignmentId]
  while (queue.length > 0) {
    const current = queue.shift()!
    for (const child of downstreamDependents[current] ?? []) {
      if (!affected.has(child)) {
        affected.add(child)
        queue.push(child)
      }
    }
  }

  const invalidatedIds: string[] = []
  const updated = ledger.evidence.map((entry) => {
    if (entry.valid && affected.has(entry.assignment_id)) {
      invalidatedIds.push(entry.evidence_id)
      return { ...entry, valid: false, invalidated_reason: reason }
    }
    return entry
  })
  return { ledger: { ...ledger, evidence: updated }, invalidated_ids: invalidatedIds }
}

/**
 * Measures disagreement and shared errors between two independent verifiers
 * (e.g., primary Verifier vs adversarial Reviewer) on the same assignments.
 */
export function measureVerifierDisagreement(
  primary: Array<{ assignment_id: string; outcome: "pass" | "fail" }>,
  secondary: Array<{ assignment_id: string; outcome: "pass" | "fail" }>,
): {
  paired: number
  disagreements: number
  shared_failures: number
  shared_passes: number
  disagreement_rate: number | null
} {
  const secondaryMap = new Map(secondary.map((entry) => [entry.assignment_id, entry.outcome]))
  let paired = 0
  let disagreements = 0
  let sharedFailures = 0
  let sharedPasses = 0
  for (const item of primary) {
    const other = secondaryMap.get(item.assignment_id)
    if (!other) continue
    paired += 1
    if (item.outcome !== other) disagreements += 1
    else if (item.outcome === "fail") sharedFailures += 1
    else sharedPasses += 1
  }
  return {
    paired,
    disagreements,
    shared_failures: sharedFailures,
    shared_passes: sharedPasses,
    disagreement_rate: paired === 0 ? null : disagreements / paired,
  }
}

export interface TurnContextSample {
  turn: number
  /** Active context tokens in this latest turn only (not cumulative session total). */
  latest_turn_input_tokens: number | null
  context_window_tokens: number | null
  compacted_before_turn: boolean
}

/**
 * Evaluates active context/compaction efficiency using latest-turn usage rather
 * than cumulative session totals (Phase 11 item 7).
 */
export function measureContextEfficiency(samples: TurnContextSample[]): {
  turns: number
  latest_turn_input_tokens: number | null
  latest_turn_utilization: number | null
  compactions: number
  peak_turn_utilization: number | null
  status: "healthy" | "high_pressure" | "unknown"
} {
  if (samples.length === 0) {
    return {
      turns: 0,
      latest_turn_input_tokens: null,
      latest_turn_utilization: null,
      compactions: 0,
      peak_turn_utilization: null,
      status: "unknown",
    }
  }
  const latest = samples[samples.length - 1]
  const compactions = samples.filter((s) => s.compacted_before_turn).length
  const utilizations = samples
    .map((s) =>
      s.latest_turn_input_tokens !== null && s.context_window_tokens && s.context_window_tokens > 0
        ? s.latest_turn_input_tokens / s.context_window_tokens
        : null,
    )
    .filter((v): v is number => v !== null)

  const latestUtil =
    latest.latest_turn_input_tokens !== null && latest.context_window_tokens && latest.context_window_tokens > 0
      ? latest.latest_turn_input_tokens / latest.context_window_tokens
      : null
  const peakUtil = utilizations.length > 0 ? Math.max(...utilizations) : null

  return {
    turns: samples.length,
    latest_turn_input_tokens: latest.latest_turn_input_tokens,
    latest_turn_utilization: latestUtil,
    compactions,
    peak_turn_utilization: peakUtil,
    status: latestUtil === null ? "unknown" : latestUtil >= 0.85 ? "high_pressure" : "healthy",
  }
}
