/**
 * Wisp autonomy ladder W03b (#12956; plan D11, D12, B25, B26): what a person
 * reads about an unattended (policy-authorised) Wisp restart, in one place, so
 * the thread's after-action post, the activity history and the approvals views
 * say the same thing about the same attempt.
 *
 * Pure: the caller passes the names (the service as proposed, the device's
 * display name) and the reason-in-words function
 * (`wispWithdrawalReasonInWords` from `services/wisp/unattendedDelivery.ts`, loaded lazily by the caller because its module
 * pulls in the delivery graph). Every string here is words only: no operation
 * key, no id, no error or reason code.
 *
 * "Wisp restarted X" is said only when the attempt's bound command carried an
 * accepted `completed` device result: the release's terminal tail records that
 * as `status = 'completed'` with `wisp_dispatch = 'dispatched'` (`completeReleasedIntent` in
 * `jobs/intentReleaseWorker.ts`), never from the intent's status alone.
 */
import {
  WISP_NOT_DELIVERED_ERROR_CODE,
  WISP_UNATTENDED_AUTHORIZED,
  parseWispWithdrawnErrorCode,
  type WispWithdrawalReason,
} from '@breeze/shared';

/** D11: a policy-decided attempt that is authorised or being sent. */
export const WISP_IN_PROGRESS_SENTENCE = 'Handled by Wisp under your policy, in progress.';
/** D11: a proposal no eligible person could decide (closed at creation). */
export const WISP_NO_APPROVER_SENTENCE = 'Nobody here could approve this, so it was not sent.';
/** D11: a proposal nobody decided before it expired. */
export const WISP_EXPIRED_SENTENCE = 'Nobody decided this in time, so it was not sent.';
/** D11: an attempt whose outcome is not known ("could not confirm"). */
export const WISP_UNCONFIRMED_SENTENCE =
  'Wisp could not confirm whether this restart ran. Unattended restarts are paused here until someone reviews it.';

/**
 * D11: a restart Wisp could not confirm whose failure was accepted later, which
 * ended the operation's promotion (said in the after-action report).
 */
export const WISP_LATE_FAILURE_SENTENCE =
  'A restart Wisp could not confirm later turned out to have failed, so its permission to act here has ended.';

/** The `error_code` prefix creation writes when no eligible approver exists (intentService). */
const NO_ELIGIBLE_APPROVERS_PREFIX = 'no_eligible_approvers';

/** The intent columns the copy reads. */
export interface WispAttemptCopyRow {
  status: string;
  errorCode: string | null;
  decidedVia: string | null;
  triggerKind: string | null;
  wispUnattendedReason: string | null;
  wispDispatch: string | null;
  wispCommandId: string | null;
  /**
   * The fix watch's verdict on a completed restart (`held` / `did_not_hold` /
   * `unknown`), when the reader has it; absent or null = not known yet.
   */
  wispVerification?: string | null;
}

/** What a reader knows beyond the intent row (the after-action report reads it). */
export interface WispAttemptFacts {
  /** The attempt could not be confirmed, its failure was accepted later and the promotion ended. */
  lateFailure?: boolean;
}

/** A Wisp row Breeze's policy authorised to run unattended (D4). */
export function isPolicyAuthorizedWispAttempt(
  row: Pick<WispAttemptCopyRow, 'triggerKind' | 'decidedVia' | 'wispUnattendedReason'>,
): boolean {
  return row.triggerKind === 'wisp_assessment'
    && row.decidedVia === 'policy'
    && row.wispUnattendedReason === WISP_UNATTENDED_AUTHORIZED;
}

/** Whether a closed proposal was closed because nobody could approve it. */
export function isNoEligibleApproverCode(errorCode: string | null): boolean {
  return errorCode?.startsWith(NO_ELIGIBLE_APPROVERS_PREFIX) ?? false;
}

/**
 * Where a policy-authorised attempt stands, for the words a person reads.
 * `ended` is a terminal row none of D11's outcomes describe (for example an
 * expiry): it is said as "did not restart", never as a restart.
 */
export type WispAttemptOutcome =
  | 'in_progress'
  | 'withdrawn'
  | 'not_sent'
  | 'unconfirmed'
  | 'completed'
  | 'failed'
  | 'ended';

const TERMINAL: ReadonlySet<string> = new Set(['completed', 'failed', 'cancelled', 'expired', 'rejected']);

