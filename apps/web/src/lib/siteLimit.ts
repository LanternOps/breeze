import { useCallback, useEffect, useRef, useSyncExternalStore } from 'react';
import { fetchWithAuth, useAuthStore } from '../stores/auth';
import { registerLogoutHook } from '../stores/logoutHooks';
import { useJwtClaims } from './authScope';

/**
 * Whether the signed-in person is limited to some sites of their organization.
 * `unknown` (not read yet, or not readable) hides and locks nothing: the page
 * works as for everybody and the server decides.
 */
export type SiteLimit = 'unknown' | 'none' | 'limited';

interface Read {
  /** The person, organization and sign-in it is about: an answer never serves another one. */
  who: string;
  limit: SiteLimit;
  failed: boolean;
}

let read: Read | null = null;
const listeners = new Set<() => void>();
const notify = () => { for (const listener of [...listeners]) listener(); };

async function ask(about: Read): Promise<void> {
  try {
    const response = await fetchWithAuth('/users/me');
    const body = response.ok ? await response.json() as { siteRestricted?: unknown } | null : null;
    if (typeof body?.siteRestricted === 'boolean') about.limit = body.siteRestricted ? 'limited' : 'none';
    else about.failed = true;
  } catch {
    about.failed = true;
  }
  if (read === about) notify();
}

/** One read for everybody on the page; a failed one is repeated only by the first component of the next page. */
function readOnce(who: string, firstOfPage: boolean): void {
  if (read?.who === who && !(read.failed && firstOfPage)) return;
  read = { who, limit: 'unknown', failed: false };
  void ask(read);
}

// The same person can sign in again with another limit.
registerLogoutHook(() => {
  read = null;
  notify();
});

/**
 * The one way to ask for the limit. All components share one read for the life
 * of the session. Only a session of an organization can have the limit, so for
 * the others nothing is asked.
 */
export function useSiteLimit(): SiteLimit {
  const auth = useJwtClaims();
  const userId = useAuthStore((state) => state.user?.id ?? null);
  // The same person can sign in again without a sign-out, and can have another limit then.
  const signIn = useAuthStore((state) => state.sessionGeneration);
  const scope = auth.status === 'resolved' ? auth.claims.scope : null;
  const who = auth.status === 'resolved' && scope === 'organization' ? `${userId}:${auth.claims.orgId}:${signIn}` : null;

  const subscribe = useCallback((listener: () => void) => {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  }, []);
  const known = useSyncExternalStore(
    subscribe,
    () => (who !== null && read?.who === who ? read.limit : 'unknown'),
    () => 'unknown' as const,
  );
  useEffect(() => {
    // This component has subscribed already, so 1 means that no other one is on the page.
    if (who !== null) readOnce(who, listeners.size === 1);
  }, [who]);

  return scope === 'partner' || scope === 'system' ? 'none' : known;
}

/**
 * Closes a form or question whose request the server refuses for the limit, also
 * when the limit became known after it was opened. `close` forgets what it was
 * opened for, what was typed and a question about that, so that nothing opens
 * again by itself and nothing closed stays in the way.
 */
export function useCloseWhenSiteLimited(siteLimited: boolean, open: boolean, close: () => void): void {
  const latest = useRef(close);
  latest.current = close;
  useEffect(() => {
    if (siteLimited && open) latest.current();
  }, [siteLimited, open]);
}
