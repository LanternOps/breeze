import { useCallback, useEffect, useRef, useState } from 'react';
import { asList } from '@/lib/asList';
import { fetchWithAuth } from '../../stores/auth';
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

export type DRPlanSize = { groups: number; devices: number };

/** `data` is null until a read succeeded; `failed` tells about the last read. */
type ReadState<T> = { data: T | null; failed: boolean; readAt: string | null };
const UNREAD = { data: null, failed: false, readAt: null };

async function readJson(url: string): Promise<any> {
  const response = await fetchWithAuth(url);
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.json();
}

async function readPlanSize(planId: string): Promise<DRPlanSize> {
  const payload = await readJson(`/dr/plans/${planId}`);
  const groups = (payload?.data ?? payload)?.groups;
  if (!Array.isArray(groups)) throw new Error('plan without groups');
  const devices = groups.flatMap((group: { devices?: unknown }) => (Array.isArray(group?.devices) ? group.devices : []));
  return { groups: groups.length, devices: new Set(devices).size };
}

function readExecutionList(payload: any): ExecutionList<DRExecution> {
  const nextCursor = typeof payload?.page?.nextCursor === 'string' ? payload.page.nextCursor : null;
  return { rows: asList(payload) as DRExecution[], hasMore: nextCursor !== null, nextCursor };
}

/** The reads of the Disaster Recovery page. None of them throws: each keeps its last data and says when it failed. */
export function useDrDashboardData() {
  const [plans, setPlans] = useState<ReadState<DRPlan[]>>(UNREAD);
  /** Only the plans whose groups could be read. */
  const [planSizes, setPlanSizes] = useState<Record<string, DRPlanSize>>({});
  const [executions, setExecutions] = useState<ReadState<ExecutionList<DRExecution>>>(UNREAD);
  const [loading, setLoading] = useState(true);
  const [more, setMore] = useState<'idle' | 'loading' | 'failed'>('idle');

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
    } catch {
      if (!supersedes()) return;
      planReads.current.applied = read;
      setPlans((held) => ({ ...held, failed: true }));
      return;
    }
    if (!supersedes()) return;
    planReads.current.applied = read;
    setPlans({ data: rows, failed: false, readAt: new Date().toISOString() });

    const sizes = await Promise.allSettled(rows.map((plan) => readPlanSize(plan.id)));
    if (planReads.current.applied !== read) return;
    setPlanSizes(Object.fromEntries(
      sizes.flatMap((size, index) => (size.status === 'fulfilled' ? [[rows[index]!.id, size.value]] : []))
    ));
  }, []);

  const fetchExecutions = useCallback(async () => {
    const read = ++executionReads.current.started;
    const supersedes = () => read > executionReads.current.applied;
    try {
      const fresh = readExecutionList(await readJson(`/dr/executions?limit=${refreshLimit(heldRows.current)}`));
      if (!supersedes()) return;
      executionReads.current.applied = read;
      setExecutions((held) => ({ data: mergeRefreshed(held.data, fresh), failed: false, readAt: new Date().toISOString() }));
    } catch {
      if (!supersedes()) return;
      executionReads.current.applied = read;
      setExecutions((held) => ({ ...held, failed: true }));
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
      setMore('idle');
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
