import { useCallback, useState } from 'react';
import { useDashboardQuery } from '../../hooks/useDashboardQuery';

/** One organization in which the person sees a device. Mirrors `services/monitors/monitorCoverage.ts`. */
export type MonitorCoverageRow = { orgId: string; watched: 'yes' | 'no' | 'unknown' };

export type MonitorCoverage = {
  /** `failed` also for a refusal: nothing is known then. */
  state: 'loading' | 'failed' | 'ready';
  rows: MonitorCoverageRow[];
  retry: () => void;
};

const ANSWERS = ['yes', 'no', 'unknown'];

/** An answer of another shape is a failed read, never "nobody is watched". */
function readRows(body: unknown): MonitorCoverageRow[] {
  const rows = (body as { data?: unknown } | null)?.data;
  if (!Array.isArray(rows)) throw new Error('GET /monitor-definitions/coverage returned no list');
  return (rows as MonitorCoverageRow[]).map(({ orgId, watched }) => ({ orgId, watched: ANSWERS.includes(watched) ? watched : 'unknown' }));
}

/**
 * Is a monitor in force, for each organization in view? `recommended` asks
 * about the built-in monitors alone. A late answer for an organization that
 * was left is dropped, and what was read for it counts as loading.
 */
export function useMonitorCoverage(
  { monitors = 'all', enabled = true, refreshToken = 0 }: { monitors?: 'all' | 'recommended'; enabled?: boolean; /** Only ever grows; a change asks again. */ refreshToken?: number } = {},
): MonitorCoverage {
  const [attempt, setAttempt] = useState(0);
  const retry = useCallback(() => setAttempt((value) => value + 1), []);
  const query = useDashboardQuery(
    monitors === 'recommended' ? '/monitor-definitions/coverage?monitors=recommended' : '/monitor-definitions/coverage',
    refreshToken + attempt,
    readRows,
    { enabled },
  );
  // After a failed new read the former answer is not known to hold any more.
  if (query.data && !query.staleScope && !query.error) return { state: 'ready', rows: query.data, retry };
  // Switched on in this very render, the slot still says that it is off.
  const notAsked = query.unavailable && query.refusedStatus === undefined;
  const settled = !query.isFetching && !notAsked;
  return { state: enabled && settled ? 'failed' : 'loading', rows: [], retry };
}

/** What an empty list of alerts may say. `null` while that is being read. */
export type CoverageVerdict = 'all' | 'some' | 'none' | 'unknown' | null;

/** For a scope that is known to hold devices: no row at all is then not known, and neither is one unknown among others. */
export function coverageVerdict({ state, rows }: Pick<MonitorCoverage, 'state' | 'rows'>): CoverageVerdict {
  if (state === 'loading') return null;
  if (state === 'failed' || rows.length === 0 || rows.some((row) => row.watched === 'unknown')) return 'unknown';
  const without = rows.filter((row) => row.watched === 'no').length;
  return without === 0 ? 'all' : without === rows.length ? 'none' : 'some';
}
