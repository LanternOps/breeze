import { isEmailSendHeldError } from './emailDomains/heldSend';

/**
 * Did a failed send certainly NOT go out?
 *
 * `true`: the transport refused the message, or never got as far as handing it
 * over. Sending it again cannot give the recipient a second copy.
 * `false`: nobody knows. A timeout, a lost connection or a server error can come
 * after the provider took the message. Anything not recognized is `false`.
 *
 * For a sender that repeats a message, on the same lane. Whether another lane
 * may take it over is a different question (emailDomains/partnerLaneSend.ts).
 */
export function emailWasRefused(err: unknown): boolean {
  if (isEmailSendHeldError(err)) return true;
  const e = err as {
    name?: unknown; error?: { kind?: unknown }; statusCode?: unknown; smtpResponseCode?: unknown;
  } | null | undefined;
  if (e?.name === 'PartnerLaneSendFailure') return typeof e.error?.kind === 'string' && e.error.kind !== 'ambiguous';
  // An HTTP 4xx answers this request; 408 says the server stopped waiting for it.
  if (typeof e?.statusCode === 'number') return e.statusCode >= 400 && e.statusCode < 500 && e.statusCode !== 408;
  // An SMTP 4xx or 5xx reply: the server did not take responsibility for the message.
  if (typeof e?.smtpResponseCode === 'number') return e.smtpResponseCode >= 400;
  return stoppedBeforeTheMessage(err);
}

/**
 * The email itself failed, as opposed to anything before it. A transport can throw
 * any error (a plain one for a Mailgun timeout), so whoever calls it says so, and
 * nobody has to guess from the error afterwards. A held send keeps its own error.
 */
export class EmailNotDeliveredError extends Error {
  /** True: nothing can have arrived. False: nobody knows. */
  readonly refused: boolean;
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
    this.name = 'EmailNotDeliveredError';
    this.refused = emailWasRefused(cause);
  }
}

/** The email went out, and something that Breeze does after it failed. It must not be sent again because of that. */
export class EmailSentNotRecordedError extends Error {
  constructor(cause: unknown) {
    super(`The email was sent, but not recorded: ${cause instanceof Error ? cause.message : String(cause)}`, { cause });
    this.name = 'EmailSentNotRecordedError';
  }
}

/** nodemailer: which wait ran out. SOCKET_TIMEOUT is not here, because it can come after the message. */
const SETUP_TIMEOUTS = new Set(['CONNECT_TIMEOUT', 'GREETING_TIMEOUT', 'UPGRADE_TIMEOUT']);
/** nodemailer: name lookup, TLS setup, sign-in, and an address it refuses to use. */
const SETUP_CODES = new Set(['EDNS', 'ETLS', 'EAUTH', 'EENVELOPE', 'ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'UND_ERR_CONNECT_TIMEOUT']);

/** The error, or what caused it, comes from setting up the connection. */
function stoppedBeforeTheMessage(err: unknown): boolean {
  let e = err as { timeoutType?: unknown; code?: unknown; syscall?: unknown; cause?: unknown } | null | undefined;
  for (let depth = 0; e && typeof e === 'object' && depth < 5; depth++) {
    if (SETUP_TIMEOUTS.has(e.timeoutType as string) || SETUP_CODES.has(e.code as string)
      || e.syscall === 'connect' || e.syscall === 'getaddrinfo') return true;
    e = e.cause as typeof e;
  }
  return false;
}
