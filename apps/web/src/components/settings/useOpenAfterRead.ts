import { useCallback, useRef } from 'react';
import { i18n } from '@/lib/i18n';
import { showToast } from '../shared/Toast';

/**
 * A window closes before the list behind it was read again. Opened on the same
 * row in that moment, it would show the old values, and saving them would undo
 * the change. So that row opens when the read is done; every other row, and the
 * window for a new one (`null`), opens at once. The last click counts, and a
 * click that waited for a read that failed (`false`, or an error) is dropped:
 * the page says that it failed, and its list still has the old values. Until a
 * read has worked, a click on that row opens nothing and says why. So every read
 * that can bring the list up to date has to be told to `savedThenRead`.
 */
export function useOpenAfterRead() {
  const saved = useRef(new Set<string>());
  const reading = useRef<Promise<boolean> | null>(null);
  const clicks = useRef(0);

  /** `id` was saved and `read` brings the list up to date. An earlier read no longer counts: it may be the older answer. */
  const savedThenRead = useCallback((id: string | null, read: void | Promise<void | boolean>): Promise<void> => {
    if (id !== null) saved.current.add(id);
    const done: Promise<boolean> = Promise.resolve(read)
      .then((answer) => answer !== false, (err: unknown) => {
        console.error('[useOpenAfterRead] read after a save failed', err);
        return false;
      })
      .then((ok) => {
        if (reading.current === done) {
          reading.current = null;
          if (ok) saved.current.clear();
        }
        return ok;
      });
    reading.current = done;
    return done.then(() => {});
  }, []);

  const openAfterRead = useCallback((id: string | null, open: () => void): void => {
    const click = ++clicks.current;
    const attempt = () => {
      if (click !== clicks.current) return;
      const read = reading.current;
      if (id === null || !saved.current.has(id)) { open(); return; }
      if (!read) {
        showToast({ type: 'warning', message: i18n.t('common:openAfterRead.readFirst') });
        return;
      }
      // A newer read that started meanwhile is waited for as well, also when this one failed.
      void read.then((ok) => { if (ok || reading.current) attempt(); });
    };
    attempt();
  }, []);

  return { savedThenRead, openAfterRead };
}
