import { useCallback, useEffect, useRef, useState } from 'react';
import type { ListSource } from '../components/shared/list';
import { useRead, type Read } from '../components/shared/states/useRead';
import { useScopeChange } from './useScopeChange';

export interface WholeList<Row> {
  read: Read<readonly Row[]>;
  /** The source of an `ObjectList`, before what the list searches. */
  source: Extract<ListSource<Row, never>, { kind: 'static' }>;
  /**
   * Runs an action on a row, once at a time. When it answers true the list is
   * read again, and the row takes no second press until that answer is here:
   * until then it still shows its state from before.
   */
  once(id: string, act: () => Promise<boolean>): Promise<void>;
  isBusy(id: string): boolean;
}

const nothing: never[] = [];
const keepRows = (rows: readonly unknown[]): boolean => rows.length > 0;

/**
 * The rows of a list whose endpoint sends them all in one answer, for the
 * shared list to sort, search and page in the browser. Reading again keeps what
 * is shown, also when it fails; another organization at the top starts over,
 * and the late answer for the one before is dropped.
 */
export function useWholeList<Row>(key: string, load: (signal: AbortSignal) => Promise<readonly Row[]>): WholeList<Row> {
  const [scope, setScope] = useState(0);
  useScopeChange(() => setScope((n) => n + 1));
  const read = useRead<readonly Row[]>(`${scope} ${key}`, (_key, signal) => load(signal), { keepOnFailure: keepRows });
  const { data, error, loading, loadedAt, reload } = read;

  const running = useRef(new Set<string>());
  const waiting = useRef(new Set<string>());
  const [busy, setBusy] = useState<ReadonlySet<string>>(new Set());
  const show = useCallback(() => setBusy(new Set([...running.current, ...waiting.current])), []);
  useEffect(() => {
    if (loading || waiting.current.size === 0) return;
    waiting.current.clear();
    show();
    // Each answer has a time or an error of its own, also when it brings the same rows.
  }, [loading, loadedAt, error, show]);

  const once = useCallback(async (id: string, act: () => Promise<boolean>) => {
    if (running.current.has(id) || waiting.current.has(id)) return;
    running.current.add(id);
    show();
    let changed = false;
    try {
      changed = await act();
    } finally {
      running.current.delete(id);
      if (changed) {
        waiting.current.add(id);
        reload();
      }
      show();
    }
  }, [reload, show]);

  const isBusy = useCallback((id: string) => busy.has(id), [busy]);
  const rows = (data ?? nothing) as Row[];
  return {
    read,
    source: {
      kind: 'static', whole: true, rows, loading,
      error: data === null ? error : null,
      staleError: data === null ? null : error,
      onRetry: reload,
    },
    once,
    isBusy,
  };
}
