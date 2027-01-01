/**
 * Words for what happens around the approval on screen: a request that ended,
 * one that is being opened, and what a screen reader says of the page. Pure, so
 * that the wording is tested without a React Native runtime.
 */
import type { ApprovalNotice, ApprovalOpening, NoticeOutcome } from '../../store/approvalsSlice';
import type { ApprovalDeviceListData, ApprovalRequest } from '../../services/approvals';
import { getApprovalCopy } from './approvalCopy';

export type { NoticeOutcome };

const OUTCOME: Record<NoticeOutcome, string> = {
  approved: 'was already approved.',
  denied: 'was already denied.',
  expired: 'has expired.',
  reported: 'was already reported as suspicious.',
  confirmed: 'was approved.',
  refused: 'was not approved.',
  declined: 'was denied.',
  flagged: 'was reported as suspicious.',
  decided: 'was already decided.',
  removed: 'was closed, because what it was for has been removed.',
  gone: 'is no longer waiting for a decision.',
};

/** Longer titles are cut in a message: the request on screen needs the room. */
const TITLE_MAX = 80;

/** What ended and how; with another request on screen, also that it is another one. */
export function noticeText(notice: ApprovalNotice): string {
  const headline = getApprovalCopy(notice.approval).headline;
  const title = headline.length > TITLE_MAX ? `${headline.slice(0, TITLE_MAX - 1)}…` : headline;
  const text = `“${title}” ${OUTCOME[notice.outcome]}`;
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
  if (opening.phase === 'gone') {
    return { text: 'That request is no longer available. This is a different request.', action: null };
  }
  if (waiting) return { text: 'Another request is waiting.', action: 'show' };
  return opening.phase === 'loading'
    ? { text: 'Loading another request…', action: null }
    : { text: 'Couldn’t load another request.', action: 'retry' };
}

/** Spoken when another request comes on screen, or when a message appears over it. */
export function focusAnnouncement(headline: string, notice: string | null): string {
  return `${notice ? `${notice} ` : ''}Now showing: ${headline}`;
}

const sameName = (a: string, b: string | null | undefined) =>
  a.trim().toLowerCase() === (b ?? '').trim().toLowerCase();

/** The organization beside the client. Not when the customer tenant below says the same name. */
export function organizationLine(a: Pick<ApprovalRequest, 'orgName' | 'customerTenant'>): string | null {
  return a.orgName && !sameName(a.orgName, a.customerTenant) ? a.orgName : null;
}

/** The devices of a software removal, without the organization when it stands beside the client already. */
export function deviceListUnder(
  list: ApprovalDeviceListData | null | undefined,
  organization: string | null,
): ApprovalDeviceListData | null {
  if (!list) return null;
  return organization && sameName(organization, list.orgName) ? { ...list, orgName: null } : list;
}

/** A decision that came too late. Null for any other error. */
export function settledDecisionMessage(code: string): string | null {
  // Not "elsewhere": after a lost answer it may have been this person's own decision.
  if (code === 'ALREADY_DECIDED') return 'This request was already decided.';
  if (code === 'EXPIRED') return 'This request expired.';
  if (code === 'TARGET_REMOVED') return 'The device, session or request this approval was for has been removed.';
  return null;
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
