import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { loadErrorFromThrown, type LoadError } from '../states/loadError';
import type { RecordLoadError, RecordSource } from './types';

const KINDS: ReadonlySet<unknown> = new Set<RecordLoadError['kind']>(['forbidden', 'notFound', 'error', 'timeout']);

/** The page's error with its `retryable` filled in. */
export function completeLoadError(err: RecordLoadError): LoadError {
  return { ...err, retryable: err.retryable ?? (err.kind === 'error' || err.kind === 'timeout') };
}

function toLoadError(err: unknown): LoadError | null {
  const isRecordError = typeof err === 'object' && err !== null && KINDS.has((err as { kind?: unknown }).kind);
  return isRecordError ? completeLoadError(err as RecordLoadError) : loadErrorFromThrown(err);
}

interface State<T> {
  /** The id this state is about: an answer for another id is never shown. */
  id: string;
  record: T | null;
  status: 'loading' | 'ready' | LoadError;
  refreshFailed: boolean;
}

/**
 * Reads one record and keeps it. `RecordPage` uses it when it is given `load`;
 * a page that needs the record above the shell (a draft that outlives its tab)
 * calls it and hands the result on.
 */
export function useRecordSource<T>(
  id: string,
  load: (id: string, signal: AbortSignal) => Promise<T>,
): Required<RecordSource<T>> {
  const [state, setState] = useState<State<T>>({ id, record: null, status: 'loading', refreshFailed: false });
  const loadRef = useRef(load);
  loadRef.current = load;
  const inFlight = useRef<AbortController | null>(null);
  const currentId = useRef(id);
  currentId.current = id;

  const reload = useCallback(
    async (opts?: { silent?: boolean }) => {
      if (currentId.current !== id) return; // a caller of the previous record
      const silent = opts?.silent ?? false;
      inFlight.current?.abort();
      const controller = new AbortController();
      inFlight.current = controller;
      if (!silent) setState({ id, record: null, status: 'loading', refreshFailed: false });
      try {
        const record = await loadRef.current(id, controller.signal);
        if (controller.signal.aborted) return;
        setState({ id, record, status: 'ready', refreshFailed: false });
      } catch (err) {
        if (controller.signal.aborted) return;
        const failure = toLoadError(err);
        // An ended session: the auth redirect is on its way, and there is nothing to say here.
        if (!failure) return;
        // 403 and 404 are the server's answer about this record, so they are shown. Anything else is no answer.
        const noAnswer = failure.kind === 'error' || failure.kind === 'timeout';
        setState((prev) =>
          silent && noAnswer && prev.id === id && prev.record !== null
            ? { ...prev, refreshFailed: true }
            : { id, record: null, status: failure, refreshFailed: false },
        );
      }
    },
    [id],
  );

  const setRecord = useCallback(
    (next: T) => {
      if (currentId.current !== id) return; // a save of the previous record
      inFlight.current?.abort();
      setState({ id, record: next, status: 'ready', refreshFailed: false });
    },
    [id],
  );

  useEffect(() => {
    void reload();
    return () => inFlight.current?.abort();
  }, [reload]);

  return useMemo(() => {
    const own = state.id === id;
    return {
      record: own ? state.record : null,
      status: own ? state.status : 'loading',
      refreshFailed: own && state.refreshFailed,
      reload,
      setRecord,
    };
  }, [id, state, reload, setRecord]);
}
