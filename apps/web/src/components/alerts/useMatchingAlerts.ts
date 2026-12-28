import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import type { Alert } from './AlertList';

/**
 * "Select all matching" of /alerts: the alerts of the filter that the page does
 * not show, read once, up to what one bulk action takes. The set belongs to the
 * rows it was read beside: when those are read again or change, it is dropped,
 * and so is an answer that is still on its way.
 */
export function useMatchingAlerts(rows: readonly Alert[], read: () => Promise<Alert[] | null>, onFailed: () => void) {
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
  useLayoutEffect(() => drop, [rows, drop]);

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

  return { matching, reading, select, drop };
}
