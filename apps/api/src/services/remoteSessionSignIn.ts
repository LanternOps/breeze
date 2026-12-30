/**
 * The sign-in a remote session was opened from.
 *
 * Every access token carries the two counters `aep` and `mep`
 * (users.auth_epoch, users.mfa_epoch), and each request compares them with the
 * live user row. A remote session outlives the token that opened it, so its row
 * keeps the same two counters and its live checks make the same comparison.
 * Postgres alone decides: a sign-out, password change or factor change advances
 * a counter, whatever happens to Redis.
 *
 * No I/O here: callers read the rows.
 */
export interface SessionSignInSnapshot {
  authEpochSnapshot: number | null;
  mfaEpochSnapshot: number | null;
}

export type SessionSignInState =
  | 'current'
  | 'ended'
  /** The row predates the columns, or the previous release wrote it during an update. */
  | 'not_recorded';

/**
 * The snapshot for a session opened with this access token. The token's own
 * counters, not the live ones: a sign-out that commits while the session is
 * being created must end it, and a fresh read would adopt the new counter.
 *
 * Empty for a caller without a session token (API key, OAuth grant, agent run);
 * createRemoteSession then records the user's counters as they stand.
 */
export function signInSnapshotOfToken(
  token: { aep?: number; mep?: number } | null | undefined,
): Partial<SessionSignInSnapshot> {
  if (typeof token?.aep !== 'number' || typeof token.mep !== 'number') return {};
  return { authEpochSnapshot: token.aep, mfaEpochSnapshot: token.mep };
}

/**
 * The snapshot a session hands on to the one that replaces it (VNC <-> WebRTC).
 * A source without a record hands on exactly that: recording the live counters
 * instead would vouch for a sign-in that may have ended before the switch.
 */
export function inheritedSignInSnapshot(source: SessionSignInSnapshot): SessionSignInSnapshot {
  if (source.authEpochSnapshot == null || source.mfaEpochSnapshot == null) {
    return { authEpochSnapshot: null, mfaEpochSnapshot: null };
  }
  return { authEpochSnapshot: source.authEpochSnapshot, mfaEpochSnapshot: source.mfaEpochSnapshot };
}

export function sessionSignInState(
  session: SessionSignInSnapshot,
  user: { authEpoch: number; mfaEpoch: number },
): SessionSignInState {
  if (session.authEpochSnapshot == null || session.mfaEpochSnapshot == null) return 'not_recorded';
  return session.authEpochSnapshot === user.authEpoch && session.mfaEpochSnapshot === user.mfaEpoch
    ? 'current'
    : 'ended';
}

/**
 * What the row of a desktop says that ended because the person signed out. The
 * viewer reads it back and shows the reason (`revoked:<reason>`, as the lease
 * recheck writes it).
 */
export const SIGNED_OUT_ERROR_MESSAGE = 'revoked:signed_out';
