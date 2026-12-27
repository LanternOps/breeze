import { useCallback, useEffect, useRef, useState } from 'react';
import { useOnWindowReturn } from '../../hooks/useOnWindowReturn';
import { fetchWithAuth } from '../../stores/auth';
import { useOrgStore } from '../../stores/orgStore';

/** How often a visible tab asks. */
const POLL_MS = 60_000;
/** Opening a page or coming back to the tab asks again, but not more often than this. */
const MIN_GAP_MS = 10_000;

/** Absent: this user may not read it, or it is not known (see `failed`). */
export interface NavCounts {
  alerts?: number;
  tickets?: number;
}

const numberOrNothing = (value: unknown): number | undefined => (typeof value === 'number' ? value : undefined);

/**
 * What waits behind Alerts and Tickets, for the organization chosen at the top.
 * `failed` says that the last read failed and no earlier number is left to show.
 */
export function useNavCounts(enabled: boolean, currentPath: string): { counts: NavCounts; failed: boolean } {
  // Null until the choice is known: a number for everything must not flash first.
  const scope = useOrgStore((s) => s.currentOrgId ?? (s.allOrgs ? 'all' : null));
  const active = enabled && scope !== null;
  const [counts, setCounts] = useState<NavCounts | null>(null);
  const [failed, setFailed] = useState(false);
  const lastRead = useRef(0);
  // Only the newest request may answer: a slow one can be of another organization.
  const newest = useRef(0);

  const read = useCallback(async () => {
    const mine = (newest.current += 1);
    lastRead.current = Date.now();
    try {
      const response = await fetchWithAuth('/nav/counts');
      // 4xx: signed out, or a server without this endpoint. Nothing to say.
      if (!response.ok && response.status < 500) return;
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const body = await response.json() as Record<string, unknown>;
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
      setCounts(null); // a number of another organization must not stay
      setFailed(false);
    };
  }, [active, scope, read]);

  useEffect(() => { if (active) readIfOld(); }, [active, currentPath, readIfOld]);
  useOnWindowReturn(() => { if (active) readIfOld(); });

  return { counts: counts ?? {}, failed: failed && counts === null };
}
