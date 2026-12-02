/**
 * Wisp autonomy ladder W02 (#12956, wave map C10): the trust report wire.
 *
 *  - `GET /ai/agents/wisp-trust?orgId=&window=7|30|90` → `WispTrustReportResponse`
 *  - `GET /ai/agents/wisp-trust/suspensions?orgId=&cursor=` → `WispSuspensionPageDto`
 *    (or `{ withheld: 'site_restricted' }`)
 *  - `POST /ai/agents/wisp-trust/acknowledge` (`WispAcknowledgeRequest`) →
 *    `WispAcknowledgeResponse`, under the step-up grant `wisp_acknowledge_failures`
 *
 * A site-restricted caller gets `{ withheld: 'site_restricted' }` from both
 * GETs, as the Impact page's measured band does. Counts are keyed by the
 * operation key (`canonicalPolicyKey(tool, arguments)`). The web copies this
 * file verbatim.
 */

import type { AiAgentImpactWindow } from './aiAgentImpact';

/**
 * Why Wisp's own lane of an operation has not graduated. From W03a the API
 * gives `not_pilot` for any operation but {@link WISP_PILOT_OP_KEY} (the
 * reason the promotion block gives) and no longer gives
 * `needs_partner_baseline`, which stays listed for an older API.
 */
export const WISP_ASSESSMENT_BLOCKED_REASONS = [
  'not_policy_decidable',
  'needs_partner_baseline',
  'has_failures',
  'below_assessment_threshold',
  'too_recent',
  'not_pilot',
] as const;
export type WispAssessmentBlockedReason = (typeof WISP_ASSESSMENT_BLOCKED_REASONS)[number];

/** Which kind of promotion a request names: the existing four-eyes key grant, or a Wisp-lane promotion. */
export const WISP_PROMOTION_LANES = ['ordinary', 'wisp'] as const;
export type WispPromotionLane = (typeof WISP_PROMOTION_LANES)[number];

/** How a promotion was ended: by an operator, or by an organization merge. */
export const WISP_PROMOTION_REVOKE_VIAS = ['operator', 'org_merge'] as const;
export type WispPromotionRevokeVia = (typeof WISP_PROMOTION_REVOKE_VIAS)[number];

/** Why a promotion cannot be requested for an operation right now. */
export const WISP_PROMOTION_BLOCKED_REASONS = [
  'not_pilot',
  'has_failures',
  'below_assessment_threshold',
  'too_recent',
  'already_promoted',
] as const;
export type WispPromotionBlockedReason = (typeof WISP_PROMOTION_BLOCKED_REASONS)[number];

/** Why an existing promotion no longer counts. */
export const WISP_PROMOTION_INVALID_BY = ['revoked', 'baseline_replaced', 'adverse_after'] as const;
export type WispPromotionInvalidBy = (typeof WISP_PROMOTION_INVALID_BY)[number];

/**
 * Why the person reading the report cannot request a Wisp-lane promotion of
 * the pilot operation now. The report gives the first that applies, in this
 * order:
 *  - `evidence_off`: proof collection (`BREEZE_WISP_EVIDENCE_ENABLED`) is
 *    switched off on this server, so no restart is proven and the lane is
 *    refused;
 *  - `promotion_not_removed`: a promotion that was never removed exists
 *    (valid, or ended another way); it is removed before a new one;
 *  - `request_pending`: a request is waiting for its second person
 *    (`pendingRequest`);
 *  - `blocked`: the evidence does not allow one yet (`blockedReason` says why);
 *  - `baseline_off`: the partner baseline triage agent is switched off, or is
 *    not the agent this org's evidence is keyed by, so the executor would
 *    refuse;
 *  - `no_second_person`: nobody but this reader could approve it here.
 */
export const WISP_PROMOTION_REQUEST_REFUSALS = [
  'evidence_off',
  'promotion_not_removed',
  'request_pending',
  'blocked',
  'baseline_off',
  'no_second_person',
] as const;
export type WispPromotionRequestRefusal = (typeof WISP_PROMOTION_REQUEST_REFUSALS)[number];

/** A Wisp-lane promotion request still waiting for its second person, in words a person reads. */
export interface WispPromotionPendingDto {
  /** Display name of the person who asked. */
  requestedBy: string;
  /** ISO 8601. */
  requestedAt: string;
}

/** The one operation a Wisp-lane promotion may name in this wave. */
export const WISP_PILOT_OP_KEY = 'manage_services:restart' as const;

/** The promotion currently held for an operation, in words a person reads. */
export interface WispPromotionCurrentDto {
  id: string;
  /** ISO 8601. */
  promotedAt: string;
  /** Display name of the person who requested the promotion. */
  requestedBy: string;
  /** Display name of the person who approved it. */
  approvedBy: string;
  /** False once the promotion no longer counts; `invalidBy` says why. */
  valid: boolean;
  invalidBy: WispPromotionInvalidBy | null;
}

