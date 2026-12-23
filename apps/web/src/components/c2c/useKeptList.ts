import { useCallback, useEffect, useRef, useState } from 'react';
import { loadErrorFromThrown, readBody, type LoadError } from '../shared/states';

export interface KeptList<T> {
  /** The rows of the last good answer; null before the first one, and after a refusal. */
  rows: T[] | null;
  /** How many the server counted for that answer; null when it did not count. */
  total: number | null;
  /** Why the latest read failed. It stays until the next good answer. */
  error: LoadError | null;
  loading: boolean;
  reload(): void;
}

interface Settled<T> {
  rows: T[] | null;
  total: number | null;
  error: LoadError | null;
}

/**
 * One list that stays on screen while it is read again. Unlike `useRead`, rows
 * outlive a new key (other filters, another page) and a failed read. A new key
 * or a reload ends the read before it, so an older answer never lands last.
 */
export function useKeptList<T>(key: string, load: (signal: AbortSignal) => Promise<Response>): KeptList<T> {
  const [settled, setSettled] = useState<Settled<T>>({ rows: null, total: null, error: null });
  const [loading, setLoading] = useState(true);
  const [attempt, setAttempt] = useState(0);
  const loadRef = useRef(load);
  loadRef.current = load;

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    setLoading(true);
    void (async () => {
      const body = await readBody<{ data?: unknown; total?: unknown } | null>(await loadRef.current(signal));
      if (!Array.isArray(body?.data)) throw new Error('the answer has no list');
      return { rows: body.data as T[], total: typeof body.total === 'number' ? body.total : null };
    })().then(
      (answer) => {
        if (signal.aborted) return;
        setSettled({ ...answer, error: null });
        setLoading(false);
      },
      (err: unknown) => {
        if (signal.aborted) return;
        // Null: the session ended and the auth redirect takes over, so nothing is drawn.
        const error = loadErrorFromThrown(err);
        if (error === null) return;
        setSettled((prev) => (error.kind === 'forbidden' ? { rows: null, total: null, error } : { ...prev, error }));
        setLoading(false);
      },
    );
    return () => controller.abort();
  }, [key, attempt]);

  const reload = useCallback(() => setAttempt((n) => n + 1), []);
  return { ...settled, loading, reload };
}
