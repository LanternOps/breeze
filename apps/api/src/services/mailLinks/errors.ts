/**
 * Errors of this feature never carry the original message, stack or cause: a
 * mail server quotes the recipient, and a failed query quotes its parameters.
 * What is thrown ends up in the queue's failed list, the log and Sentry.
 */
import { isStatementTimeoutError } from '../../db/requestStatementTimeout';

const SHORT_CODE = /^[A-Z0-9_]{1,32}$/;

/** The SQLSTATE, network code or mail server status, wherever the error keeps it. */
function codeOf(err: unknown, depth = 0): string | undefined {
  if (!err || typeof err !== 'object' || depth > 4) return undefined;
  const { code, smtpResponseCode, statusCode, cause } = err as Record<'code' | 'smtpResponseCode' | 'statusCode' | 'cause', unknown>;
  const own = [code, smtpResponseCode, statusCode].find((value) => value !== undefined && SHORT_CODE.test(String(value)));
  return own === undefined ? codeOf(cause, depth + 1) : String(own);
}

export function describeError(err: unknown): string {
  const name = err instanceof Error ? err.name : 'unknown';
  // Named, so that a request it ends is still answered as one (middleware/dbStatementTimeoutResponse.ts).
  const code = isStatementTimeoutError(err) ? `${codeOf(err)}, statement timeout` : codeOf(err);
  return code ? `${name} (${code})` : name;
}

export class MailLinkError extends Error {
  override readonly name = 'MailLinkError';
  constructor(message: string, readonly code?: string) {
    super(message);
  }
}

export function mailLinkError(what: string, err?: unknown): MailLinkError {
  return new MailLinkError(`[mail-links] ${what}${err === undefined ? '' : `: ${describeError(err)}`}`, codeOf(err));
}

/** The request was taken over, used or ended while this attempt prepared its mail: send nothing. */
export class MailTakenOverError extends Error {
  override readonly name = 'MailTakenOverError';
  constructor() {
    super('request taken over');
  }
}
