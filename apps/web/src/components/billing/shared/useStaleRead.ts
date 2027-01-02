import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { onActionFailed } from '../../../lib/runAction';

/** 'done' = the last change went through and the page could not be read since. */
export type StaleRead = 'done' | 'unknown' | null;

/**
 * Whether the document on screen may be old, and what may be said about the
 * last change. Shared by the invoice and quote workspaces.
 *
 * Reads overlap (an action, a poll, Retry). An answer to a read that started
 * before the last applied one is dropped, and one that started before the last
 * failed one cannot declare the page fresh.
 *
 * "It went through" is about the LAST change only: a refused action on the page
 * takes it back, also when an earlier change succeeded and its read is still on
 * its way. A poll or a Retry says nothing about a change and leaves it alone.
 *
 * `readingSaved`: a saved edit is not on the page yet. True from the read that
 * follows the edit until that read, or a later one, has answered or failed. The
 * figures shown until then are the ones from before the edit, so the actions
 * that quote them wait for it. A failed read ends it with `stale`, which holds
 * them too.
 */
export function useStaleRead() {
  const [stale, setStale] = useState<StaleRead>(null);
  const started = useRef(0);
  const applied = useRef(0);
  const failed = useRef(0);
  /** The read asked for by the last change that succeeded; null = none, or refused since. */
  const doneSeq = useRef<number | null>(null);
  /** The read that shows the last saved edit; null = it is on the page. */
  const savedSeq = useRef<number | null>(null);
  const [readingSaved, setReadingSaved] = useState(false);

  const begin = useCallback((afterDone = false, afterSave = false): number => {
    const seq = ++started.current;
    if (afterDone) doneSeq.current = seq;
    if (afterSave) {
      savedSeq.current = seq;
      setReadingSaved(true);
    }
    return seq;
  }, []);

  const settleSaved = useCallback((seq: number) => {
    if (savedSeq.current === null || seq < savedSeq.current) return;
    savedSeq.current = null;
    setReadingSaved(false);
  }, []);

  /** False: a newer read was applied already, so drop this answer. */
  const accept = useCallback((seq: number): boolean => {
    if (seq < applied.current) return false;
    applied.current = seq;
    if (doneSeq.current !== null && seq >= doneSeq.current) doneSeq.current = null;
    if (seq > failed.current) setStale(null);
    settleSaved(seq);
    return true;
  }, [settleSaved]);

  const fail = useCallback((seq: number) => {
    if (seq < applied.current) return;
    failed.current = Math.max(failed.current, seq);
    setStale(doneSeq.current !== null ? 'done' : 'unknown');
    settleSaved(seq);
  }, [settleSaved]);

  /** A change was refused, or nobody knows: stop saying that it went through. */
  const refused = useCallback(() => {
    doneSeq.current = null;
    setStale((cur) => (cur === 'done' ? 'unknown' : cur));
  }, []);
  useEffect(() => onActionFailed(refused), [refused]);

  const reads = useMemo(() => ({ begin, accept, fail, refused }), [begin, accept, fail, refused]);
  return { stale, readingSaved, reads };
}
