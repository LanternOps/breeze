import { useCallback, useEffect, useRef, useState } from 'react';
import { drGroupsWithoutRehearsal, normalizeDrStepType } from '@breeze/shared';
import { asList } from '@/lib/asList';
import { fetchWithAuth } from '../../stores/auth';
import { loadErrorFromStatus, loadErrorFromThrown, type LoadError } from '../shared/states';
import {
  appendExecutions, EXECUTION_PAGE_SIZE, mergeRefreshed, refreshLimit, settleRows, type ExecutionList,
} from './drExecutionList';
import { isActiveExecution } from './drExecutionProgress';
import { withinReadLimit } from './readLimit';
import { useRepeatedRead } from './useRepeatedRead';

export type DRPlan = {
  id: string;
  name: string;
  description: string | null;
  status: string;
  rpoTargetMinutes: number | null;
  rtoTargetMinutes: number | null;
  createdAt: string;
  updatedAt: string;
};

export type DRExecution = {
  id: string;
  planId: string;
  executionType: string;
  status: string;
  startedAt: string | null;
  completedAt: string | null;
  initiatedBy: string | null;
  createdAt: string;
};

/**
 * What the groups of a plan come to. `rehearsalBlockers`: the names of the groups
 * a rehearsal cannot run. `rebuilds`: a group rebuilds devices bare-metal, which
 * takes a permission of its own to start.
 */
export type DRPlanSize = { groups: number; devices: number; rehearsalBlockers: string[]; rebuilds: boolean };
/** Reading older executions; `nothing`: the part that was searched last held none. */
export type MoreState = 'idle' | 'loading' | 'failed' | 'nothing';
export type DRExecutionFilter = { planId: string; status: string };

/** `data` is null until a read succeeded; `error` tells about the last read. */
type ReadState<T> = { data: T | null; error: LoadError | null; readAt: string | null };
const UNREAD = { data: null, error: null, readAt: null };

async function readJson(url: string, signal?: AbortSignal): Promise<any> {
  const response = await (signal ? fetchWithAuth(url, { signal }) : fetchWithAuth(url));
  if (!response.ok) throw loadErrorFromStatus(response.status, await response.json().catch(() => null));
  return response.json();
}

async function readPlanSize(planId: string): Promise<DRPlanSize> {
  const payload = await withinReadLimit((signal) => readJson(`/dr/plans/${planId}`, signal));
  const groups = (payload?.data ?? payload)?.groups;
  if (!Array.isArray(groups)) throw new Error('plan without groups');
  const rows = groups as Array<{ name: string; devices?: unknown; restoreConfig?: { commandType?: unknown } | null }>;
  return {
    groups: rows.length,
    devices: new Set(rows.flatMap((group) => (Array.isArray(group.devices) ? group.devices : []))).size,
    rehearsalBlockers: drGroupsWithoutRehearsal(rows).map((group) => group.name),
    rebuilds: rows.some((group) => normalizeDrStepType(group.restoreConfig?.commandType) === 'BARE_METAL_REBUILD'),
  };
}

function readExecutionList(payload: any): ExecutionList<DRExecution> {
  const nextCursor = typeof payload?.page?.nextCursor === 'string' ? payload.page.nextCursor : null;
  return { rows: asList(payload) as DRExecution[], hasMore: nextCursor !== null, nextCursor };
}

/** One execution as the list shows it now: null when it may no longer be seen. Or why it could not be read. */
async function readExecutionRow(id: string): Promise<{ row: DRExecution | null } | { error: LoadError | null }> {
  try {
    const payload = await withinReadLimit((signal) => readJson(`/dr/executions/${id}`, signal));
    const { planId, executionType, status, startedAt, completedAt, initiatedBy, createdAt } = (payload?.data ?? payload) as DRExecution;
    return { row: { id, planId, executionType, status, startedAt, completedAt, initiatedBy, createdAt } };
  } catch (err) {
    const error = loadErrorFromThrown(err);
    return error?.kind === 'forbidden' || error?.kind === 'notFound' ? { row: null } : { error };
  }
}

