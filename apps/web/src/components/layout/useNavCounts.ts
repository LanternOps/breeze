import { useCallback, useEffect, useRef, useState } from 'react';
import { useOnWindowReturn } from '../../hooks/useOnWindowReturn';
import { fetchWithAuth } from '../../stores/auth';
import { useOrgStore } from '../../stores/orgStore';

/** How often a visible tab asks. */
const POLL_MS = 60_000;
/** Opening a page or coming back to the tab asks again, but not more often than this. */
const MIN_GAP_MS = 10_000;

/** Absent: this user may not read it, or it is not known. */
export interface NavCounts {
  alerts?: number;
  tickets?: number;
}

const numberOrNothing = (value: unknown): number | undefined => (typeof value === 'number' ? value : undefined);

/**
 * What waits behind Alerts and Tickets, for the organization chosen at the top.
 * `failed`: the last read did not work, so a number may be old and a missing one
 * does not mean that nothing waits.
 */
export function useNavCounts(enabled: boolean, currentPath: string): { counts: NavCounts; failed: boolean } {
  // Null until the choice is known: a number for everything must not flash first.
  const scope = useOrgStore((s) => s.currentOrgId ?? (s.allOrgs ? 'all' : null));
  const active = enabled && scope !== null;
  const [counts, setCounts] = useState<NavCounts>({});
  const [failed, setFailed] = useState(false);
  const lastRead = useRef(0);
  // Only the newest request may answer: a slow one can be of another organization.
  const newest = useRef(0);

  const read = useCallback(async () => {
    const mine = (newest.current += 1);
    lastRead.current = Date.now();
    try {
      // Named here: on Scripts and other pages for all organizations a request
      // carries none by itself, and the menu would show the sum of all of them.
      const response = await fetchWithAuth('/nav/counts', { orgIdOverride: useOrgStore.getState().currentOrgId });
      // Signed out, not allowed, or a server without this endpoint: no number.
      const refused = [401, 403, 404].includes(response.status);
      if (!response.ok && !refused) throw new Error(`HTTP ${response.status}`);
      const body = refused ? {} : await response.json() as Record<string, unknown>;
      if (newest.current !== mine) return;
      setCounts({ alerts: numberOrNothing(body.alerts), tickets: numberOrNothing(body.tickets) });
      setFailed(false);
    } catch (err) {
      if (newest.current !== mine) return;
      console.warn('[Sidebar] Failed to read the menu counts:', err);
      setFailed(true);
    }
  }, []);
  const readIfOld = useCallback(() => {
    if (Date.now() - lastRead.current >= MIN_GAP_MS) void read();
  }, [read]);

  useEffect(() => {
    if (!active) return;
    void read();
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') void read();
    }, POLL_MS);
    return () => {
      window.clearInterval(timer);
      newest.current += 1;
      setCounts({}); // a number of another organization must not stay
      setFailed(false);
    };
  }, [active, scope, read]);

  useEffect(() => { if (active) readIfOld(); }, [active, currentPath, readIfOld]);
  useOnWindowReturn(() => { if (active) readIfOld(); });

  return { counts, failed };
}
