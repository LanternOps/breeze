import { and, asc, gt, lt, sql } from 'drizzle-orm';

import { db } from '../../../db';
import { deviceMetrics } from '../../../db/schema';
import type { TenantScope, TimeRange } from '../types';
import { rawScopeSql } from './rawScope';

/**
 * One page of raw device samples for an export, in primary-key order
 * `(device_id, timestamp)`: device by device, oldest first. `after` is the
 * last emitted row's `[deviceId, timestampText]`.
 *
 * A sample exactly at `range.from` is left out, unlike in the other reads: the
 * export has always started after its floor. Returns the query, not yet run.
 */
export function exportSamplesPage(
  scope: TenantScope,
  range: TimeRange,
  page: { after: string[] | null; limit: number },
) {
  const m = deviceMetrics;
  const inScope = rawScopeSql(scope, { orgId: m.orgId, deviceId: m.deviceId });
  const [afterDevice, afterTimestamp] = page.after ?? [];
  return db
    .select({
      deviceId: m.deviceId,
      timestamp: m.timestamp,
      // The keyset key: full microsecond precision, never a JS Date.
      timestampText: sql<string>`${m.timestamp}::text`,
      cpuPercent: m.cpuPercent,
      ramPercent: m.ramPercent,
      ramUsedMb: m.ramUsedMb,
      diskPercent: m.diskPercent,
      diskUsedGb: m.diskUsedGb,
    })
    .from(m)
    .where(and(
      inScope,
      gt(m.timestamp, range.from),
      lt(m.timestamp, range.to),
      page.after ? sql`(${m.deviceId}, ${m.timestamp}) > (${afterDevice}::uuid, ${afterTimestamp}::timestamp)` : undefined,
    ))
    .orderBy(asc(m.deviceId), asc(m.timestamp))
    .limit(page.limit);
}
