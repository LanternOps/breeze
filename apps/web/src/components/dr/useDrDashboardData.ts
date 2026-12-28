import { useCallback, useEffect, useRef, useState } from 'react';
import { drGroupsWithoutRehearsal } from '@breeze/shared';
import { asList } from '@/lib/asList';
import { fetchWithAuth } from '../../stores/auth';
import { loadErrorFromStatus, loadErrorFromThrown, type LoadError } from '../shared/states';
import {
  appendExecutions, EXECUTION_PAGE_SIZE, mergeRefreshed, refreshLimit, type ExecutionList,
} from './drExecutionList';
import { isActiveExecution } from './drExecutionProgress';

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

/** `rehearsalBlockers`: the names of the groups a rehearsal cannot run. */
export type DRPlanSize = { groups: number; rehearsalBlockers: string[] };

/** `data` is null until a read succeeded; `error` tells about the last read. */
type ReadState<T> = { data: T | null; error: LoadError | null; readAt: string | null };
const UNREAD = { data: null, error: null, readAt: null };

async function readJson(url: string): Promise<any> {
  const response = await fetchWithAuth(url);
  if (!response.ok) throw loadErrorFromStatus(response.status, await response.json().catch(() => null));
  return response.json();
}

async function readPlanSize(planId: string): Promise<DRPlanSize> {
  const payload = await readJson(`/dr/plans/${planId}`);
  const groups = (payload?.data ?? payload)?.groups;
  if (!Array.isArray(groups)) throw new Error('plan without groups');
  const blocking = drGroupsWithoutRehearsal(groups as Array<{ name: string; restoreConfig?: unknown }>);
  return { groups: groups.length, rehearsalBlockers: blocking.map((group) => group.name) };
}

function readExecutionList(payload: any): ExecutionList<DRExecution> {
  const nextCursor = typeof payload?.page?.nextCursor === 'string' ? payload.page.nextCursor : null;
  return { rows: asList(payload) as DRExecution[], hasMore: nextCursor !== null, nextCursor };
}

/** The reads of the Disaster Recovery page. None of them throws: each keeps its last data and says when it failed. */
export function useDrDashboardData() {
  const [plans, setPlans] = useState<ReadState<DRPlan[]>>(UNREAD);
  /** Null for a plan whose groups could not be read, absent while they are read. */
  const [planSizes, setPlanSizes] = useState<Record<string, DRPlanSize | null>>({});
  const [executions, setExecutions] = useState<ReadState<ExecutionList<DRExecution>>>(UNREAD);
  const [loading, setLoading] = useState(true);
  const [more, setMore] = useState<'idle' | 'loading' | 'failed' | 'nothing'>('idle');

  // Reads overlap (polling, Refresh, a save): an older answer never replaces a newer one.
  const planReads = useRef({ started: 0, applied: 0 });
  const executionReads = useRef({ started: 0, applied: 0 });
  const heldRows = useRef(0);
  heldRows.current = executions.data?.rows.length ?? 0;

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
    setPlans({ data: rows, error: null, readAt: new Date().toISOString() });

    // Not awaited: the plans are shown while their groups are counted.
    void Promise.allSettled(rows.map((plan) => readPlanSize(plan.id))).then((sizes) => {
      if (planReads.current.applied !== read) return;
      setPlanSizes(Object.fromEntries(
        sizes.map((size, index) => [rows[index]!.id, size.status === 'fulfilled' ? size.value : null])
      ));
    });
  }, []);

  const fetchExecutions = useCallback(async () => {
    const read = ++executionReads.current.started;
    const supersedes = () => read > executionReads.current.applied;
    try {
      const limit = refreshLimit(heldRows.current);
      const fresh = readExecutionList(await readJson(`/dr/executions?limit=${limit}`));
      if (!supersedes()) return;
      executionReads.current.applied = read;
      setExecutions((held) => ({ data: mergeRefreshed(held.data, fresh, limit), error: null, readAt: new Date().toISOString() }));
    } catch (err) {
      if (!supersedes()) return;
      executionReads.current.applied = read;
      const error = loadErrorFromThrown(err);
      setExecutions((held) => ({ ...held, error }));
    }
  }, []);

  // `loading` covers the first read only. A later refresh keeps the page, and
  // with it an open plan editor and what was typed into it.
  const refreshAll = useCallback(async () => {
    await Promise.all([fetchPlans(), fetchExecutions()]);
    setLoading(false);
  }, [fetchExecutions, fetchPlans]);

  useEffect(() => {
    void refreshAll();
  }, [refreshAll]);

  const cursor = executions.data?.nextCursor ?? null;
  const loadMoreExecutions = useCallback(async () => {
    if (!cursor) return;
    setMore('loading');
    try {
      const older = readExecutionList(await readJson(
        `/dr/executions?limit=${EXECUTION_PAGE_SIZE}&cursor=${encodeURIComponent(cursor)}`
      ));
      setExecutions((held) => (held.data ? { ...held, data: appendExecutions(held.data, cursor, older) } : held));
      // The server searches a bounded stretch at a time, which may hold nothing to show.
      setMore(older.hasMore && older.rows.length === 0 ? 'nothing' : 'idle');
    } catch {
      setMore('failed');
    }
  }, [cursor]);

  // Goes on after a failed read too: the run is still under way.
  const hasRunningExecution = (executions.data?.rows ?? []).some((execution) => isActiveExecution(execution.status));
  useEffect(() => {
    if (!hasRunningExecution) return;
    const timer = window.setInterval(() => void fetchExecutions(), 5000);
    return () => window.clearInterval(timer);
  }, [fetchExecutions, hasRunningExecution]);

  return { plans, planSizes, executions, more, loading, fetchPlans, fetchExecutions, refreshAll, loadMoreExecutions };
}
