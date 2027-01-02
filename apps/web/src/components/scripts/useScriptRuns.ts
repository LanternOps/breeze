import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { asList } from '@/lib/asList';
import { navigateTo } from '@/lib/navigation';
import { fetchWithAuth } from '@/stores/auth';
import { useQuietPoll } from '../patches/useQuietPoll';
import type { ListSource, Page } from '../shared/list';
import { loadErrorFromThrown, readBody } from '../shared/states';
import { supportsAnyFilter } from '../shared/filter/types';
import type { RunsQuery } from './ExecutionHistory';
import { FINISHED_STATUSES } from './executionStatus';
import type { ScriptExecution } from './scriptRun';
import { statusOf, type ExecutionStatusFilter } from './scriptRunsLook';

// #4767 — while any execution is `running` or `cancelling` the list can go
// stale (a stop resolving, or a run simply finishing) with nothing else on the
// page to read it again.
const POLL_INTERVAL_MS = 2000;
// While every unfinished run waits for its device (offline, or not picked up
// yet) nothing changes soon, so the list is only looked at now and then.
const WAITING_POLL_INTERVAL_MS = 30_000;
// After a start without an answer: the server can still be at work on it, and
// the runs only show once it is done. So the list is followed for a while.
const NOT_KNOWN_POLL_INTERVAL_MS = 10_000;
const NOT_KNOWN_FOLLOW_MS = 2 * 60_000;

const NO_RUNS: ScriptExecution[] = [];

/**
 * Can a run of the script still change? The route filters by every status but
 * `cancelling`, so the open runs are all runs less the finished ones. "All" is
 * counted last: a run that starts or ends in between then counts as open. A
 * count that cannot be read says nothing, and the page goes on reading.
 */
async function hasOpenRuns(scriptId: string): Promise<boolean> {
  const count = async (status?: string): Promise<number> => {
    const response = await fetchWithAuth(`/scripts/${scriptId}/executions?page=1&limit=1${status ? `&status=${status}` : ''}`);
    const total = response.ok ? (await response.json())?.pagination?.total : undefined;
    if (typeof total !== 'number') throw new Error(`counting the runs answered ${response.status}`);
    return total;
  };
  try {
    const finished = await Promise.all(FINISHED_STATUSES.map(count));
    return (await count()) > finished.reduce((sum, n) => sum + n, 0);
  } catch (err) {
    console.warn('[scripts] could not count the open runs', err);
    return true;
  }
}

export interface ScriptRuns {
  source: ListSource<ScriptExecution, RunsQuery>;
  refreshToken: number;
  /** Another set of rows: the server refused to show them any longer. */
  sourceKey: string;
  /** The page of runs on screen, and how many runs the filter has. */
  rows: ScriptExecution[];
  total: number | null;
  /** The page that is shown, as it was asked for. */
  shownPath: string;
  /** Runs were read once: their list stays, whatever becomes of the script. */
  hadRuns: boolean;
  refresh(): void;
  /** A run was started here. `known` is false when no answer said so. */
  started(known: boolean): void;
}

