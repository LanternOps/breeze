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
import type { AssessmentAutonomyLevel, AssessmentAutonomyTermName, WispUnattendedRefusalReason, WispWithdrawalReason } from './wispAutonomy';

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

/** How a promotion was ended: by an operator, by an organization merge, or by a late failure (W03b). */
export const WISP_PROMOTION_REVOKE_VIAS = ['operator', 'org_merge', 'late_failure'] as const;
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
  /** Whether acting unattended is available for this operation in this org (W03b). */
  actingAvailable: boolean;
  /** The acting line of the pilot operation (W03b); `null` from an older API or when not applicable. */
  acting: WispActingLineDto | null;
}

/** W03b: why acting is or is not on for the pilot operation in an org, in one line. */
export interface WispActingLineDto {
  available: boolean;
  policyOptIn: boolean;
  promotionValid: boolean;
  blocked: boolean;
  grantId: string | null;
  grantLevel: AssessmentAutonomyLevel | null;
  limitedBy: AssessmentAutonomyTermName | null;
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
  /** W03b: an authorised attempt withdrawn before sending. A reader of an older API treats missing as 0. */
  notRunWithdrawn: number;
  /** W03b: an authorised attempt that could not be delivered (`wisp_not_delivered`). A reader of an older API treats missing as 0. */
  notRunNotDelivered: number;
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
 * What an acknowledgement names: `failed` (dispatched failure), `did_not_hold`,
 * or `unconfirmed` (W03b): a policy-authorised attempt that ended "could not
 * confirm" (`indeterminate`). It blocks unattended work until acknowledged but
 * is not adverse.
 */
export const WISP_ACKNOWLEDGE_KINDS = ['failed', 'did_not_hold', 'unconfirmed'] as const;
export type WispAcknowledgeKind = (typeof WISP_ACKNOWLEDGE_KINDS)[number];

/**
 * One unacknowledged adverse attempt: a dispatched failure (`failed`, adverse
 * at `status_changed_at`) or a fix that did not hold (`did_not_hold`, adverse
 * at `wisp_verified_at`).
 */
export interface WispAdverseAttemptDto {
  intentId: string;
  opKey: string;
  kind: WispAcknowledgeKind;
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
   * acts (`actingAvailable` false); W03b may.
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
  kind: WispAcknowledgeKind;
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
  /** True while unattended work of the operation is still held: an unacknowledged adverse attempt, or an unacknowledged attempt Wisp could not confirm. */
  stillSuspended: boolean;
}

// ---------------------------------------------------------------------------
// W03b: the canary report (the numbers that decide whether acting stays on).
// Numbered 1 to 13 as in the W03b plan's "What the canary measures" table.
// ---------------------------------------------------------------------------

/** Largest window, in days, the canary report accepts. */
export const WISP_CANARY_MAX_DAYS = 90;

/** Why a canary number cannot be measured. */
export const WISP_CANARY_UNAVAILABLE_REASONS = ['not_persisted', 'stored_as_failed', 'external'] as const;
export type WispCanaryUnavailableReason = (typeof WISP_CANARY_UNAVAILABLE_REASONS)[number];

/** Caveats a canary number carries. */
export const WISP_CANARY_LABELS = [
  'different_population',
  'point_in_time',
  'external',
  'first_gate_only',
  'individually_eligible_when_sampled',
  'claim_not_write',
] as const;
export type WispCanaryLabel = (typeof WISP_CANARY_LABELS)[number];

/**
 * One canary number. `value` is null only with `unavailable` set: a number that
 * cannot be measured is never reported as 0.
 */
export interface WispCanaryNumber {
  value: number | null;
  denominator: number | null;
  /** Rows that could not be counted (for example, a missing record). */
  missing: number;
  unavailable: WispCanaryUnavailableReason | null;
  label: WispCanaryLabel | null;
}

/** One suspension (an unacknowledged adverse or unconfirmed attempt) in the canary window. */
export interface WispCanarySuspensionItem {
  intentId: string;
  kind: WispAcknowledgeKind;
  /** ISO 8601. */
  adverseAt: string;
  /** ISO 8601, or null while open. */
  acknowledgedAt: string | null;
  hoursToAcknowledge: number | null;
  breached: boolean;
  /** Opened before the window start (`from`). */
  openBeforeFrom: boolean;
}

/**
 * The population a canary measure is taken over, where it is not the grant's
 * cohort: `org_operation` = every attempt of the org and operation whatever
 * its grant or age (suspensions, late-failure revocations);
 * `org_operation_window` = the org, operation and window with no grant
 * (proposals whose run carries no grant link).
 */
export type WispCanaryPopulation = 'org_operation' | 'org_operation_window';

/** Proposals of the org, operation and window whose run has no grant link: reported once, in no grant's numbers. */
export interface WispCanaryUnattributed {
  population: 'org_operation_window';
  proposals: number;
  /** Of them, recorded `act_within_policy` (or `authorized`). */
  candidates: number;
  /** Of them, recorded `ask`. */
  askRows: number;
}

/** `GET` canary report for one org, operation and grant over `[from, to)`. */
export interface WispCanaryReportDto {
  orgId: string;
  opKey: string;
  grantId: string;
  /** ISO 8601. */
  from: string;
  to: string;
  asOf: string;
  /**
   * Every Wisp proposal of the org and operation, under this grant, in the
   * window, whatever its level or outcome (the cohort the numbers describe;
   * grantless proposals are in `unattributed`, never here).
   */
  cohort: number;
  /** (1) Proven holds against the bar. */
  provenHolds: WispCanaryNumber & { bar: number };
  /** (2) Attempts Breeze's policy authorised. */
  authorized: WispCanaryNumber;
  /** (3) Authorised attempts that were claimed for sending. */
  claimed: WispCanaryNumber;
  /** (4) Claimed attempts the device reported a result for. */
  deviceResult: WispCanaryNumber;
  /** (5) Sent attempts whose fix held (a proven hold). */
  provenHold: WispCanaryNumber;
  /** Attempts whose accepted device result was a failure. */
  failedResults: WispCanaryNumber;
  /** Attempts whose fix did not hold. */
  didNotHold: WispCanaryNumber;
  /** (6) Attempts the socket accepted. */
  socketAccepted: WispCanaryNumber;
  /** (7) Authorised attempts never sent. */
  notSent: WispCanaryNumber;
  /** (7a) Attempts that ended "could not confirm". */
  couldNotConfirm: WispCanaryNumber;
  /** (8) Authorised attempts withdrawn before sending. */
  withdrawn: WispCanaryNumber;
  withdrawnByReason: Partial<Record<WispWithdrawalReason, number>>;
  /** (9) Device timeouts. */
  deviceTimeouts: WispCanaryNumber;
  /** (10) The ask sample: eligible attempts handed to a person to compare. */
  askSample: {
    sampled: WispCanaryNumber;
    approved: number;
    declined: number;
    expired: number;
    pending: number;
    noApprover: number;
    notSampled: number;
  };
  /** (11) Proposals handed to a person instead of acted on. */
  handedToPerson: WispCanaryNumber;
  handedToPersonByReason: Partial<Record<WispUnattendedRefusalReason, number>>;
  /** (12) Suspensions and acknowledgement times, over the org and operation (not the grant's cohort). */
  suspensions: {
    items: WispCanarySuspensionItem[];
    breaches: number;
    population: 'org_operation';
    label: 'different_population';
  };
  /** (12a) Promotions ended by a late failure, over the org and operation. */
  lateFailureRevocations: WispCanaryNumber & { population: 'org_operation' };
  /** Grantless proposals of the org, operation and window (counted once, here). */
  unattributed: WispCanaryUnattributed;
  /** (13) Proposals Wisp made anyway, and exposure and audit completeness. */
  proposedAnyway: WispCanaryNumber;
  exposureUsed: WispCanaryNumber;
  auditComplete: WispCanaryNumber;
}

export type WispCanaryReportResponse = WispCanaryReportDto | { withheld: 'site_restricted' };
