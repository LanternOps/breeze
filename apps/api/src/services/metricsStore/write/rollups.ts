/**
 * The rollup pass behind the module (#14216 W2a-2).
 *
 * The pass and its SQL stay in `services/metricRollups.ts` until the dual
 * write (W2b-2) moves them here; callers already go through this entry, so the
 * switch changes no caller.
 *
 * Loaded on first call: `metricRollups.ts` imports this module's counter, and
 * builds SQL at import time, so a static import would make every importer of
 * the module load the whole rollup pass (and close an import cycle).
 */
import type { MetricRollupRange, MetricRollupResult } from '../../metricRollups';
import type { TimeRange } from '../types';

export type { MetricRollupResult } from '../../metricRollups';
export type WriteRollupsOptions = Omit<MetricRollupRange, 'orgId' | 'from' | 'to'>;

/** Roll one org's raw samples in `[range.from, range.to)` up into every bucket width. */
export async function writeRollups(
  orgId: string,
  range: TimeRange,
  options: WriteRollupsOptions = {},
): Promise<MetricRollupResult> {
  const { rollupDeviceMetricsRange } = await import('../../metricRollups');
  return rollupDeviceMetricsRange({ ...options, orgId, from: range.from, to: range.to });
}