export function wispAttemptOutcome(row: WispAttemptCopyRow): WispAttemptOutcome {
  if (row.status === 'approved' || row.status === 'executing') return 'in_progress';
  if (row.status === 'cancelled' && parseWispWithdrawnErrorCode(row.errorCode) !== null) return 'withdrawn';
  if (row.status === 'failed' && row.errorCode === WISP_NOT_DELIVERED_ERROR_CODE) return 'not_sent';
  if (TERMINAL.has(row.status) && row.wispDispatch === 'indeterminate') return 'unconfirmed';
  if (row.status === 'completed' && row.wispDispatch === 'dispatched' && row.wispCommandId !== null) return 'completed';
  if (row.status === 'failed' && row.wispDispatch === 'dispatched') return 'failed';
  return 'ended';
}

/** The names a sentence uses. */
export interface WispRestartNames {
  service: string;
  device: string;
}

/** The service as proposed and the device's name, with plain fallbacks. */
export function wispRestartNames(
  args: unknown,
  device: { displayName?: string | null; hostname?: string | null } | null,
): WispRestartNames {
  const a = typeof args === 'object' && args !== null && !Array.isArray(args) ? (args as Record<string, unknown>) : {};
  const service = typeof a.serviceName === 'string' && a.serviceName.trim() ? a.serviceName.trim() : 'a service';
  const deviceName = [device?.displayName, device?.hostname].find((n) => typeof n === 'string' && n.trim())?.trim();
  return { service, device: deviceName ?? 'the device' };
}

/** "restart Spooler on FRONT-DESK" — the proposal in words, for a title. */
export function wispRestartLabel(names: WispRestartNames): string {
  return `restart ${names.service} on ${names.device}`;
}

export type ReasonInWords = (reason: WispWithdrawalReason) => string;

/** D11's "then the verdict": a completed restart's sentence once the fix watch has decided. */
function completedSentence(target: string, verdict: string | null | undefined): string {
  switch (verdict) {
    case 'held':
      return `Wisp restarted ${target}. It stayed running.`;
    case 'did_not_hold':
      return `Wisp restarted ${target}, but it did not stay running.`;
    case 'unknown':
      return `Wisp restarted ${target}. Wisp could not tell whether it stayed running.`;
    default:
      return `Wisp restarted ${target}. Checking that it stays running.`;
  }
}

/** D11's sentence for a policy-authorised attempt. */
export function wispAttemptSentence(
  row: WispAttemptCopyRow,
  names: WispRestartNames,
  reasonInWords: ReasonInWords,
  facts: WispAttemptFacts = {},
): string {
  const target = `${names.service} on ${names.device}`;
  const outcome = wispAttemptOutcome(row);
  if (outcome === 'unconfirmed' && facts.lateFailure === true) return WISP_LATE_FAILURE_SENTENCE;
  switch (outcome) {
    case 'in_progress':
      return WISP_IN_PROGRESS_SENTENCE;
    case 'withdrawn': {
      const reason = parseWispWithdrawnErrorCode(row.errorCode);
      return reason ? `Wisp did not restart ${target}: ${reasonInWords(reason)}.` : `Wisp did not restart ${target}.`;
    }
    case 'not_sent':
      return `Wisp did not restart ${target}: the device could not be reached.`;
    case 'unconfirmed':
      return WISP_UNCONFIRMED_SENTENCE;
    case 'completed':
      return completedSentence(target, row.wispVerification);
    case 'failed':
      return `Wisp's restart of ${target} failed.`;
    case 'ended':
      return `Wisp did not restart ${target}.`;
  }
}

/** A short title for the attempt's outcome (the post's title; words only). */
export function wispAttemptTitle(row: WispAttemptCopyRow, facts: WispAttemptFacts = {}): string {
  switch (wispAttemptOutcome(row)) {
    case 'in_progress':
      return 'Wisp is restarting a service';
    case 'completed':
      if (row.wispVerification === 'held') return 'Wisp restarted a service and it stayed running';
      if (row.wispVerification === 'did_not_hold') return 'A service Wisp restarted did not stay running';
      return 'Wisp restarted a service';
    case 'failed':
      return 'Wisp restart failed';
    case 'unconfirmed':
      return facts.lateFailure === true ? 'Wisp restart failed' : 'Wisp could not confirm a restart';
    default:
      return 'Wisp did not restart a service';
  }
}
