import { sql } from 'drizzle-orm';

import { db } from '../../../db';
import { TELEMETRY_PROBE_COLUMNS, type TelemetrySource } from '../tables';
import type { TenantScope, TimeRange } from '../types';
import { rawScopeSql } from './rawScope';

/**
 * How many `bucketSeconds`-wide buckets of `range` hold a non-null sample of
 * one measurement of one device. The caller judges the coverage.
 */
export async function telemetryFreshness(
  scope: TenantScope,
  range: TimeRange,
  probe: { deviceId: string; source: TelemetrySource; column: string; bucketSeconds: number },
): Promise<number> {
  const { source, column } = probe;
  if (!TELEMETRY_PROBE_COLUMNS[source]?.has(column)) {
    throw new Error(`${source}.${column} is not an allowed telemetry column`);
  }
  // device_metrics.timestamp is `timestamp` WITHOUT time zone: compared with a
  // ::timestamptz literal, the window shifts by the session's UTC offset.
  // device_process_samples.timestamp has a zone and keeps the tz-aware cast.
  const cast = sql.raw(source === 'device_metrics' ? '::timestamp' : '::timestamptz');
  // Both identifiers are checked against the fixed list above, never input text.
  const result = await db.execute<{ buckets: number }>(sql`
    SELECT count(DISTINCT floor(extract(epoch FROM "timestamp") / ${probe.bucketSeconds}))::int AS buckets
    FROM ${sql.identifier(source)}
    WHERE ${rawScopeSql(scope, { orgId: sql.raw('org_id'), deviceId: sql.raw('device_id') })}
      AND device_id = ${probe.deviceId}
      AND "timestamp" >= ${range.from.toISOString()}${cast} AND "timestamp" < ${range.to.toISOString()}${cast}
      AND ${sql.identifier(column)} IS NOT NULL`);
  const [row] = [...result];
  return Number(row?.buckets ?? 0);
}
