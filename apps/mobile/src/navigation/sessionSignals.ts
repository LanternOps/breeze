import type { SessionEndReason } from '../services/api';

/** A phone the server blocked. Being blocked and the reason are two things:
 *  the server often sends no reason. */
export interface DeviceBlock {
  reason: string | null;
}

export function blockedDeviceText(block: DeviceBlock): string {
  return block.reason?.trim()
    || 'An administrator or one of your other devices revoked access. Sign in again on a fresh install to re-pair.';
}

export interface SessionSignalDeps {
  subscribeEnded: (listener: (reason: SessionEndReason) => void) => () => void;
  subscribeBlocked: (listener: (reason: string | null) => void) => () => void;
  getSession: () => { token: string | null; user: { email: string } | null };
  /** Signs out at once. Never the deliberate kind: unsent work is kept. */
  signOut: (ended?: { notice: SessionEndReason; email: string | null }) => void;
  showBlocked: (block: DeviceBlock) => void;
}

/**
 * RootNavigator's answer to the two ways the server ends a session, free of
 * React Native so it can be tested. Returns the cleanup.
 *
 * Neither needs an "already handled" flag: signing out advances the session
 * generation, which silences every other answer of the same session.
 */
export function wireSessionSignals(deps: SessionSignalDeps): () => void {
  const offEnded = deps.subscribeEnded((reason) => {
    const { token, user } = deps.getSession();
    if (!token) return;
    deps.signOut({ notice: reason, email: user?.email ?? null });
  });
  const offBlocked = deps.subscribeBlocked((reason) => {
    deps.showBlocked({ reason });
    deps.signOut();
  });
  return () => {
    offEnded();
    offBlocked();
  };
}

/**
 * For the check at the start of the app. A refused address is no verdict on
 * the session, so the error loses its status: the check then stops quietly and
 * keeps the session, where a 401 or 403 would sign out.
 */
export function keepSessionOnRefusedAddress<T>(fetchUser: () => Promise<T>): () => Promise<T> {
  return async () => {
    try {
      return await fetchUser();
    } catch (error) {
      const e = error as { code?: unknown; message?: string } | null;
      if (e?.code !== 'ip_not_allowed') throw error;
      throw Object.assign(new Error(e.message), { name: 'ApiError', code: e.code });
    }
  };
}
