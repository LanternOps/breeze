/** Statuses a gateway in front of the API answers with (and 0: the connection was lost). */
const GATEWAY_STATUSES = new Set([0, 502, 503, 504, 520, 521, 522, 523, 524, 525, 526, 527]);

/** True for a status that came from a gateway in place of the API, whatever the body. */
export const isGatewayStatus = (status: number): boolean => GATEWAY_STATUSES.has(status);

/**
 * True when the answer does not say whether the action ran: the host stayed
 * silent, or what came back is not from the API. "It failed, try again" would
 * then make the user run it twice. Fits runAction's `suppressErrorToast`.
 */
export function isUnknownOutcome(status: number, code: string | undefined, body: unknown): boolean {
  if (code) return code === 'command_timeout';
  if (GATEWAY_STATUSES.has(status)) return true;
  const isOurs = typeof body === 'object' && body !== null;
  return !isOurs && (status >= 500 || (status >= 200 && status < 300));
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
