import * as Sentry from '@sentry/react-native';
import { storeToken } from './auth';
import { commitIfCurrent, currentSessionGeneration } from './sessionGeneration';
import { classifyRefreshFailure } from './refreshVerdict';

/**
 * The one place the mobile app refreshes its access token.
 *
 * A factory rather than a module-level function so this file does not import
 * api.ts (which imports it): api.ts builds the one shared instance from its
 * own `refreshToken`, and the request core and aiChat's SSE stream both use
 * that instance, so there is exactly one in-flight refresh app-wide. Tests of
 * either caller can hand the factory a mocked `refresh` and still exercise
 * this logic for real.
 */
type RefreshFailure = { statusCode?: number; message?: string } | null | undefined;

/**
 * What one refresh attempt concluded (#13507). `no_verdict` (the refresh
 * answered 503 or 429, or nothing arrived) keeps the stored credentials: a
 * later attempt presents the same ones. Only `refused` ends the session.
 * `superseded`: the session changed meanwhile and this result belongs to no one.
 */
export type RefreshResult =
  | { kind: 'refreshed'; token: string }
  | { kind: 'no_verdict' }
  | { kind: 'refused' }
  | { kind: 'superseded' };

const refreshedListeners = new Set<() => void>();

/**
 * Be told whenever any refresh mints a token (#13507): the session is alive,
 * so a "reconnecting" banner can clear even when the refresh came from an
 * unrelated request. Returns the unsubscribe.
 */
export function subscribeRefreshed(listener: () => void): () => void {
  refreshedListeners.add(listener);
  return () => {
    refreshedListeners.delete(listener);
  };
}

function notifyRefreshed(): void {
  for (const listener of Array.from(refreshedListeners)) {
    try {
      listener();
    } catch (e) {
      Sentry.captureException(e, { tags: { area: 'token-refresh' }, extra: { stage: 'refreshed-listener' } });
    }
  }
}

export function createDetailedTokenRefresher(
  refresh: () => Promise<{ token: string }>
): () => Promise<RefreshResult> {
  // Single-flight guard so N concurrent 401s trigger one /auth/refresh, not N.
  // Cleared once the refresh settles; callers that grabbed the promise still
  // receive its result. /auth/refresh rotates the refresh cookie and replaying
  // a rotated token revokes the whole token family.
  let refreshInFlight: Promise<RefreshResult> | null = null;

  /**
   * Refresh the access token and persist it so every reader of the token key
   * picks it up. Never throws. Nothing here clears the stored credentials:
   * on any result but `refreshed` they are left exactly as they were.
   */
  return async function refreshAccessTokenDetailed(): Promise<RefreshResult> {
  if (!refreshInFlight) {
    refreshInFlight = (async (): Promise<RefreshResult> => {
      const generation = currentSessionGeneration();
      try {
        const { token } = await refresh();
        try {
          const committed = await commitIfCurrent(generation, async () => {
            await storeToken(token);
            return token;
          });
          if (committed === undefined) return { kind: 'superseded' };
        } catch (e) {
          // Persisting failed (locked keychain, etc.). The in-memory token is
          // still valid for the retry, so don't turn a usable refresh into a
          // hard failure, but make the cause observable: a phone that cannot
          // persist tokens refreshes on every request.
          Sentry.captureException(e, {
            tags: { area: 'token-refresh' },
            extra: { stage: 'persist' },
          });
          if (generation !== currentSessionGeneration()) return { kind: 'superseded' };
        }
        if (generation !== currentSessionGeneration()) return { kind: 'superseded' };
        notifyRefreshed();
        return { kind: 'refreshed', token };
      } catch (e) {
        const verdict = classifyRefreshFailure(e);
        Sentry.captureMessage('token refresh failed', {
          level: 'warning',
          tags: { area: 'token-refresh', verdict },
          extra: {
            statusCode: (e as RefreshFailure)?.statusCode,
            message: (e as RefreshFailure)?.message ?? String(e),
          },
        });
        return { kind: verdict };
      } finally {
        refreshInFlight = null;
      }
    })();
  }
  return refreshInFlight;
  };
}

/**
 * The token-or-null view of `createDetailedTokenRefresher`, for callers that
 * only need the new token. Returns null on every result but `refreshed`.
 */
export function createTokenRefresher(
  refresh: () => Promise<{ token: string }>
): () => Promise<string | null> {
  const detailed = createDetailedTokenRefresher(refresh);
  return async () => {
    const result = await detailed();
    return result.kind === 'refreshed' ? result.token : null;
  };
}
