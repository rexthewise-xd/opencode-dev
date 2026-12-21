import { expect, test } from "bun:test"
import {
  emptyVerificationLedger,
  invalidateDownstreamEvidence,
  measureContextEfficiency,
  measureVerifierDisagreement,
  recordStructuredEvidence,
} from "../../lib/verification-quality"

test("verification enforces separate implementer/verifier identity and bounds remediation cycles", () => {
  let ledger = emptyVerificationLedger(1)
  expect(() =>
    recordStructuredEvidence(ledger, {
      evidence_id: "ev-0",
      assignment_id: "a1",
      attempt: 1,
      command_id: "cargo-test",
      implementer_agent: "coder",
      implementer_session_id: "s1",
      verifier_agent: "verifier",
      verifier_session_id: "s1",
      outcome: "pass",
      artifact_refs: [".opencode/state/last-verify.txt"],
    }),
  ).toThrow("VERIFIER_IDENTITY_COLLISION")

  const firstFail = recordStructuredEvidence(ledger, {
    evidence_id: "ev-1",
    assignment_id: "a1",
    attempt: 1,
    command_id: "cargo-test",
    implementer_agent: "coder",
    implementer_session_id: "s-coder",
    verifier_agent: "verifier",
    verifier_session_id: "s-verifier",
    outcome: "fail",
    artifact_refs: ["logs/test-1.txt"],
  })
  expect(firstFail.blocked_by_remediation_cap).toBe(false)

  const secondFail = recordStructuredEvidence(firstFail.ledger, {
    evidence_id: "ev-2",
    assignment_id: "a1",
    attempt: 2,
    command_id: "cargo-test",
    implementer_agent: "coder",
    implementer_session_id: "s-coder",
    verifier_agent: "verifier",
    verifier_session_id: "s-verifier",
    outcome: "fail",
    artifact_refs: ["logs/test-2.txt"],
  })
  expect(secondFail.blocked_by_remediation_cap).toBe(true)
})

test("upstream change invalidates downstream verification evidence transitively", () => {
  let ledger = emptyVerificationLedger(2)
  for (const [id, assignment] of [["ev-a", "a"], ["ev-b", "b"], ["ev-c", "c"], ["ev-d", "d"]] as const) {
    ledger = recordStructuredEvidence(ledger, {
      evidence_id: id,
      assignment_id: assignment,
      attempt: 1,
      command_id: "check",
      implementer_agent: "coder",
      implementer_session_id: "s-coder",
      verifier_agent: "verifier",
      verifier_session_id: "s-verifier",
      outcome: "pass",
      artifact_refs: ["ref/" + id],
    }).ledger
  }
  const res = invalidateDownstreamEvidence(ledger, "a", { a: ["b"], b: ["c"] }, "upstream a modified")
  expect(res.invalidated_ids.sort()).toEqual(["ev-a", "ev-b", "ev-c"])
  expect(res.ledger.evidence.find((e) => e.evidence_id === "ev-d")?.valid).toBe(true)
})

test("verifier disagreement and latest-turn context efficiency are measured accurately", () => {
  const disagree = measureVerifierDisagreement(
    [{ assignment_id: "a1", outcome: "pass" }, { assignment_id: "a2", outcome: "fail" }],
    [{ assignment_id: "a1", outcome: "fail" }, { assignment_id: "a2", outcome: "fail" }],
  )
  expect(disagree).toEqual({
    paired: 2,
    disagreements: 1,
    shared_failures: 1,
    shared_passes: 0,
    disagreement_rate: 0.5,
  })

  // Cumulative session tokens would be 190k, but latest turn after compaction is 40k / 200k = 0.20 (healthy).
  const ctx = measureContextEfficiency([
    { turn: 1, latest_turn_input_tokens: 150_000, context_window_tokens: 200_000, compacted_before_turn: false },
    { turn: 2, latest_turn_input_tokens: 40_000, context_window_tokens: 200_000, compacted_before_turn: true },
  ])
  expect(ctx.latest_turn_input_tokens).toBe(40_000)
  expect(ctx.latest_turn_utilization).toBeCloseTo(0.2, 5)
  expect(ctx.peak_turn_utilization).toBeCloseTo(0.75, 5)
  expect(ctx.compactions).toBe(1)
  expect(ctx.status).toBe("healthy")
})
