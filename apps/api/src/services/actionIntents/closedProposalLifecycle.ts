/**
 * The lifecycle columns every closed Wisp proposal carries (#12956, wave map
 * C1, "Representation").
 *
 * A LEAF module on purpose: both closed-proposal writers spread these values
 * (`createActionIntent`'s Record-only branch in intentService.ts, and
 * `recordRefusedProposal` in closedProposal.ts), and closedProposal.ts imports
 * `ActionIntentError` from intentService.ts. Keeping the constant here, with
 * no imports from either writer, means neither import direction forms a cycle.
 * Do not import intentService.ts or closedProposal.ts from this file.
 */

/**
 * The lifecycle columns of every closed proposal that do not depend on the
 * insert time. `error_code` is not here: it is per outcome. The insert-time
 * columns (`decided_at`, `expires_at`, `approval_expires_at`) come from
 * `closedProposalLifecycle(now)`; a writer spreads that, never this alone.
 */
export const CLOSED_PROPOSAL_LIFECYCLE = Object.freeze({
  status: 'cancelled' as const,
  // Load-bearing: the deferred policy fan-out CAS only matches 'unattempted'.
  policyDecisionState: 'human_required' as const,
  policyAuthorizationKey: null,
  policySnapshotDigest: null,
  policyClassificationVersion: null,
  policyReservationId: null,
  policyKillEpoch: null,
  decidedByUserId: null,
  decidedVia: null,
  decidedAssuranceLevel: null,
  releaseBy: null,
  // Never the refusal reason: retention nulls `result` on terminal rows.
  result: null,
});

/**
 * `CLOSED_PROPOSAL_LIFECYCLE` plus the insert-time columns. `expires_at` is
 * NOT NULL and the reaper reads both deadlines; neither matters for a row
 * that is terminal from its first write, so both are the insert time.
 */
export function closedProposalLifecycle(now: Date) {
  return {
    ...CLOSED_PROPOSAL_LIFECYCLE,
    decidedAt: now,
    expiresAt: now,
    approvalExpiresAt: now,
  };
}
