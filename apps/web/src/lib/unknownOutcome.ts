/** Statuses a gateway in front of the API answers with (and 0: the connection was lost). */
const GATEWAY_STATUSES = new Set([0, 502, 503, 504, 520, 521, 522, 523, 524, 525, 526, 527]);

/** True for a status that came from a gateway in place of the API, whatever the body. */
export const isGatewayStatus = (status: number): boolean => GATEWAY_STATUSES.has(status);

/** Codes of the API for "the device may have done it": no answer in time, or an answer that was not saved. */
const UNKNOWN_OUTCOME_CODES = new Set(['command_timeout', 'result_not_saved']);

/**
 * True when the answer does not say whether the action ran: the host stayed
 * silent, what came back is not from the API, or the API itself broke off (a
 * 5xx without a code, which can come after the change was made). "It failed, try
 * again" would then make the user run it twice. A route that knows nothing
 * happened names that with a code. For actions that change something (POST, PUT,
 * PATCH, DELETE): a failed read can always be repeated. Fits runAction's
 * `suppressErrorToast`.
 */
export function isUnknownOutcome(status: number, code: string | undefined, body: unknown): boolean {
  if (code) return UNKNOWN_OUTCOME_CODES.has(code);
  if (status >= 500 || GATEWAY_STATUSES.has(status)) return true;
  const isOurs = typeof body === 'object' && body !== null;
  return !isOurs && status >= 200 && status < 300;
}

/** For runAction's `parseSuccess`: a page of some gateway with status 200 is no answer from the API. */
export function requireApiAnswer(data: unknown): object {
  if (typeof data !== 'object' || data === null) throw new Error('not an API answer');
  return data;
}

/** Thrown for an action whose answer does not say whether it ran; `message` says so to the user. */
export class UnknownOutcomeError extends Error {
  override name = 'UnknownOutcomeError';
}
