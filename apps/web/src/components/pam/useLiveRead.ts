import { useEffect, useRef } from 'react';
import { fetchWithAuth } from '../../stores/auth';
import { loadErrorFromThrown, useRead, type LoadError, type Read } from '../shared/states';
import { orgScopeKey, useOrgScope } from '../../hooks/useOrgScope';
import { readListBody, rowsIn } from '../security/readListBody';
import { useListPaging } from '../security/useListPaging';
import type { ElevationRequest, Pagination } from './types';

export interface LiveRead<T> extends Read<T> {
  /** The last refresh failed: `data` is from before it, and the page says so. */
  stale: boolean;
}

/** What became of a read: when all of its data arrived, that only a part did, or that none did. A refusal is an answer, not a failure. */
export type ReadOutcome = Date | 'partial' | 'failed' | 'refused';
export type OnRead = (outcome: ReadOutcome) => void;

interface Settled<T> { key: string; value: T }

/**
 * A `useRead` for a list that is read again at each `liveTick`, without a word
 * while that works. When it fails, the rows of the same `key` stay as `stale`.
 * Rows of another key never stay, nor does an empty list (it would claim
 * "nothing there" beside the failure), nor anything after a refusal.
 * The organization in view is part of the question: after a switch nothing of
 * the former one is shown, and its late answer is dropped.
 */
export function useLiveRead<T>(
  url: string,
  load: (url: string, signal: AbortSignal) => Promise<T>,
  hasRows: (data: T) => boolean,
  liveTick: number,
  onRead?: OnRead,
): LiveRead<T> {
  const key = `${orgScopeKey(useOrgScope())} ${url}`;
  const kept = useRef<Settled<T> | null>(null);
  // A failure stays on screen while a tick reads again; only the user's Retry takes it away.
  const quiet = useRef<Settled<LoadError> | null>(null);
  // Another question ends both; coming back to this one starts afresh.
  if (kept.current?.key !== key) kept.current = null;
  if (quiet.current?.key !== key) quiet.current = null;
  const read = useRead<T>(key, async (current, signal) => {
    try {
      const data = await load(url, signal);
      if (!signal.aborted) kept.current = hasRows(data) ? { key: current, value: data } : null;
      return data;
    } catch (err) {
      if (!signal.aborted && loadErrorFromThrown(err)?.kind === 'forbidden') kept.current = null;
      throw err;
    }
  });

  const tell = useRef(onRead);
  tell.current = onRead;
  const { loadedAt, error: failure } = read;
  useEffect(() => {
    if (failure) tell.current?.(failure.kind === 'forbidden' ? 'refused' : 'failed');
    else if (loadedAt) tell.current?.(loadedAt);
  }, [loadedAt, failure]);

  const shown = useRef(read);
  shown.current = read;
  const lastTick = useRef(liveTick);
  useEffect(() => {
    // A read that still runs is waited for, so one without an answer reaches its limit; the tick stays owed.
    if (lastTick.current === liveTick || read.loading) return;
    lastTick.current = liveTick;
    const { error, reload } = shown.current;
    if (error) quiet.current = { key, value: error };
    reload();
  }, [liveTick, key, read.loading]);

  const reload = () => {
    quiet.current = null;
    read.reload();
  };
  const rows = read.data === null && kept.current?.key === key ? kept.current.value : null;
  if (rows !== null) return { ...read, data: rows, error: null, stale: true, reload };
  const held = read.loading && read.data === null && quiet.current?.key === key ? quiet.current.value : null;
  return { ...read, error: read.error ?? held, stale: false, reload };
}

export interface RequestsPage {
  requests: ElevationRequest[];
  pagination: Pagination;
}

/** One page of the elevation requests that `filters` (a query string) asks for. */
export function useElevationRequests(filters: string, page: number, goToPage: (page: number) => void, liveTick: number, onRead?: OnRead) {
  const scope = orgScopeKey(useOrgScope());
  const answer = useLiveRead<RequestsPage>(
    `/pam/elevation-requests?${filters}${filters ? '&' : ''}page=${page}&limit=50`,
    async (url, signal) => {
      const body = await readListBody<Partial<RequestsPage>>(await fetchWithAuth(url, { signal }));
      return { requests: rowsIn(body.requests), pagination: body.pagination ?? { page: 1, limit: 50, total: 0 } };
    },
    (data) => data.requests.length > 0,
    liveTick,
    onRead,
  );
  return useListPaging(answer, {
    listKey: `${scope} ${filters}`,
    page,
    goToPage,
    rowsOf: (data: RequestsPage) => data.requests.length,
    pagesOf: ({ pagination }: RequestsPage) => Math.ceil(pagination.total / pagination.limit),
  });
}
