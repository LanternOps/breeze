/**
 * Wisp autonomy ladder W03b (#12956; plan B30, "What the canary measures";
 * wave map C10) — the canary report's numbers from its cohort rows. Pure: the
 * reads are in `canaryReport.ts`.
 *
 * **The cohort** is every Wisp proposal (`trigger_kind = 'wisp_assessment'`)
 * of the org and operation created in the window whose run belongs to the
 * grant. Nothing is filtered by the decision, the sample or the promotion: a
 * proposal with no record of either is still in the cohort, and what it lacks
 * is counted in `missing`. A proposal of the org, operation and window whose
 * run has no grant link (`attributed: false`) cannot be placed under this
 * grant or any other; it is not in `cohort`, and it is counted in the
 * `missing` of every number whose population it would belong to (by its
 * recorded level).
 *
 * Populations, each a subset of the one before where it applies:
 *  - candidates: recorded `act_within_policy` (or recorded `authorized`);
 *  - authorised: decision record `authorized`;
 *  - claimed: a command bound (`wisp_command_id`); a claim is not a write;
 *  - with a device result: disposition `dispatched`;
 *  - Ask rows: recorded `ask` (the sample's population).
 * Every number gives `value`, `denominator`, `missing` and `label`; a number
 * that cannot be measured has `value: null` and `unavailable`, never 0.
 */
import {
  parseWispWithdrawnErrorCode,
  WISP_NOT_DELIVERED_ERROR_CODE,
  WISP_UNATTENDED_AUTHORIZED,
  WISP_UNATTENDED_PERSON_PREFIX,
  WISP_UNATTENDED_REFUSAL_REASONS,
  WISP_UNATTENDED_SAMPLE_PREFIX,
  type WispCanaryLabel,
  type WispCanaryNumber,
  type WispCanaryReportDto,
  type WispCanaryUnavailableReason,
  type WispUnattendedRefusalReason,
  type WispWithdrawalReason,
} from '@breeze/shared';

/** One cohort row as the canary reads it. */
export interface WispCanaryCohortRow {
  id: string;
  status: string;
  errorCode: string | null;
  /** `assessment_autonomy` recorded on the proposal. */
  level: string | null;
  /** `wisp_unattended_reason`: `authorized`, `person:<why>`, `sample:<why>`, or null. */
  reason: string | null;
  commandId: string | null;
  dispatch: string | null;
  verification: string | null;
  /** The run carries this grant (false: the run has no grant link). */
  attributed: boolean;
  /** The attempt's fix watch exists. */
  watchFound: boolean;
  /** The watch carries W03a's proof (`wisp_proof_command_id`). */
  proven: boolean;
  /** The approval requests of the proposal (the person's decision). */
  approvals: { approved: boolean; denied: boolean; pending: boolean; total: number };
}

/** The sample reason of an Ask row that passed every term but its recorded level: individually eligible. */
export const WISP_CANARY_ELIGIBLE_SAMPLE = `${WISP_UNATTENDED_SAMPLE_PREFIX}level:recorded`;

/** The error code a proposal closes with when nobody could approve it (and its site-ceiling variant). */
const NO_APPROVER_PREFIX = 'no_eligible_approvers';

const TERMINAL: ReadonlySet<string> = new Set(['completed', 'failed', 'cancelled', 'expired']);
const REFUSAL_REASONS: ReadonlySet<string> = new Set(WISP_UNATTENDED_REFUSAL_REASONS);

export function canaryNumber(
  value: number,
  denominator: number | null,
  missing: number,
  label: WispCanaryLabel | null = null,
): WispCanaryNumber {
  return { value, denominator, missing, unavailable: null, label };
}

/** A number that cannot be measured: `value` null with its reason, never 0. */
export function canaryUnavailable(
  unavailable: WispCanaryUnavailableReason,
  denominator: number | null,
  label: WispCanaryLabel | null = null,
): WispCanaryNumber {
  return { value: null, denominator, missing: 0, unavailable, label };
}

/** True when the attempt has ended (the final report's audit entry is then expected). */
export function isWispCanaryTerminal(status: string): boolean {
  return TERMINAL.has(status);
}

/** The numbers computed from the cohort rows alone. */
export type WispCanaryCohortNumbers = Pick<
  WispCanaryReportDto,
  | 'cohort'
  | 'authorized'
  | 'claimed'
  | 'deviceResult'
  | 'provenHold'
  | 'socketAccepted'
  | 'notSent'
  | 'couldNotConfirm'
  | 'withdrawn'
  | 'withdrawnByReason'
  | 'deviceTimeouts'
  | 'askSample'
  | 'handedToPerson'
  | 'handedToPersonByReason'
  | 'auditComplete'
>;

/**
 * The cohort numbers. `expectedAuditIds(row)` gives the audit ids an
 * authorised row must have (the decision's, and the final report's once it
 * has ended); `presentAuditIds` the ones that exist.
 */
