/**
 * Words for what happens around the approval on screen: a request that ended,
 * one that is being opened, and what a screen reader says of the page. Pure, so
 * that the wording is tested without a React Native runtime.
 */
import type { ApprovalNotice, ApprovalOpening, NoticeOutcome } from '../../store/approvalsSlice';
import { getApprovalCopy } from './approvalCopy';

export type { NoticeOutcome };

const OUTCOME: Record<NoticeOutcome, string> = {
  approved: 'was already approved.',
  denied: 'was already denied.',
  expired: 'has expired.',
  reported: 'was already reported as suspicious.',
  gone: 'is no longer waiting for a decision.',
};

/** What ended and how; with another request on screen, also that it is another one. */
export function noticeText(notice: ApprovalNotice): string {
  const text = `“${getApprovalCopy(notice.approval).headline}” ${OUTCOME[notice.outcome]}`;
  return notice.shownFor === null ? text : `${text} This is a different request.`;
}

export interface OpeningLine {
  text: string;
  /** `retry` reads the request again, `show` goes to it: it is in the queue already. */
  action: 'retry' | 'show' | null;
}

/** The line about the request being opened. `waiting`: it has come into the queue meanwhile. */
export function openingLine(opening: Pick<ApprovalOpening, 'id' | 'phase'> | null, waiting: boolean): OpeningLine | null {
  if (!opening) return null;
  if (opening.phase === 'gone') return { text: 'That request is no longer available.', action: null };
  if (waiting) return { text: 'Another request is waiting.', action: 'show' };
  return opening.phase === 'loading'
    ? { text: 'Loading another request…', action: null }
    : { text: 'Couldn’t load another request.', action: 'retry' };
}

/** Spoken when another request comes on screen, or when a message appears over it. */
export function focusAnnouncement(headline: string, notice: string | null): string {
  return `${notice ? `${notice} ` : ''}Now showing: ${headline}`;
}

export function requesterSpokenLabel(
  client: string,
  orgName: string | null,
  machine: string | null,
  requestedAt: string,
): string {
  return [`Requested by ${client}`, orgName && `for ${orgName}`, machine && `from ${machine}`, requestedAt]
    .filter(Boolean)
    .join(', ');
}

/** Body of the banner about push messages. It names the settings of this phone. */
export function pushFailedBody(os: string): string {
  const settings = os === 'android' ? 'Android settings' : 'iOS Settings';
  return `Approval requests won’t reach this device. Check that notifications are allowed for Breeze in ${settings}, then sign in again.`;
}
