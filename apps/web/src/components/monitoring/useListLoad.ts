import { useCallback, useEffect, useState } from 'react';

export type ListLoadResult<T> = { data: T[]; truncated: boolean };
export type ListLoad<T> = ListLoadResult<T> & {
  status: 'loading' | 'error' | 'success';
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
  const [state, setState] = useState<ListLoadResult<T> & { status: ListLoad<T>['status'] }>(
    { status: 'loading', data: [], truncated: false },
  );
  const reload = useCallback(() => setAttempt((value) => value + 1), []);

  useEffect(() => {
    if (!enabled) return;
    let active = true;
    setState((prev) => ({ ...prev, status: 'loading' }));
    load()
      .then(({ data, truncated }) => {
        if (!active) return;
        // A row that moved between pages during the walk arrives twice.
        const unique = [...new Map(data.map((row) => [row.id, row])).values()];
        setState({ status: 'success', data: unique, truncated });
      })
      .catch((err: unknown) => {
        console.error('[useListLoad] list read failed', err);
        if (active) setState((prev) => ({ ...prev, status: 'error' }));
      });
    return () => { active = false; };
  }, [load, enabled, attempt]);

  return { ...state, reload };
}