export function tallyWispCanaryCohort(
  rows: readonly WispCanaryCohortRow[],
  audit: { expectedAuditIds: (row: WispCanaryCohortRow) => string[]; presentAuditIds: ReadonlySet<string> },
): WispCanaryCohortNumbers {
  const cohort = rows.filter((r) => r.attributed);
  const unattributed = rows.filter((r) => !r.attributed);
  const isCandidate = (r: WispCanaryCohortRow) => r.level === 'act_within_policy' || r.reason === WISP_UNATTENDED_AUTHORIZED;
  const isAsk = (r: WispCanaryCohortRow) => r.level === 'ask' && r.reason !== WISP_UNATTENDED_AUTHORIZED;

  // Candidates and the decision.
  const candidates = cohort.filter(isCandidate);
  const unattributedCandidates = unattributed.filter(isCandidate).length;
  const undecided = candidates.filter((r) => r.reason === null).length;
  const authorizedRows = candidates.filter((r) => r.reason === WISP_UNATTENDED_AUTHORIZED);

  // Handed to a person, by the first failing term.
  const personRows = candidates.filter((r) => r.reason?.startsWith(WISP_UNATTENDED_PERSON_PREFIX) === true);
  const handedToPersonByReason: Partial<Record<WispUnattendedRefusalReason, number>> = {};
  let unknownPersonReason = 0;
  for (const row of personRows) {
    const why = row.reason!.slice(WISP_UNATTENDED_PERSON_PREFIX.length);
    if (REFUSAL_REASONS.has(why)) {
      const key = why as WispUnattendedRefusalReason;
      handedToPersonByReason[key] = (handedToPersonByReason[key] ?? 0) + 1;
    } else {
      unknownPersonReason += 1;
    }
  }

  // After authorisation: claimed, withdrawn, or still waiting for its claim.
  const awaitingClaim = authorizedRows.filter((r) => r.commandId === null && r.status === 'approved').length;
  const claimedRows = authorizedRows.filter((r) => r.commandId !== null);
  const withdrawnRows = authorizedRows.filter((r) => r.status === 'cancelled' && parseWispWithdrawnErrorCode(r.errorCode) !== null);
  const withdrawnByReason: Partial<Record<WispWithdrawalReason, number>> = {};
  for (const row of withdrawnRows) {
    const reason = parseWispWithdrawnErrorCode(row.errorCode)!;
    withdrawnByReason[reason] = (withdrawnByReason[reason] ?? 0) + 1;
  }

  // After the claim: the delivery outcome, recorded once as the disposition.
  const noOutcome = claimedRows.filter((r) => r.dispatch === null).length;
  const dispatched = claimedRows.filter((r) => r.dispatch === 'dispatched');
  const notSent = claimedRows.filter((r) => r.status === 'failed' && r.errorCode === WISP_NOT_DELIVERED_ERROR_CODE).length;
  const unconfirmed = claimedRows.filter((r) => r.dispatch === 'indeterminate').length;

  // After a device result: only a held verdict with W03a's proof is a proven hold.
  const completed = dispatched.filter((r) => r.status === 'completed');
  const provenHolds = completed.filter((r) => r.verification === 'held' && r.proven).length;
  const verdictMissing = completed.filter((r) => r.verification === null || (r.verification === 'held' && !r.watchFound)).length;

  // The Ask sample, joined to the person's decision.
  const askRows = cohort.filter(isAsk);
  const unattributedAsk = unattributed.filter(isAsk).length;
  const eligible = askRows.filter((r) => r.reason === WISP_CANARY_ELIGIBLE_SAMPLE);
  const noApprover = askRows.filter((r) => r.reason === null && r.status === 'cancelled' && r.errorCode?.startsWith(NO_APPROVER_PREFIX) === true).length;
  const notSampled = askRows.filter((r) => r.reason === null).length - noApprover;
  let approved = 0;
  let declined = 0;
  let expired = 0;
  let pending = 0;
  let decisionUnread = 0;
  for (const row of eligible) {
    const a = row.approvals;
    if (a.approved) approved += 1;
    else if (a.denied) declined += 1;
    else if (a.pending) pending += 1;
    else if (a.total > 0) expired += 1;
    else decisionUnread += 1;
  }

  // Audit completeness: every authorised row's expected entries exist.
  let auditComplete = 0;
  for (const row of authorizedRows) {
    if (audit.expectedAuditIds(row).every((id) => audit.presentAuditIds.has(id))) auditComplete += 1;
  }

  return {
    cohort: cohort.length,
    authorized: canaryNumber(authorizedRows.length, candidates.length, undecided + unattributedCandidates),
    claimed: canaryNumber(claimedRows.length, authorizedRows.length, awaitingClaim, 'claim_not_write'),
    deviceResult: canaryNumber(dispatched.length, claimedRows.length, noOutcome),
    provenHold: canaryNumber(provenHolds, dispatched.length, verdictMissing),
    socketAccepted: canaryUnavailable('not_persisted', claimedRows.length),
    notSent: canaryNumber(notSent, claimedRows.length, noOutcome),
    couldNotConfirm: canaryNumber(unconfirmed, claimedRows.length, noOutcome),
    withdrawn: canaryNumber(withdrawnRows.length, authorizedRows.length, awaitingClaim),
    withdrawnByReason,
    deviceTimeouts: canaryUnavailable('stored_as_failed', dispatched.length),
    askSample: {
      sampled: canaryNumber(
        eligible.length,
        askRows.length,
        notSampled + unattributedAsk + decisionUnread,
        'individually_eligible_when_sampled',
      ),
      approved,
      declined,
      expired,
      pending,
      noApprover,
      notSampled,
    },
    handedToPerson: canaryNumber(
      personRows.length,
      candidates.length,
      undecided + unattributedCandidates + unknownPersonReason,
      'first_gate_only',
    ),
    handedToPersonByReason,
    auditComplete: canaryNumber(auditComplete, authorizedRows.length, authorizedRows.length - auditComplete),
  };
}
