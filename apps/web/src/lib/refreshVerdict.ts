/**
 * One classification of a `POST /auth/refresh` answer, shared by every path
 * that refreshes the web session: the heartbeat, foreground requests, and the
 * boot and reload guards (#13507). Keeping it in one pure function is what
 * stops those paths from drifting apart.
 *
 *  - `refreshed`:  the server issued a new access token.
 *  - `refused`:    a definitive answer about the session (401, 403, 409, or
 *                  another client error). Only this ends the session. On this
 *                  endpoint a 409 means a sign-out won; the retryable race is
 *                  a 401 `refresh_raced`. `refreshFetchOnce` still retries a
 *                  one-off 409 inside its ladder before taking it as final.
 *  - `no_verdict`: the server did not judge the session: a network failure, a
 *                  timeout, a rate limit (429) or a server-side outage (5xx, including the 503 the API sends
 *                  while the store behind refresh is unavailable). The session
 *                  and its cookie stay; a later attempt presents the same
 *                  cookie.
 */
export type RefreshVerdict = 'refreshed' | 'no_verdict' | 'refused';

/** `status` is the HTTP status, or `null` when no HTTP answer arrived. */
export function classifyRefreshStatus(status: number | null): RefreshVerdict {
  if (status === null) return 'no_verdict';
  if (status >= 200 && status < 300) return 'refreshed';
  if (status === 408 || status === 425 || status === 429) return 'no_verdict';
  if (status >= 500) return 'no_verdict';
  return 'refused';
}

/** The detailed outcome `restoreAccessTokenFromCookieDetailed` reports. */
export type RefreshOutcomeKind = 'restored' | 'auth-failed' | 'origin-rejected' | 'transient' | 'throttled';

export function verdictOfRefreshOutcome(outcome: RefreshOutcomeKind): RefreshVerdict {
  switch (outcome) {
    case 'restored':
      return 'refreshed';
    case 'auth-failed':
    case 'origin-rejected':
      return 'refused';
    case 'transient':
    case 'throttled':
      return 'no_verdict';
  }
}

// Every client throttled or cut off in the same server window would otherwise
// wake at the exact same instant, so its recovery becomes a second
// synchronized burst (#3984). Jitter only ever ADDS time (never subtracts):
// the floor stays the raw wait and only the ceiling spreads out.
export const RETRY_JITTER_FACTOR = 0.25;

export function withRetryJitter(waitMs: number, random: () => number = Math.random): number {
  return waitMs + Math.floor(random() * waitMs * RETRY_JITTER_FACTOR);
}

const RECONNECT_BASE_DELAY_MS = 1_000;
export const RECONNECT_MAX_DELAY_MS = 30_000;
// Capped before jitter so base + up-to-25% never exceeds RECONNECT_MAX_DELAY_MS.
const RECONNECT_MAX_BASE_DELAY_MS = Math.floor(RECONNECT_MAX_DELAY_MS / (1 + RETRY_JITTER_FACTOR));

/**
 * Wait before reconnect attempt `attempt` (0-based): doubling from one second,
 * base capped at 24s, plus up to 25% jitter (at most 30s in all).
 */
export function reconnectDelayMs(attempt: number, random: () => number = Math.random): number {
  const base = Math.min(RECONNECT_MAX_BASE_DELAY_MS, RECONNECT_BASE_DELAY_MS * 2 ** Math.max(0, attempt));
  return withRetryJitter(base, random);
}
