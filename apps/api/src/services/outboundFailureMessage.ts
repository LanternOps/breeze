/**
 * Caller-safe text for a failed outbound request (`safeFetch` and the helpers
 * built on it).
 *
 * Text a tenant sees, in an HTTP response or a stored status field, never
 * carries an address, a port, local socket detail or library internals,
 * whatever the transport put in the error's message:
 *
 * - `safeFetch`'s own bound and size errors already have fixed text ("request
 *   did not complete within 30000ms", "response body exceeded maxBytes (N)"),
 *   and keep it;
 * - every other failure (a socket, DNS or TLS error, or anything unexpected)
 *   is named by its kind only ("the connection was refused").
 *
 * Log the error itself server-side: the log keeps the detail.
 *
 * Errors are identified by `name` and `code` rather than by class, so this
 * module has no imports and callers that stay free of `urlSafety` can use it.
 * A policy refusal (`SsrfBlockedError`) is not a transport failure; callers
 * that show its reason keep doing so on their own.
 */

/** `safeFetch` errors whose message is fixed text (see `urlSafety.ts`). */
const FIXED_TEXT_NAMES = new Set([
  'ResponseTooLargeError',
  'ResponseDeadlineError',
  'ResponseHeadersTimeoutError',
]);
/**
 * `safeFetch`'s own plain-Error texts (no errno code): its inactivity, connect
 * and default overall bounds, a request ended by the caller's own abort
 * signal, and the ways a peer can end an exchange without an HTTP response it
 * can return. None carries an address.
 */
const SAFE_FETCH_FIXED_TEXT_RE = new RegExp(
  '^(?:request timed out after \\d+ms'
    + '|aborted'
    + '|connection closed before a response was received'
    + '|response closed before the body was complete'
    + '|upstream answered with an invalid HTTP status \\(-?\\d+\\)'
    + '|upstream attempted a (?:protocol upgrade|CONNECT tunnel \\(protocol upgrade\\)), which is not supported'
    + ')$'
);

const TIMEOUT_NAMES = new Set(['AbortError', 'TimeoutError']);
const TIMEOUT_CODES = new Set(['ETIMEDOUT', 'ESOCKETTIMEDOUT']);
const UNREACHABLE_CODES = new Set([
  'ENETUNREACH',
  'EHOSTUNREACH',
  'ENETDOWN',
  'EHOSTDOWN',
  'EADDRNOTAVAIL',
  'EAFNOSUPPORT',
]);
const CLOSED_CODES = new Set(['ECONNRESET', 'EPIPE', 'ECONNABORTED']);
const NAME_RESOLUTION_CODES = new Set(['ENOTFOUND', 'EAI_AGAIN', 'EAI_NODATA', 'EAI_NONAME', 'EAI_FAIL']);
/** OpenSSL verification codes and Node's TLS error codes. */
const TLS_CODE_RE = /^(ERR_TLS_|ERR_SSL_|CERT_|UNABLE_TO_|DEPTH_ZERO_|SELF_SIGNED_|HOSTNAME_MISMATCH|EPROTO$)/;
const TLS_EXPIRED_CODES = new Set(['CERT_HAS_EXPIRED']);
const TLS_NAME_MISMATCH_CODES = new Set(['ERR_TLS_CERT_ALTNAME_INVALID', 'HOSTNAME_MISMATCH']);
const TLS_UNTRUSTED_RE = /^(DEPTH_ZERO_SELF_SIGNED_CERT|SELF_SIGNED_CERT_IN_CHAIN|UNABLE_TO_GET_ISSUER_CERT(_LOCALLY)?|UNABLE_TO_VERIFY_LEAF_SIGNATURE|CERT_UNTRUSTED)$/;

export const OUTBOUND_FAILURE_REASONS = {
  timedOut: 'the request timed out',
  refused: 'the connection was refused',
  unreachable: 'the server could not be reached',
  closed: 'the connection was closed before the request completed',
  nameResolution: 'the host name could not be resolved',
  tlsExpired: "the server's TLS certificate has expired",
  tlsNameMismatch: "the server's TLS certificate does not match its host name",
  tlsUntrusted: "the server's TLS certificate is not issued by a trusted authority",
  tls: 'a secure (TLS) connection could not be established',
  other: 'the request could not be completed',
} as const;

