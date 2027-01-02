/**
 * The figures for links sent by mail, and how a failed send is judged.
 * No database, no Redis: everything here is a constant or a pure function.
 */
import type { MailLinkPurpose } from '../../db/schema/mailLinks';
import type { EmailSendHeldError, EmailTransportError } from '../email';

const HOUR = 60 * 60;
const DAY = 24 * HOUR;

/** How long a link works. Counted from the mail, except for a sign-up: from the sign-up. */
export const MAIL_LINK_LIFETIME_SECONDS: Record<MailLinkPurpose, number> = {
  password_reset: HOUR,
  signup: HOUR,
  staff_invite: 7 * DAY,
  portal_invite: 7 * DAY,
  portal_password_reset: HOUR,
  portal_self_register: 30 * 60,
};

/** A mail that has not left by then is given up: the link's lifetime, and never more than a day. */
export function mailUntilSeconds(purpose: MailLinkPurpose): number {
  return Math.min(MAIL_LINK_LIFETIME_SECONDS[purpose], DAY);
}

/** The person who signs up may use the link for an hour after signing up, not after the mail. */
export function lifetimeStartsAtMail(purpose: MailLinkPurpose): boolean {
  return purpose !== 'signup';
}

/** No request leads to more mails than this, whatever happens to the processes that send them. */
export const MAX_MAILS_PER_REQUEST = 2;

/**
 * An attempt that has not settled after this is taken over. Longer than the
 * longest default transport timeout (Mailgun, 120 s), so a slow send is not
 * mistaken for a dead process.
 */
export const MAIL_CLAIM_SECONDS = 180;

/** A request nobody has started after this has lost its job. */
export const MAIL_JOB_LOST_AFTER_SECONDS = 30;

/** Pause after an attempt that may or may not have reached the mail server. */
export const MAIL_RETRY_SECONDS = 60;

/** Longest pause between attempts the mail server refused. */
export const MAIL_RETRY_MAX_SECONDS = 15 * 60;

/** At most one reset mail, and one sign-up mail, per address in this time. */
export const MAIL_COOLDOWN_SECONDS = 5 * 60;

/** How long the record of an invitation stays after its link expired, so staff still see an unsent mail. */
export const INVITE_RECORD_KEPT_DAYS = 30;

/**
 * What a failed send means:
 *   permanent: the mail server will not take this message; do not try again.
 *   refused:   it certainly did not take the message; try again later.
 *   unknown:   the message may have left. It counts as a mail sent.
 */
export type MailFailure =
  | { kind: 'permanent' }
  | { kind: 'refused'; retryAt?: Date }
  | { kind: 'unknown' };

/** SMTP replies that judge the login or the session, not the message. */
const SMTP_SESSION_REFUSALS = new Set([530, 534, 535, 538]);

const NOT_CONNECTED = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH', 'EDNS', 'UND_ERR_CONNECT_TIMEOUT']);
const CONNECTING = new Set(['connect', 'getaddrinfo']);
/** nodemailer: the server did not answer, or did not greet. Its SOCKET_TIMEOUT can come after the message. */
const NO_GREETING = new Set(['CONNECT_TIMEOUT', 'GREETING_TIMEOUT']);

/** The mail server was never reached, so no part of the message left. */
function neverConnected(err: unknown, depth = 0): boolean {
  if (!err || typeof err !== 'object' || depth > 4) return false;
  const { code, syscall, timeoutType, cause } = err as Record<'code' | 'syscall' | 'timeoutType' | 'cause', unknown>;
  return NOT_CONNECTED.has(String(code))
    || CONNECTING.has(String(syscall))
    || NO_GREETING.has(String(timeoutType))
    || neverConnected(cause, depth + 1);
}

// By name, so this module does not load the whole mail service.
const isHeld = (err: unknown): err is EmailSendHeldError => err instanceof Error && err.name === 'EmailSendHeldError';
const isTransport = (err: unknown): err is EmailTransportError => err instanceof Error && err.name === 'EmailTransportError';

export function classifyMailFailure(err: unknown): MailFailure {
  if (isHeld(err)) return { kind: 'refused', retryAt: err.retryAt };
  if (neverConnected(err)) return { kind: 'refused' };
  if (isTransport(err)) {
    const smtp = err.smtpResponseCode;
    if (smtp !== undefined) {
      return smtp >= 500 && !SMTP_SESSION_REFUSALS.has(smtp) ? { kind: 'permanent' } : { kind: 'refused' };
    }
    const http = err.statusCode;
    if (http === 400 || http === 422) return { kind: 'permanent' };
    if (http !== undefined && http >= 400 && http < 500) return { kind: 'refused' };
  }
  return { kind: 'unknown' };
}
