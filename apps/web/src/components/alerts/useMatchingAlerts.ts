import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import type { Alert } from './AlertList';

/** The rows of the page, then the chosen alerts of other pages. The page has the newer copy of an alert. */
export function withOtherPages(rows: readonly Alert[], others: readonly Alert[] | null): Alert[] {
  if (!others) return [...rows];
  const onPage = new Set(rows.map((row) => row.id));
  return [...rows, ...others.filter((alert) => !onPage.has(alert.id))];
}

/**
 * The chosen alerts of /alerts that the page does not show: those that "Select
 * all matching" read, up to what one bulk action takes, or those that a bulk
 * action failed on (`keep`). They belong to the `view` (page, filter and
 * scope): in another one they are dropped, and so is an answer that is still
 * on its way. They stay when the rows are read again; whether they changed is
 * read just before an action is sent (`readUnchangedAlerts`).
 */
export function useMatchingAlerts(view: string | null, read: () => Promise<Alert[] | null>, onFailed: () => void) {
  const [matching, setMatching] = useState<Alert[] | null>(null);
  const [reading, setReading] = useState(false);
  const newest = useRef(0);
  // Nothing is selected or read most of the time: then dropping it renders nothing.
  const inUse = useRef(false);

  const drop = useCallback(() => {
    if (!inUse.current) return;
    inUse.current = false;
    newest.current += 1;
    setMatching(null);
    setReading(false);
  }, []);
  useLayoutEffect(() => drop, [view, drop]);

  const keep = useCallback((alerts: Alert[]) => {
    newest.current += 1;
    inUse.current = true;
    setReading(false);
    setMatching(alerts);
  }, []);

  const select = async () => {
    const request = ++newest.current;
    inUse.current = true;
    setReading(true);
    try {
      const answer = await read();
      if (request === newest.current && answer) setMatching(answer);
    } catch (err) {
      console.error('Failed to read the matching alerts:', err);
      if (request === newest.current) onFailed();
    } finally {
      if (request === newest.current) setReading(false);
    }
  };

  return { matching, reading, select, keep, drop };
}