function fields(err: unknown): { name: string; code: string; message: string } {
  const e = (typeof err === 'object' && err !== null ? err : {}) as {
    name?: unknown;
    code?: unknown;
    message?: unknown;
  };
  return {
    name: typeof e.name === 'string' ? e.name : '',
    code: typeof e.code === 'string' ? e.code : '',
    message: typeof e.message === 'string' ? e.message : '',
  };
}

/** The text a tenant may see for this outbound failure. */
export function outboundFailureMessage(err: unknown): string {
  const { name, code, message } = fields(err);
  if (FIXED_TEXT_NAMES.has(name) || (!code && SAFE_FETCH_FIXED_TEXT_RE.test(message))) return message;
  if (TIMEOUT_NAMES.has(name) || TIMEOUT_CODES.has(code)) return OUTBOUND_FAILURE_REASONS.timedOut;
  if (code === 'ECONNREFUSED') return OUTBOUND_FAILURE_REASONS.refused;
  if (UNREACHABLE_CODES.has(code)) return OUTBOUND_FAILURE_REASONS.unreachable;
  if (CLOSED_CODES.has(code)) return OUTBOUND_FAILURE_REASONS.closed;
  if (NAME_RESOLUTION_CODES.has(code)) return OUTBOUND_FAILURE_REASONS.nameResolution;
  if (TLS_EXPIRED_CODES.has(code)) return OUTBOUND_FAILURE_REASONS.tlsExpired;
  if (TLS_NAME_MISMATCH_CODES.has(code)) return OUTBOUND_FAILURE_REASONS.tlsNameMismatch;
  if (TLS_UNTRUSTED_RE.test(code)) return OUTBOUND_FAILURE_REASONS.tlsUntrusted;
  if (TLS_CODE_RE.test(code)) return OUTBOUND_FAILURE_REASONS.tls;
  return OUTBOUND_FAILURE_REASONS.other;
}

/**
 * Node's system-error text: `<syscall> <CODE>`, then for a socket the
 * destination (`203.0.113.9:443`) and sometimes the local socket
 * (`- Local (10.0.0.5:0)`). E.g. "connect ECONNREFUSED 203.0.113.9:443",
 * "getaddrinfo ENOTFOUND host", "read ECONNRESET".
 */
const SYSTEM_ERROR_TEXT_RE = /^[a-zA-Z]+ (E[A-Z0-9_]{2,})(?: |$)/;

/**
 * Text read back from a stored failure record (for example
 * `webhook_deliveries.error_message`), with legacy socket detail removed.
 *
 * Records written since #12851 already hold caller-safe text and pass through
 * unchanged. Older records can hold the raw system-error message, which names
 * the destination address, its port and the local socket; text in that shape
 * (`<syscall> <ECODE> …`) is reduced to the kind its errno code names, the
 * same text `outboundFailureMessage` gives. Anything else (an HTTP status
 * summary, a policy refusal, fixed text, other legacy wording such as a TLS
 * altname mismatch) is returned as it is: this is not a general scrubber.
 */
export function storedOutboundFailureText(text: string | null): string | null {
  if (text === null) return null;
  const match = SYSTEM_ERROR_TEXT_RE.exec(text);
  return match ? outboundFailureMessage({ code: match[1] }) : text;
}

/**
 * For an error thrown by `safeFetch`: `err` itself when its message is already
 * caller-safe, otherwise an `Error` carrying the caller-safe text with `err` as
 * its `cause` (logging the result still prints the original detail).
 *
 * A plain `Error` with no errno code is raised by this codebase's own checks
 * inside `safeFetch` (the held-transaction tripwire, for one), so its text is
 * ours and it is returned as it is. Socket, DNS and TLS failures carry a code,
 * and library-internal failures are `TypeError`s; both are wrapped.
 */
export function callerSafeOutboundError(err: unknown): Error {
  const message = outboundFailureMessage(err);
  if (err instanceof Error && err.message === message) return err;
  if (err instanceof Error && Object.getPrototypeOf(err) === Error.prototype && !fields(err).code) return err;
  return new Error(message, { cause: err });
}
