import { useCallback, useEffect, useState } from 'react';
import { loadErrorFromThrown, type LoadError } from '../shared/states/loadError';

export type ListLoadResult<T> = { data: T[]; truncated: boolean };
export type ListLoad<T> = ListLoadResult<T> & {
  status: 'loading' | 'error' | 'success';
  /** Why the read failed, so that a refusal is told from a fault. */
  error: LoadError | null;
  reload: () => void;
};

/**
 * Reads a whole list and keeps its state, so that a failed or incomplete read
 * can be said where the list is used. Rows of an earlier read stay while a
 * reload runs and when it fails. `load` must be stable.
 */
export function useListLoad<T extends { id: string }>(
  load: () => Promise<ListLoadResult<T>>,
  enabled = true,
): ListLoad<T> {
  const [attempt, setAttempt] = useState(0);
  const [state, setState] = useState<ListLoadResult<T> & Pick<ListLoad<T>, 'status' | 'error'>>(
    { status: 'loading', error: null, data: [], truncated: false },
  );
  const reload = useCallback(() => setAttempt((value) => value + 1), []);

  useEffect(() => {
    if (!enabled) return;
    let active = true;
    setState((prev) => ({ ...prev, status: 'loading', error: null }));
    load()
      .then(({ data, truncated }) => {
        if (!active) return;
        // A row that moved between pages during the walk arrives twice.
        const unique = [...new Map(data.map((row) => [row.id, row])).values()];
        setState({ status: 'success', error: null, data: unique, truncated });
      })
      .catch((err: unknown) => {
        console.error('[useListLoad] list read failed', err);
        if (active) setState((prev) => ({ ...prev, status: 'error', error: loadErrorFromThrown(err) }));
      });
    return () => { active = false; };
  }, [load, enabled, attempt]);

  return { ...state, reload };
}
