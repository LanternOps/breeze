/**
 * Errors of `fetchWithAuth` (`stores/auth`) that say that the session could not
 * be renewed: the server did nothing with the request.
 */
const NEVER_SENT: readonly string[] = ['AuthSessionExpiredError', 'AuthThrottledError', 'AuthRefreshUnavailableError'];

export const wasNeverSent = (err: unknown): boolean => err instanceof Error && NEVER_SENT.includes(err.name);

/** Of these, the ones where the session still stands and only could not be renewed at that moment. */
export const sessionMayReturn = (err: unknown): boolean => wasNeverSent(err) && (err as Error).name !== 'AuthSessionExpiredError';
