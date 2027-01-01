// Whether the combined threat list took a request to read again.
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { FindingRow } from '@breeze/shared';
import type { ListSource } from '../../shared/list/types';

const useIsomorphicLayoutEffect = typeof window === 'undefined' ? useEffect : useLayoutEffect;
type ServerSource = Extract<ListSource<FindingRow, string>, { kind: 'server' }>;

/**
 * The shared list reads its rows again in place only while it shows some. This
 * sees to the two other times: an answer that is still on its way was asked for
 * too early, so the rows are read once more after it, and a list that could not
 * be read is opened again.
 */
export function useListReads(source: ListSource<FindingRow, string>, token: number, readAgain: () => void): {
  source: ListSource<FindingRow, string>;
  /** The key of the list. */
  listKey: number;
} {
  const reads = useRef({ started: 0, last: 'none' as 'none' | 'loading' | 'ok' | 'failed', missed: false });
  const [listKey, setListKey] = useState(0);

  const watched = useMemo((): ListSource<FindingRow, string> => {
    if (source.kind !== 'server') return source;
    const load: ServerSource['load'] = async (query, signal) => {
      const now = reads.current;
      const read = ++now.started;
      now.last = 'loading';
      const settle = (last: 'ok' | 'failed') => {
        if (read !== now.started) return;
        now.last = signal.aborted ? 'none' : last;
        // After the list has taken the answer.
        if (now.missed) setTimeout(readAgain);
        now.missed = false;
      };
      try {
        const page = await source.load(query, signal);
        settle('ok');
        return page;
      } catch (err) {
        settle('failed');
        throw err;
      }
    };
    return { ...source, load };
  }, [source, readAgain]);

  // The effects of the list run between these two.
  const startedBefore = useRef(0);
  const seen = useRef(token);
  useIsomorphicLayoutEffect(() => {
    startedBefore.current = reads.current.started;
  }, [token]);
  useEffect(() => {
    if (seen.current === token) return;
    seen.current = token;
    const now = reads.current;
    if (now.started !== startedBefore.current) return;
    if (now.last === 'loading') now.missed = true;
    else if (now.last === 'failed') setListKey((n) => n + 1);
  }, [token]);

  return { source: watched, listKey };
}