/**
 * The reads of the Disaster Recovery page. None of them throws: each keeps its
 * last data and says when it failed. `filter` is of the executions, which the
 * server filters; nothing is read until it is known (null).
 */
export function useDrDashboardData(filter: DRExecutionFilter | null) {
  const [plans, setPlans] = useState<ReadState<DRPlan[]>>(UNREAD);
  /** Null for a plan whose groups could not be read, absent while they are read. */
  const [planSizes, setPlanSizes] = useState<Record<string, DRPlanSize | null>>({});
  const [executions, setExecutions] = useState<ReadState<ExecutionList<DRExecution>>>(UNREAD);
  const [more, setMore] = useState<MoreState>('idle');

  // Reads overlap (polling, Refresh, a save): an older answer never replaces a newer one.
  const planReads = useRef({ started: 0, applied: 0, listed: 0 });
  const executionReads = useRef({ started: 0, applied: 0 });
  const heldList = useRef<ExecutionList<DRExecution> | null>(null);
  heldList.current = executions.data;

  const query = filter && [
    filter.planId && `&planId=${encodeURIComponent(filter.planId)}`,
    filter.status && `&status=${encodeURIComponent(filter.status)}`,
  ].join('');
  // The rows of the former filter are not shown as those of this one, not even until they are dropped.
  const [rowsOf, setRowsOf] = useState(query);
  // An answer to a filter that was left since says nothing about the present list.
  const wantedQuery = useRef(query);
  wantedQuery.current = query;
  const wantedStatus = filter?.status ?? '';

  const fetchPlans = useCallback(async () => {
    const read = ++planReads.current.started;
    const supersedes = () => read > planReads.current.applied;
    let rows: DRPlan[];
    try {
      rows = asList(await readJson('/dr/plans')) as DRPlan[];
    } catch (err) {
      if (!supersedes()) return;
      planReads.current.applied = read;
      const error = loadErrorFromThrown(err);
      setPlans((held) => ({ ...held, error }));
      return;
    }
    if (!supersedes()) return;
    planReads.current.applied = read;
    planReads.current.listed = read;
    setPlans({ data: rows, error: null, readAt: new Date().toISOString() });

    // Not awaited: the plans are shown while their groups are counted, each as soon as it is there.
    for (const { id } of rows) {
      void readPlanSize(id).catch(() => null).then((size) => {
        // Of the list on screen, also when a later read of it failed.
        if (planReads.current.listed === read) setPlanSizes((held) => ({ ...held, [id]: size }));
      });
    }
  }, []);

  /** False when it failed. `automatic`: nobody asked for it. */
  const readExecutions = useCallback(async (automatic: boolean): Promise<boolean> => {
    if (query === null) return true;
    const read = ++executionReads.current.started;
    const supersedes = () => wantedQuery.current === query && read > executionReads.current.applied;
    try {
      const limit = refreshLimit(heldList.current?.rows.length ?? 0);
      const fresh = readExecutionList(await readJson(`/dr/executions?limit=${limit}${query}`));
      if (!supersedes()) return true;
      executionReads.current.applied = read;
      const readAt = new Date().toISOString();
      const merge = (held: ReadState<ExecutionList<DRExecution>>) => mergeRefreshed(held.data, fresh, limit, automatic);

      // The refresh does not reach every row shown. One that was under way would
      // stay so for ever, so it is read on its own.
      const answered = new Set(fresh.rows.map((row) => row.id));
      const unanswered = mergeRefreshed(heldList.current, fresh, limit, automatic).rows.filter((row) => isActiveExecution(row.status) && !answered.has(row.id));
      if (unanswered.length === 0 || !fresh.hasMore) {
        setExecutions((held) => ({ data: merge(held), error: null, readAt }));
        return true;
      }
      // What came is shown; that the list was read again is said once those rows were too.
      setExecutions((held) => ({ ...held, data: merge(held) }));
      const rows = await Promise.all(unanswered.map(async ({ id }) => [id, await readExecutionRow(id)] as const));
      if (wantedQuery.current !== query || executionReads.current.applied !== read) return true;
      const settled = new Map(rows.flatMap(([id, answer]) => {
        if (!('row' in answer)) return [];
        return [[id, answer.row && wantedStatus && answer.row.status !== wantedStatus ? null : answer.row] as const];
      }));
      const unread = rows.map(([, answer]) => answer).find((answer) => 'error' in answer);
      setExecutions((held) => ({
        data: held.data && settleRows(held.data, settled, fresh.nextCursor),
        ...(unread ? { error: unread.error, readAt: held.readAt } : { error: null, readAt }),
      }));
      return !unread;
    } catch (err) {
      if (!supersedes()) return true;
      executionReads.current.applied = read;
      const error = loadErrorFromThrown(err);
      setExecutions((held) => ({ ...held, error }));
      return false;
    }
  }, [query, wantedStatus]);

  const fetchExecutions = useCallback(() => readExecutions(false), [readExecutions]);
  const pollExecutions = useCallback(() => readExecutions(true), [readExecutions]);

  const refreshAll = useCallback(async () => {
    await Promise.all([fetchPlans(), fetchExecutions()]);
  }, [fetchExecutions, fetchPlans]);

  const ready = filter !== null;
  useEffect(() => {
    if (ready) void fetchPlans();
  }, [fetchPlans, ready]);

  // Other rows are asked for: the old ones do not stand in for them meanwhile.
  useEffect(() => {
    heldList.current = null;
    setExecutions(UNREAD);
    setRowsOf(query);
    setMore('idle');
    void fetchExecutions();
  }, [fetchExecutions, query]);

  const cursor = executions.data?.nextCursor ?? null;
  /** The part being read now: a second press, or a page that waits for it, does not ask again. */
  const partInFlight = useRef<string | null>(null);
  const loadMoreExecutions = useCallback(async () => {
    const part = `${query} ${cursor}`;
    if (!cursor || partInFlight.current === part) return;
    partInFlight.current = part;
    setMore('loading');
    try {
      const older = readExecutionList(await withinReadLimit((signal) => readJson(
        `/dr/executions?limit=${EXECUTION_PAGE_SIZE}${query}&cursor=${encodeURIComponent(cursor)}`, signal
      )));
      if (wantedQuery.current !== query) return;
      const known = new Set(heldList.current?.rows.map((row) => row.id));
      setExecutions((held) => (held.data ? { ...held, data: appendExecutions(held.data, cursor, older) } : held));
      // The server searches a bounded stretch at a time, which may hold nothing new to show.
      setMore(older.hasMore && older.rows.every((row) => known.has(row.id)) ? 'nothing' : 'idle');
    } catch {
      if (wantedQuery.current === query) setMore('failed');
    } finally {
      if (partInFlight.current === part) partInFlight.current = null;
    }
  }, [cursor, query]);

  // An execution can name a plan that is newer than the list of plans, which is not read by itself.
  // Each is looked for once; until then it is not known to be gone.
  const askedPlans = useRef(new Set<string>());
  const [soughtPlans, setSoughtPlans] = useState<ReadonlySet<string>>(new Set());
  useEffect(() => {
    if (!plans.data) return;
    const known = new Set(plans.data.map((plan) => plan.id));
    const missing = [...(executions.data?.rows ?? []).map((row) => row.planId), filter?.planId]
      .filter((id): id is string => !!id && !known.has(id) && !askedPlans.current.has(id));
    if (missing.length === 0) return;
    for (const id of missing) askedPlans.current.add(id);
    void fetchPlans().then(() => setSoughtPlans(new Set(askedPlans.current)));
  }, [executions.data, fetchPlans, filter?.planId, plans.data]);

  const hasRunningExecution = (executions.data?.rows ?? []).some((execution) => isActiveExecution(execution.status));
  const { gaveUp } = useRepeatedRead(hasRunningExecution, pollExecutions, executions.readAt);

  return {
    plans, planSizes, soughtPlans, executions: rowsOf === query ? executions : UNREAD, more, gaveUp, fetchPlans, fetchExecutions, refreshAll, loadMoreExecutions,
  };
}
