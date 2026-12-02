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
 * run has no grant link (`attributed: false`) belongs to no grant's cohort: it
 * is counted ONCE, in `unattributed`, under the org, operation and window
 * (`population: 'org_operation_window'`), and in no grant's numbers.
 *
 * **The four stages** (authorised → command claimed → device result → proven
 * hold) are each counted over ALL candidates (recorded `act_within_policy`,
 * or recorded `authorized`), so one denominator runs through the funnel:
 *  - authorised: decision record `authorized`; missing = candidates the
 *    decision has not recorded yet;
 *  - claimed: a command bound (`wisp_command_id`); a claim is not a write;
 *    missing = authorised attempts still waiting for their claim;
 *  - device result: the ACCEPTED agent result on the bound command
 *    (`terminalCommandAgentStatus`, the same predicate the release worker and
 *    the reaper use), whatever the attempt's recorded delivery outcome; when
 *    the command row is gone, the attempt's own record (`dispatched` and
 *    terminal). Missing = claimed attempts with no device result on record
 *    that were not refused before sending (still in flight, or "could not
 *    confirm" with nothing accepted since);
 *  - proven hold: a `held` verdict on a completed device result that W03a's
 *    per-attempt credit judgment still credits at the report's snapshot
 *    (`credited`). Missing = completed device results with no verdict yet, or
 *    graded `held` with no proof recorded.
 * `failedResults` (over the device results) and `didNotHold` (over the
 * completed device results) are the two adverse counts the acceptance bar
 * reads. The delivery outcome is kept apart: `notSent` and `couldNotConfirm`
 * count the recorded disposition over the claims.
 *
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

/**
 * The canary report on the wire: the shared DTO plus the W03b fix-round
 * fields (session A folds them into `WispCanaryReportDto`):
 *  - `failedResults`, `didNotHold`: the two adverse counts;
 *  - `unattributed`: grantless proposals, once;
 *  - `suspensions.population` / `.label` and
 *    `lateFailureRevocations.population`: org-wide measures, labelled.
 */
export type WispCanaryReportWire = Omit<WispCanaryReportDto, 'suspensions' | 'lateFailureRevocations'> & {
  failedResults: WispCanaryNumber;
  didNotHold: WispCanaryNumber;
  unattributed: WispCanaryUnattributed;
  suspensions: WispCanaryReportDto['suspensions'] & { population: 'org_operation'; label: 'different_population' };
  lateFailureRevocations: WispCanaryNumber & { population: 'org_operation' };
};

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
  /** The recorded delivery outcome (`wisp_dispatch`). */
  dispatch: string | null;
  verification: string | null;
  /** `wisp_reported`: the report phase claimed (`attempt`, `final`) or null. */
  reported: string | null;
  /** The run carries this grant (false: the run has no grant link). */
  attributed: boolean;
  /** The bound command row exists. */
  commandFound: boolean;
  /** The accepted agent result on the bound command (`terminalCommandAgentStatus`), or null. */
  commandResult: 'completed' | 'failed' | null;
  /** A fix watch of the attempt carries W03a's proof (`wisp_proof_command_id`). */
  proven: boolean;
  /** W03a's per-attempt credit judgment, at the report's snapshot, keeps a proven watch's credit. */
  credited: boolean;
  /** The approval requests of the proposal (the person's decision). */
  approvals: { approved: boolean; declined: boolean; pending: boolean; total: number };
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

/**
 * The device's answer to the attempt: the accepted result on the bound
 * command; with no command row left, the attempt's own record of a device
 * result (`dispatched`, ended `completed` or `failed`); otherwise null.
 */
export function wispCanaryDeviceResult(
  row: Pick<WispCanaryCohortRow, 'commandId' | 'commandFound' | 'commandResult' | 'dispatch' | 'status'>,
): 'completed' | 'failed' | null {
  if (row.commandId === null) return null;
  if (row.commandFound) return row.commandResult;
  if (row.dispatch === 'dispatched' && (row.status === 'completed' || row.status === 'failed')) return row.status;
  return null;
}

/** The numbers computed from the cohort rows alone. */
export type WispCanaryCohortNumbers = Pick<
  WispCanaryReportWire,
  | 'cohort'
  | 'authorized'
  | 'claimed'
  | 'deviceResult'
  | 'provenHold'
  | 'failedResults'
  | 'didNotHold'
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
  | 'unattributed'
>;

/**
 * The cohort numbers. `expectedAuditIds(row)` gives the audit ids an
 * authorised row must have; `presentAuditIds` the ones that exist.
 */
export function tallyWispCanaryCohort(
  rows: readonly WispCanaryCohortRow[],
  audit: { expectedAuditIds: (row: WispCanaryCohortRow) => string[]; presentAuditIds: ReadonlySet<string> },
): WispCanaryCohortNumbers {
  const cohort = rows.filter((r) => r.attributed);
  const unattributedRows = rows.filter((r) => !r.attributed);
  const isCandidate = (r: WispCanaryCohortRow) => r.level === 'act_within_policy' || r.reason === WISP_UNATTENDED_AUTHORIZED;
  const isAsk = (r: WispCanaryCohortRow) => r.level === 'ask' && r.reason !== WISP_UNATTENDED_AUTHORIZED;

  // Candidates and the decision.
  const candidates = cohort.filter(isCandidate);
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

  // After the claim: the delivery outcome as recorded (the disposition), kept apart from the device result.
  const noOutcome = claimedRows.filter((r) => r.dispatch === null).length;
  const notSent = claimedRows.filter((r) => r.status === 'failed' && r.errorCode === WISP_NOT_DELIVERED_ERROR_CODE).length;
  const unconfirmed = claimedRows.filter((r) => r.dispatch === 'indeterminate').length;

  // The device result: the accepted answer on the bound command.
  const withResult = claimedRows.filter((r) => wispCanaryDeviceResult(r) !== null);
  const resultMissing = claimedRows.filter((r) => wispCanaryDeviceResult(r) === null && r.dispatch !== 'not_dispatched').length;
  const failedResults = withResult.filter((r) => wispCanaryDeviceResult(r) === 'failed').length;

  // After a completed device result: only W03a credit, judged now, is a proven hold.
  const completed = withResult.filter((r) => wispCanaryDeviceResult(r) === 'completed');
  const provenHolds = completed.filter((r) => r.verification === 'held' && r.proven && r.credited).length;
  const verdictMissing = completed.filter((r) => r.verification === null).length;
  const proofMissing = completed.filter((r) => r.verification === 'held' && !r.proven).length;
  const didNotHold = completed.filter((r) => r.verification === 'did_not_hold').length;

  // The Ask sample, joined to the person's decision.
  const askRows = cohort.filter(isAsk);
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
    else if (a.declined) declined += 1;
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
    authorized: canaryNumber(authorizedRows.length, candidates.length, undecided),
    claimed: canaryNumber(claimedRows.length, candidates.length, awaitingClaim, 'claim_not_write'),
    deviceResult: canaryNumber(withResult.length, candidates.length, resultMissing),
    provenHold: canaryNumber(provenHolds, candidates.length, verdictMissing + proofMissing),
    failedResults: canaryNumber(failedResults, withResult.length, resultMissing),
    didNotHold: canaryNumber(didNotHold, completed.length, verdictMissing),
    socketAccepted: canaryUnavailable('not_persisted', claimedRows.length),
    notSent: canaryNumber(notSent, claimedRows.length, noOutcome),
    couldNotConfirm: canaryNumber(unconfirmed, claimedRows.length, noOutcome),
    withdrawn: canaryNumber(withdrawnRows.length, authorizedRows.length, awaitingClaim),
    withdrawnByReason,
    deviceTimeouts: canaryUnavailable('stored_as_failed', withResult.length),
    askSample: {
      sampled: canaryNumber(
        eligible.length,
        askRows.length,
        notSampled + decisionUnread,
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
      undecided + unknownPersonReason,
      'first_gate_only',
    ),
    handedToPersonByReason,
    auditComplete: canaryNumber(auditComplete, authorizedRows.length, authorizedRows.length - auditComplete),
    unattributed: {
      population: 'org_operation_window',
      proposals: unattributedRows.length,
      candidates: unattributedRows.filter(isCandidate).length,
      askRows: unattributedRows.filter(isAsk).length,
    },
  };
}
