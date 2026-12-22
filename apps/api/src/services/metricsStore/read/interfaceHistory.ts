/**
 * Per-interface network history of one device from the raw samples (#14216).
 *
 * Moved from the customer portal's performance read model with the SQL
 * unchanged, except that the tenant scope arrives as a `TenantScope` and both
 * time bounds are required. Runs on the ambient `db`, inside the caller's DB
 * access context.
 */
import { sql } from 'drizzle-orm';
import { db } from '../../../db';
import type { TenantScope, TimeRange } from '../types';
import { assertTenantScope, sqlIdsCondition } from './scope';

export type InterfaceHistoryRow = {
  bucket_start: Date | string;
  name: string;
  speed: number | string | null;
  in_bytes_per_sec: number | string | null;
  out_bytes_per_sec: number | string | null;
  in_errors: number | string | null;
  out_errors: number | string | null;
};

/**
 * For each `bucketSeconds` bucket and interface name, the newest sample's
 * figures, ascending by bucket then name. Ephemeral devices have no history.
 */
export async function interfaceHistory(
  scope: TenantScope,
  range: TimeRange,
  deviceId: string,
  bucketSeconds: number,
): Promise<InterfaceHistoryRow[]> {
  assertTenantScope(scope);
  if (scope.deviceIds && !scope.deviceIds.includes(deviceId)) return [];
  if (!Number.isInteger(bucketSeconds) || bucketSeconds <= 0) {
    throw new Error('interfaceHistory: bucketSeconds must be a positive integer');
  }
  const bucket = sql.raw(String(bucketSeconds));
  const siteClause = scope.siteIds ? sql`AND ${sqlIdsCondition(sql`d.site_id`, scope.siteIds)}` : sql``;
  return [...await db.execute<InterfaceHistoryRow>(sql`
    WITH expanded AS (
      SELECT
        date_bin(make_interval(secs => ${bucket}), dm.timestamp, timestamp 'epoch') AS bucket_start,
        dm.timestamp,
        stat.value
      FROM device_metrics dm
      INNER JOIN devices d ON d.id = dm.device_id AND d.org_id = dm.org_id
      CROSS JOIN LATERAL jsonb_array_elements(
        CASE WHEN jsonb_typeof(dm.interface_stats) = 'array' THEN dm.interface_stats ELSE '[]'::jsonb END
      ) AS stat(value)
      WHERE ${sqlIdsCondition(sql`dm.org_id`, scope.orgIds)}
        AND dm.device_id = ${deviceId}
        AND ${sqlIdsCondition(sql`d.org_id`, scope.orgIds)}
        ${siteClause}
        AND d.is_ephemeral = false
        AND dm.timestamp >= ${range.from.toISOString()}::timestamp
        AND dm.timestamp < ${range.to.toISOString()}::timestamp
        AND jsonb_typeof(stat.value -> 'name') = 'string'
    ), ranked AS (
      SELECT
        bucket_start,
        value,
        row_number() OVER (
          PARTITION BY bucket_start, value ->> 'name'
          ORDER BY timestamp DESC
        ) AS rn
      FROM expanded
    )
    SELECT
      bucket_start,
      value ->> 'name' AS name,
      CASE WHEN jsonb_typeof(value -> 'speed') = 'number' THEN (value ->> 'speed')::double precision END AS speed,
      CASE WHEN jsonb_typeof(value -> 'inBytesPerSec') = 'number' THEN (value ->> 'inBytesPerSec')::double precision END AS in_bytes_per_sec,
      CASE WHEN jsonb_typeof(value -> 'outBytesPerSec') = 'number' THEN (value ->> 'outBytesPerSec')::double precision END AS out_bytes_per_sec,
      CASE WHEN jsonb_typeof(value -> 'inErrors') = 'number' THEN (value ->> 'inErrors')::double precision END AS in_errors,
      CASE WHEN jsonb_typeof(value -> 'outErrors') = 'number' THEN (value ->> 'outErrors')::double precision END AS out_errors
    FROM ranked
    WHERE rn = 1 AND nullif(value ->> 'name', '') IS NOT NULL
    ORDER BY bucket_start, name
  `)];
}
