/**
 * How the runs of a script are looked at. It lives in the hash, beside the keys
 * of the list: `#status=failed&q=alpha&period=week`. The server filters by
 * status alone; search, period, sorting and `cancelling` look at one page.
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useState } from 'react';
import type { ExecutionStatus, FilterConditionGroup } from '@breeze/shared';
import { parseHashGrammar, writeHashKeys } from '@/lib/hashParams';
import { replaceUrl } from '@/lib/replaceUrl';
import { useHashState } from '@/lib/useHashState';
import type { ListFilterHashState } from '../shared/filter/useListFilterHash';
import type { ArrangedRow } from '../shared/list';
import { computeDurationSeconds, executionDeviceName, type ScriptExecution } from './scriptRun';

const useIsomorphicLayoutEffect = typeof window === 'undefined' ? useEffect : useLayoutEffect;

export const EXECUTION_STATUS_FILTERS = [
  'all', 'pending', 'queued', 'running', 'cancelling', 'completed', 'failed', 'timeout', 'cancelled',
] as const satisfies ReadonlyArray<ExecutionStatus | 'all'>;
export type ExecutionStatusFilter = (typeof EXECUTION_STATUS_FILTERS)[number];

/** In hours. */
const PERIODS = { hour: 1, day: 24, week: 24 * 7, month: 24 * 30 } as const;
export type RunsPeriod = keyof typeof PERIODS | 'all';
export const RUN_PERIODS: readonly RunsPeriod[] = ['all', 'hour', 'day', 'week', 'month'];

export type RunsLook = { status: ExecutionStatusFilter; query: string; period: RunsPeriod };
const PLAIN_LOOK: RunsLook = { status: 'all', query: '', period: 'all' };

/** Links from before the shared list wrote the order as `sort=-startedAt`. */
export const LEGACY_RUN_SORTS = {
  device: 'device', status: 'status', startedAt: 'startedAt', duration: 'duration', exitCode: 'exitCode',
} as const;

function parseRunsLook(hash: string): RunsLook {
  const { params } = parseHashGrammar(hash, []);
  return {
    status: EXECUTION_STATUS_FILTERS.find((status) => status === params.status?.[0]) ?? 'all',
    query: params.q?.[0] ?? '',
    period: RUN_PERIODS.find((period) => period === params.period?.[0]) ?? 'all',
  };
}

/** The status as the filter of the shared list, and back. */
const filterOf = (status: ExecutionStatusFilter): FilterConditionGroup | null =>
  (status === 'all' ? null : { operator: 'AND', conditions: [{ field: 'status', operator: 'equals', value: status }] });
export function statusOf(filter: FilterConditionGroup | null): ExecutionStatusFilter {
  const first = filter?.conditions[0];
  return EXECUTION_STATUS_FILTERS.find((status) => first !== undefined && 'value' in first && first.value === status) ?? 'all';
}

export interface RunsLookState {
  look: RunsLook;
  /** Another status is another set of runs, so it starts at page 1. What looks at the page only keeps it. */
  change(next: Partial<RunsLook>): void;
  /** For the shared list, which shows the runs of `status` and can clear the filters. */
  filterState: ListFilterHashState;
}

export function useRunsLook(): RunsLookState {
  const [look, setLook] = useHashState<RunsLook>(PLAIN_LOOK, parseRunsLook);
  const [ready, setReady] = useState(false);
  useIsomorphicLayoutEffect(() => setReady(true), []);

  const change = useCallback((next: Partial<RunsLook>) => {
    // From the address, not from state: changes in quick succession each keep the last.
    const before = parseRunsLook(window.location.hash);
    const now = { ...before, ...next };
    const hash = writeHashKeys(window.location.hash, {
      q: now.query.trim() === '' ? null : [now.query],
      period: now.period === 'all' ? null : [now.period],
      status: now.status === 'all' ? null : [now.status],
      ...(now.status !== before.status ? { page: null } : {}),
    }, []);
    if (hash !== window.location.hash) replaceUrl(`${window.location.pathname}${window.location.search}${hash}`);
    setLook(now);
  }, [setLook]);

  const filterState = useMemo<ListFilterHashState>(() => {
    const clear = () => change(PLAIN_LOOK);
    const filter = filterOf(look.status);
    return {
      filter, search: '', unreadable: false, held: false, ready,
      // The page draws its own filters; the list only ever clears them.
      setFilter: clear, setSearch: () => {}, clearFilters: clear, replace: clear,
    };
  }, [look.status, ready, change]);

  return { look, change, filterState };
}

/** Whether a run of the page is shown. */
export function matchesLook(run: ScriptExecution, { status, query, period }: RunsLook, now = Date.now()): boolean {
  // By every other status the server has filtered.
  if (status === 'cancelling' && run.status !== status) return false;
  const text = query.trim().toLowerCase();
  if (text !== '' && ![run.scriptName, run.deviceHostname, run.deviceDisplayName].some((name) => (name ?? '').toLowerCase().includes(text))) return false;
  if (period === 'all') return true;
  // A run that waits for its device has not started: it counts by the time it was asked for.
  return now - new Date(run.startedAt ?? run.createdAt ?? '').getTime() <= PERIODS[period] * 3_600_000;
}

const COMPARE: Record<string, (a: ScriptExecution, b: ScriptExecution) => number> = {
  device: (a, b) => executionDeviceName(a).localeCompare(executionDeviceName(b)),
  status: (a, b) => a.status.localeCompare(b.status),
  startedAt: (a, b) => (a.startedAt ?? a.createdAt ?? '').localeCompare(b.startedAt ?? b.createdAt ?? ''),
  duration: (a, b) => (computeDurationSeconds(a) ?? 0) - (computeDurationSeconds(b) ?? 0),
  exitCode: (a, b) => (a.exitCode ?? -1) - (b.exitCode ?? -1),
};

/** The runs of the page that are shown, in the order chosen for the page; without one, as the server sent them. */
export function arrangePage(runs: ScriptExecution[], look: RunsLook, sort: { key: string; dir: 'asc' | 'desc' } | null): ArrangedRow<ScriptExecution>[] {
  const shown = runs.filter((run) => matchesLook(run, look));
  const compare = sort && Object.hasOwn(COMPARE, sort.key) ? COMPARE[sort.key] : undefined;
  if (compare) shown.sort((a, b) => (sort!.dir === 'asc' ? compare(a, b) : compare(b, a)));
  return shown.map((row) => ({ row }));
}