/** Promotion standing of the pilot operation: proven restarts against the bar, and the current promotion. */
export interface WispTrustPromotionDto {
  /** Proven (credited, held) restarts. */
  creditedHeld: number;
  bar: number;
  /** ISO 8601 of the earliest credited restart, or null when there is none. */
  earliestCreditedAt: string | null;
  blockedReason: WispPromotionBlockedReason | null;
  current: WispPromotionCurrentDto | null;
  /** The newest request for this promotion still waiting for its second person, or null. */
  pendingRequest: WispPromotionPendingDto | null;
  /** Null when the person reading can request a promotion now; otherwise the first reason they cannot. */
  requestRefusal: WispPromotionRequestRefusal | null;
  /** Always false: a promotion records trust but does not let Wisp act unattended. */
  actingAvailable: false;
}

/** At most this many operations in one report, by `proposed` descending. */
export const WISP_TRUST_MAX_OPERATIONS = 50;

/** At most this many attempts in one acknowledgement request. */
export const WISP_ACKNOWLEDGE_MAX_ATTEMPTS = 50;

/** Proposal outcomes for one operation (or the org's totals) over the window. */
export interface WispTrustCounts {
  proposed: number;
  notSent: number;
  awaitingApproval: number;
  acceptedByPerson: number;
  acceptedByPolicy: number;
  declined: number;
  expiredOrWithdrawn: number;
  /** Refused at release: the service was running (`wisp_service_running`). */
  notRunRunning: number;
  /** Refused at release: monitoring could not confirm the service was down (`wisp_service_unconfirmed`). */
  notRunUnconfirmed: number;
  /**
   * Approved, never sent to the device for another reason: a `failed` attempt
   * whose disposition is `not_dispatched` (a command refused before send, no
   * command row, a stop before the tool ran), or a legacy one never claimed.
   * An older API omits it; readers treat a missing value as 0.
   */
  notRunOther: number;
  done: number;
  /** Failed after it was sent (`wisp_dispatch = 'dispatched'`, or C7's legacy reading of one). */
  failed: number;
  /** May have acted; no proof either way (`wisp_dispatch = 'indeterminate'`). */
  indeterminate: number;
  held: number;
  didNotHold: number;
  unknown: number;
  checking: number;
  notChecked: number;
}

/**
 * One unacknowledged adverse attempt: a dispatched failure (`failed`, adverse
 * at `status_changed_at`) or a fix that did not hold (`did_not_hold`, adverse
 * at `wisp_verified_at`).
 */
export interface WispAdverseAttemptDto {
  intentId: string;
  opKey: string;
  kind: 'failed' | 'did_not_hold';
  /** ISO 8601. */
  adverseAt: string;
  deviceName: string | null;
}

/** One page (at most 50) of unacknowledged adverse attempts, ordered by `(adverseAt, intentId)`. */
export interface WispSuspensionPageDto {
  items: WispAdverseAttemptDto[];
  next: { adverseAt: string; intentId: string } | null;
}

export interface WispTrustOperationRow {
  opKey: string;
  counts: WispTrustCounts;
  /** Wisp's own verified fixes against max(promoteThreshold, sweepPromoteThreshold), over the 30-day graduation window. */
  graduation: {
    assessmentVerified: number;
    bar: number;
    blockedReason: WispAssessmentBlockedReason | null;
    promoted: boolean;
  } | null;
  /** Count of unacknowledged adverse attempts; > 0 = suspended. The attempts come from the suspensions endpoint. */
  adverseCount: number;
  /**
   * Non-null for the pilot operation only (`WISP_PILOT_OP_KEY`). W03a never
   * acts, so `actingAvailable` is always false.
   */
  promotion: WispTrustPromotionDto | null;
}

export type WispTrustReportResponse = WispTrustReportDto | { withheld: 'site_restricted' };

export interface WispTrustReportDto {
  orgId: string;
  windowDays: AiAgentImpactWindow;
  generatedAt: string;
  totals: WispTrustCounts;
  /** By `proposed` descending, at most `WISP_TRUST_MAX_OPERATIONS`. */
  operations: WispTrustOperationRow[];
  /** Legacy refused rows of a multiplexer whose sub-operation key is not `action`. */
  unclassified: number;
  /** Legacy rows (no stored key) beyond the 10,000 keyed from stored arguments. */
  legacyRowsOmitted: number;
}

/**
 * An adverse attempt exactly as the page showed it. The server acknowledges it
 * only while it is still unacknowledged and still adverse with the same kind
 * and adverse time; any difference refuses the whole request.
 */
export interface WispAcknowledgeAttempt {
  intentId: string;
  kind: 'failed' | 'did_not_hold';
  /** ISO 8601, as shown. */
  adverseAt: string;
}

/**
 * `POST /ai/agents/wisp-trust/acknowledge`. The step-up grant is bound to
 * `{ orgId, opKey, attempts, reason }`. At most `WISP_ACKNOWLEDGE_MAX_ATTEMPTS`
 * attempts.
 */
export interface WispAcknowledgeRequest {
  orgId: string;
  opKey: string;
  attempts: WispAcknowledgeAttempt[];
  reason: string;
  stepUpGrantId: string;
}

export interface WispAcknowledgeResponse {
  /** Intent ids this request acknowledged. */
  acknowledged: string[];
  /** Intent ids someone else acknowledged first; skipped. */
  alreadyAcknowledged: string[];
  /** True while the operation still has an unacknowledged adverse attempt. */
  stillSuspended: boolean;
}
