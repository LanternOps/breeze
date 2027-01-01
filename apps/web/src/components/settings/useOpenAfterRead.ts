import { useCallback, useRef } from 'react';

/**
 * A window closes before the list behind it was read again. Opened on the same
 * row in that moment, it would show the old values, and saving them would undo
 * the change. So that row opens when the read is done; every other row, and the
 * window for a new one (`null`), opens at once. The last click counts.
 */
export function useOpenAfterRead() {
  const saved = useRef(new Set<string>());
  const reading = useRef<Promise<void> | null>(null);
  const clicks = useRef(0);

  /** `id` was saved and `read` brings the list up to date. An earlier read no longer counts: it may be the older answer. */
  const savedThenRead = useCallback((id: string | null, read: void | Promise<void>): Promise<void> => {
    if (id !== null) saved.current.add(id);
    const done: Promise<void> = Promise.resolve(read)
      // Whoever reads says on the page that it failed.
      .catch((err: unknown) => { console.error('[useOpenAfterRead] read after a save failed', err); })
      .then(() => {
        if (reading.current !== done) return;
        reading.current = null;
        saved.current.clear();
      });
    reading.current = done;
    return done;
  }, []);

  const openAfterRead = useCallback((id: string | null, open: () => void): void => {
    const click = ++clicks.current;
    const attempt = () => {
      if (click !== clicks.current) return;
      if (id !== null && reading.current && saved.current.has(id)) void reading.current.then(attempt);
      else open();
    };
    attempt();
  }, []);

  return { savedThenRead, openAfterRead };
}
