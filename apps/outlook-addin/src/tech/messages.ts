/**
 * The sentences a technician reads in the pane. The server answers with codes;
 * none of them belongs on the screen. The raw status and code go to the
 * console, where support can find them.
 */
import { ApiError, AuthBlockedError } from '@breeze/office-addin-core';
import { TechApiError } from './api';

/** What one action says when it does not succeed. */
export interface ActionSentences {
  /** "The ticket could not be created." */
  failed: string;
  /** No answer came, so nobody knows whether it was done. Omit it for a read. */
  unknown?: string;
  /** The technician's role does not allow it. */
  forbidden?: string;
}

/** After a 401. The sign-in screen lies over the pane, which keeps its text. */
export const SIGNED_OUT = 'You were signed out, so nothing was sent. Sign in again, then repeat.';

/** The sign-in could not be renewed without a connection. No screen comes: it goes on by itself. */
export const NO_CONNECTION = 'There was no connection to Breeze, so nothing was sent. Try again.';

/** The two sentences that are over as soon as a request works. */
export const SIGN_IN_SENTENCES: readonly string[] = [SIGNED_OUT, NO_CONNECTION];

/** "Internal note" cannot carry over to a follow-up: the email becomes the
 *  description of a new ticket. */
export const FOLLOW_UP_VISIBLE =
  'A follow-up is not an internal note: the email becomes its description, which the requester can see in the portal.';

const CODE_SENTENCES: Record<string, string> = {
  not_found: 'This ticket or organization is not available to you any more.',
  tenant_inactive: 'Your Breeze account is not active. Ask your administrator.',
  service_unavailable: 'Breeze is not available right now. Try again in a few minutes.',
  rate_limited: 'Too many requests. Wait a minute and try again.',
  ticket_closed: 'This ticket is closed.',
  message_linked_elsewhere: 'This email is already linked to another ticket.',
  follow_up_target_not_closed: 'That ticket is open again. Link the email to it instead of creating a follow-up.',
  // Time entries (services/timeEntryService.ts).
  TICKET_NOT_FOUND: 'This ticket is not available to you any more.',
  TICKET_ORG_DENIED: 'This ticket is not available to you any more.',
  ORG_DENIED: 'You do not have access to this organization.',
  INVALID_RANGE: 'The end must be after the start.',
  TIME_ENTRY_TOO_LONG: 'One entry can hold 24 hours at most.',
  TIME_ENTRY_START_IN_FUTURE: 'The start is in the future.',
  TIME_ENTRY_START_TOO_EARLY: 'The start is too long ago. Check the year.',
  ENTRY_RUNNING: 'Another timer was started at the same moment. Look at the timer and try again.',
  ENTRY_CHANGED: 'Your timer was changed somewhere else. Look at it and try again.',
  NO_RUNNING_TIMER: 'No timer is running any more.',
  WORK_TYPE_NOT_FOUND: 'This work type is not available any more. Choose another one.',
  // Customer work approval (#8196). The add-in only ever gets APPROVAL_REQUIRED
  // on a timer start; the rest are here so that none can show as a code.
  APPROVAL_REQUIRED: 'Approval required. Ask a human to request customer approval, or log this as non-billable.',
  APPROVAL_REQUEST_PENDING: 'This ticket is waiting on customer approval, so that change is blocked for now.',
  SOURCE_AWAITING_APPROVAL: 'Some time on this ticket is awaiting customer approval and cannot be invoiced yet.',
  REQUEST_NOT_PENDING: 'That approval request was already decided.',
  REQUEST_CHANGED: 'The approval request was updated. Refresh and review it again.',
  REQUEST_EXPIRED: 'The approval request expired.',
  MANAGE_BILLING_REQUIRED:
    'You do not have permission to change whether time is billable. Ask someone with billing permission, or leave Billing on Default.',
};

function signInEnded(err: unknown): boolean {
  return err instanceof AuthBlockedError || (err instanceof ApiError && err.status === 401);
}

/**
 * True when no answer from Breeze arrived: the connection broke, a proxy
 * answered in its place, or a success could not be read. A write may or may
 * not have happened, so nothing may call it "failed".
 */
export function isOutcomeUnknown(err: unknown): boolean {
  if (signInEnded(err)) return false;
  if (!(err instanceof TechApiError)) return true;
  if (err.status === 408 || err.status === 502 || err.status === 504) return true;
  // `http_<status>`: the body was not one of ours.
  return err.status >= 500 && err.code.startsWith('http_');
}

function asSentence(text: string): string {
  const trimmed = text.trim();
  const capitalised = trimmed.charAt(0).toUpperCase() + trimmed.slice(1);
  return /[.!?]$/.test(capitalised) ? capitalised : `${capitalised}.`;
}

/** The one sentence (or two) for a request that did not succeed. */
export function describeError(err: unknown, say: ActionSentences): string {
  if (signInEnded(err)) return err instanceof ApiError && err.code === 'reconnecting' ? NO_CONNECTION : SIGNED_OUT;
  console.warn(
    `[outlook-addin] ${say.failed}`,
    err instanceof TechApiError ? `${err.status} ${err.code}` : err,
  );
  if (isOutcomeUnknown(err)) {
    return say.unknown ?? `${say.failed} Breeze did not answer. Check the connection and try again.`;
  }
  const { status, code, body } = err as TechApiError;
  const known = Object.hasOwn(CODE_SENTENCES, code) ? CODE_SENTENCES[code] : undefined;
  if (known) return known;
  // An IP allowlist refuses with 403 and a sentence of its own.
  if (status === 403 && !code.includes(' ')) return say.forbidden ?? `${say.failed} Your role does not allow it.`;
  if (status < 500 && code.includes(' ')) {
    // A refused field names its path ("subject: Too big…"), which is no use here.
    const refusedField = Boolean(body && typeof body === 'object' && 'details' in body);
    return refusedField
      ? `${say.failed} Breeze did not accept the entries. Check them and try again.`
      : asSentence(code);
  }
  return `${say.failed} Try again. If it happens again, tell your Breeze administrator.`;
}

/** The status words of the web (apps/web ticketConfig.ts `statusConfig`). */
const STATUS_LABELS: Record<string, string> = {
  new: 'New',
  open: 'Open',
  pending: 'Pending',
  on_hold: 'On hold',
  resolved: 'Resolved',
  closed: 'Closed',
};

export function ticketStatusLabel(status: string): string {
  if (Object.hasOwn(STATUS_LABELS, status)) return STATUS_LABELS[status]!;
  return status.charAt(0).toUpperCase() + status.slice(1).replace(/_/g, ' ');
}

/** "T-9", or the id of a ticket that has no number yet. */
export function ticketName(ticket: { id: string; internalNumber: string | null }): string {
  return ticket.internalNumber ?? ticket.id;
}

/** A `message_linked_elsewhere` answer, for when the form that would show the
 *  ticket with its "Open" button is gone. */
export function linkedElsewhereText(body: unknown, outcome: string): string {
  const ticket = (body as { ticket?: { id: string; internalNumber: string | null } | null } | null)?.ticket;
  return ticket
    ? `${outcome} This email is already linked to ${ticketName(ticket)}.`
    : `${outcome} This email is already linked to a ticket you don't have access to.`;
}
