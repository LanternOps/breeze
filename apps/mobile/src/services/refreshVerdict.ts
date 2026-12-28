/**
 * One classification of a `POST /auth/refresh` answer, shared by every mobile
 * path that refreshes the session: the request core, `fetchWithAuthRefresh`,
 * the AI chat client and cold-start revalidation (#13507).
 *
 *  - `refreshed`:  the server issued a new access token.
 *  - `refused`:    a definitive answer about the session (401, 403, 409, or
 *                  another client error). Only this ends the session. On this
 *                  endpoint a 409 means a sign-out won; the retryable race is
 *                  a 401 `refresh_raced`.
 *  - `no_verdict`: the server did not judge the session: no answer at all, a
 *                  timeout, a rate limit (429) or a server-side outage (5xx, including the 503 the API sends
 *                  while the store behind refresh is unavailable). The stored
 *                  credentials stay and a later attempt presents the same ones.
 *
 * Pure: no imports, so both the request core and its callers can use it.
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

/**
 * Classify what `refreshToken()` threw. An `ApiError` carries the HTTP status;
 * one without a status is either a superseded session (a sign-out happened
 * meanwhile) or a 200 that carried no token (a refusal). Anything else never
 * reached an HTTP answer: a network failure or a timeout.
 */
export function classifyRefreshFailure(error: unknown): Exclude<RefreshVerdict, 'refreshed'> | 'superseded' {
  const e = error as { name?: unknown; code?: unknown; statusCode?: unknown } | null;
  if (e && e.name === 'ApiError') {
    if (e.code === 'session_superseded') return 'superseded';
    if (typeof e.statusCode === 'number') {
      const verdict = classifyRefreshStatus(e.statusCode);
      // A 2xx cannot reach here as a failure; read it as a refusal.
      return verdict === 'refreshed' ? 'refused' : verdict;
    }
    return 'refused';
  }
  return 'no_verdict';
}

/** Error code a request carries when its session could not be renewed for now. */
export const REFRESH_UNAVAILABLE_CODE = 'session_refresh_unavailable';
export const REFRESH_UNAVAILABLE_MESSAGE =
  "Couldn't reach the server to renew your session. You're still signed in; try again in a moment.";

/**
 * For callers that hand back a `Response` instead of throwing: the temporary
 * failure as a 503 with the same code and message the request core throws.
 */
export function refreshUnavailableResponse(): Response {
  return new Response(JSON.stringify({ error: REFRESH_UNAVAILABLE_MESSAGE, code: REFRESH_UNAVAILABLE_CODE }), {
    status: 503,
    headers: { 'Content-Type': 'application/json' },
  });
}

const REVALIDATION_BASE_DELAY_MS = 1_000;
const REVALIDATION_MAX_DELAY_MS = 30_000;

/** Wait before retry `attempt` (0-based): doubling from one second, capped at thirty. */
export function revalidationDelayMs(attempt: number): number {
  return Math.min(REVALIDATION_MAX_DELAY_MS, REVALIDATION_BASE_DELAY_MS * 2 ** Math.max(0, attempt));
}