/** One page of the runs of a script for the shared list, read again while a run can still change. */
export function useScriptRuns(scriptId: string, status: ExecutionStatusFilter, openRunGoesOn: boolean): ScriptRuns {
  const [shown, setShown] = useState<{ path: string; rows: ScriptExecution[]; total: number } | null>(null);
  const [hadRuns, setHadRuns] = useState(false);
  const [refusals, setRefusals] = useState(0);
  const [refreshToken, setRefreshToken] = useState(0);
  const [reading, setReading] = useState(0);
  // The count before a read of the list is on its way.
  const [counting, setCounting] = useState(false);
  // The tab was hidden when the count was there: both are made when the person comes back.
  const [owed, setOwed] = useState(false);
  const readAgain = useCallback(() => setRefreshToken((n) => n + 1), []);

  // `wanted` counts what changed here (a stop, a start): a read that began before it does not show it.
  const wanted = useRef(0);
  // Up to where a read was made for it. One that failed is not made again at once: the poll does that.
  const tried = useRef(0);
  const [behind, setBehind] = useState(false);
  const refresh = useCallback(() => {
    wanted.current += 1;
    setBehind(true);
    readAgain();
  }, [readAgain]);

  // With a status chosen the rows do not say whether other runs go on. Until it
  // is known that none does, one can still end in the chosen status.
  const byStatus = status !== 'all' && status !== 'cancelling';
  const [closedPath, setClosedPath] = useState<string | null>(null);
  const counted = useRef<{ path: string; open: boolean; starts: number } | null>(null);
  const askedPath = useRef('');
  const starts = useRef(0);

  const shownRef = useRef(shown);
  shownRef.current = shown;
  const load = useCallback(async ({ path }: RunsQuery, signal: AbortSignal): Promise<Page<ScriptExecution>> => {
    const began = wanted.current;
    tried.current = began;
    if (askedPath.current !== path) {
      askedPath.current = path;
      setClosedPath(null);
    }
    setReading((n) => n + 1);
    try {
      const response = await fetchWithAuth(path);
      if (response.status === 401) {
        void navigateTo('/login', { replace: true });
        throw new DOMException('The session ended', 'AbortError');
      }
      const data = await readBody<unknown>(response);
      const { data: list, executions: named, pagination } = (data ?? {}) as { data?: unknown; executions?: unknown; pagination?: { total?: unknown } };
      if (![data, list, named].some(Array.isArray)) throw new Error('The runs came without a list');
      const rows = asList(data, 'executions') as ScriptExecution[];
      const total = typeof pagination?.total === 'number' ? pagination.total : rows.length;
      // The list asked for other rows meanwhile: this answer is for nobody.
      if (!signal.aborted) {
        setShown({ path, rows, total });
        if (began === wanted.current) setBehind(false);
        if (rows.length > 0) setHadRuns(true);
        const count = counted.current;
        if (count && count.path === path && count.starts === starts.current) setClosedPath(count.open ? null : path);
      }
      return { rows, total };
    } catch (err) {
      // Runs on screen stay when they cannot be read again, unless the person may no longer see them.
      if (!signal.aborted && shownRef.current && loadErrorFromThrown(err)?.kind === 'forbidden') {
        setShown(null);
        setRefusals((n) => n + 1);
      }
      throw err;
    } finally {
      counted.current = null;
      setReading((n) => n - 1);
    }
  }, []);

  const busy = reading > 0;
  // What was asked for while the list read another page is read after it.
  useEffect(() => {
    if (!busy && shownRef.current && tried.current < wanted.current) readAgain();
  }, [busy, readAgain]);

  const source = useMemo<ListSource<ScriptExecution, RunsQuery>>(() => ({
    kind: 'server',
    supports: supportsAnyFilter,
    // The status is the list's filter, so a request never joins a new status to the old page.
    // The server does not take `cancelling`: that filter looks only at the page.
    toServerQuery: ({ page, pageSize, filter }) => {
      const chosen = statusOf(filter);
      return { path: `/scripts/${scriptId}/executions?page=${page}&limit=${pageSize}${chosen === 'all' || chosen === 'cancelling' ? '' : `&status=${chosen}`}` };
    },
    load,
  }), [scriptId, load]);

  // The number of the last start whose outcome is not known, while the list is followed for it.
  const [startNotKnown, setStartNotKnown] = useState<number | null>(null);
  useEffect(() => {
    if (startNotKnown === null) return;
    const timer = setTimeout(() => setStartNotKnown(null), NOT_KNOWN_FOLLOW_MS);
    return () => clearTimeout(timer);
  }, [startNotKnown]);
  const started = useCallback((known: boolean) => {
    starts.current += 1;
    setClosedPath(null);
    if (!known) setStartNotKnown(starts.current);
    refresh();
  }, [refresh]);

  const rows = shown?.rows ?? NO_RUNS;
  const going = openRunGoesOn || rows.some((run) => run.status === 'running' || run.status === 'cancelling');
  const waiting = rows.some((run) => run.status === 'queued' || run.status === 'pending');
  const othersOpen = byStatus && shown !== null && closedPath !== shown.path;
  const everyMs = going || (behind && !waiting) ? POLL_INTERVAL_MS
    : startNotKnown !== null ? NOT_KNOWN_POLL_INTERVAL_MS
    : waiting || othersOpen ? WAITING_POLL_INTERVAL_MS : null;
  useQuietPoll({
    active: everyMs !== null && shown !== null,
    busy: busy || counting,
    everyMs: owed ? 0 : everyMs ?? 0,
    read: () => {
      setOwed(false);
      if (everyMs !== WAITING_POLL_INTERVAL_MS || !byStatus) {
        readAgain();
        return;
      }
      const path = askedPath.current;
      const startsBefore = starts.current;
      setCounting(true);
      // The list is read after the question, so it has the run that ended last.
      void hasOpenRuns(scriptId).then((open) => {
        setCounting(false);
        // Another page or filter by now: it reads for itself.
        if (path !== askedPath.current) return;
        if (document.visibilityState !== 'visible') {
          setOwed(true);
          return;
        }
        counted.current = { path, open, starts: startsBefore };
        readAgain();
      });
    },
  });

  return {
    source,
    refreshToken,
    sourceKey: String(refusals),
    rows,
    total: shown?.total ?? null,
    shownPath: shown?.path ?? '',
    hadRuns,
    refresh,
    started,
  };
}
