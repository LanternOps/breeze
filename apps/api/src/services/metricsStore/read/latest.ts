/**
 * Newest raw device samples (#14219). Each read takes both time bounds; the
 * caller picks how far back (`window.ts`).
 */
import { and, desc, eq, getTableColumns, gte, inArray, lt, sql, type SQL, type SQLWrapper } from 'drizzle-orm';

import { db } from '../../../db';
import { deviceMetrics, devices } from '../../../db/schema';
import type { TenantScope, TimeRange } from '../types';
import { CLOCK_SLACK_DAYS, deviceSampleRetentionDays } from './window';

/** One raw sample, every column. */
export type DeviceSample = typeof deviceMetrics.$inferSelect;

export type SampleColumn = keyof DeviceSample;

export function isSampleColumn(name: string): name is SampleColumn {
  return Object.prototype.hasOwnProperty.call(getTableColumns(deviceMetrics), name);
}

/** The metrics `latest` can return, and their columns in a raw row. */
const LATEST_COLUMNS = {
  cpuPercent: 'cpu_percent',
  ramPercent: 'ram_percent',
  diskPercent: 'disk_percent',
} as const;
export type LatestMetric = keyof typeof LATEST_COLUMNS;

/**
 * One device the caller has already resolved and may read. `orgId` is null only
 * where the caller holds nothing but the id (alert evaluation); row-level
 * security is then the organization check, as for any read by device id.
 */
export interface OneDevice {
  deviceId: string;
  orgId: string | null;
}

/**
 * `SELECT <columns> ... LIMIT 1`: the newest sample of the device `deviceId`
 * names in the enclosing statement, within raw retention. The scope is the
 * enclosing statement's: it decides which device rows this runs for.
 *
 * The bounds are computed by Postgres, not bound, so the text and parameters of
 * a filter or list statement are the same from one call to the next. `timestamp`
 * holds UTC without a zone.
 */
export function latestSampleSelect(deviceId: SQLWrapper, columns: readonly SampleColumn[]): SQL {
  const utcNow = sql.raw(`(now() AT TIME ZONE 'UTC')`);
  const days = (count: number) => sql.raw(`interval '${count} days'`);
  return sql`SELECT ${sql.join(columns.map((name) => sql`${deviceMetrics[name]}`), sql`, `)}
      FROM ${deviceMetrics}
     WHERE ${deviceMetrics.deviceId} = ${deviceId}
       AND ${deviceMetrics.timestamp} >= ${utcNow} - ${days(deviceSampleRetentionDays())}
       AND ${deviceMetrics.timestamp} < ${utcNow} + ${days(CLOCK_SLACK_DAYS)}
     ORDER BY ${deviceMetrics.timestamp} DESC LIMIT 1`;
}

export type LatestSample<M extends LatestMetric> = Record<M, number> & {
  deviceId: string;
  /** As the driver returns it: raw statements give `timestamp` columns as text. */
  timestamp: Date | string;
};

/**
 * Each device's newest sample inside `window`; a device with none has no entry.
 *
 * One LATERAL probe of the (device_id, timestamp) key per device, so the cost
 * does not grow with a device's history. Each id is bound as its own parameter
 * in a VALUES list: the `sql` tag spreads a JS array into N parameters, which
 * breaks `unnest(${ids}::uuid[])` at run time.
 */
export async function latest<M extends LatestMetric>(
  scope: TenantScope,
  deviceIds: readonly string[],
  metrics: readonly M[],
  window: TimeRange,
): Promise<LatestSample<M>[]> {
  const restricted = scope.deviceIds && new Set(scope.deviceIds);
  const ids = restricted ? deviceIds.filter((id) => restricted.has(id)) : deviceIds;
  if (ids.length === 0 || scope.orgIds.length === 0 || scope.siteIds?.length === 0) return [];

  const tuples = sql.join(ids.map((id) => sql`(${id}::uuid)`), sql`, `);
  const inSite = scope.siteIds
    ? sql`WHERE EXISTS (SELECT 1 FROM ${devices}
            WHERE ${devices.id} = d.device_id AND ${inArray(devices.siteId, [...scope.siteIds])})`
    : sql``;
  const rows = await db.execute<Record<string, unknown>>(sql`
    SELECT d.device_id, m.*
      FROM (VALUES ${tuples}) AS d(device_id)
     INNER JOIN LATERAL (
       SELECT ${sql.raw(metrics.map((metric) => LATEST_COLUMNS[metric]).join(', '))}, timestamp
         FROM ${deviceMetrics}
        WHERE ${deviceMetrics.deviceId} = d.device_id
          AND ${inArray(deviceMetrics.orgId, [...scope.orgIds])}
          AND ${gte(deviceMetrics.timestamp, window.from)} AND ${lt(deviceMetrics.timestamp, window.to)}
        ORDER BY ${deviceMetrics.timestamp} DESC
        LIMIT 1
     ) AS m ON true
     ${inSite}`);

  return [...rows].map((row) => ({
    ...(Object.fromEntries(metrics.map((metric) => [metric, row[LATEST_COLUMNS[metric]]])) as Record<M, number>),
    deviceId: row.device_id as string,
    timestamp: row.timestamp as Date | string,
  }));
}

/** One device's samples inside `window`, newest first: every column, or the ones named. */
export async function recentSamples<C extends SampleColumn = SampleColumn>(
  device: OneDevice,
  window: TimeRange,
  options: { limit?: number; columns?: readonly C[] } = {},
): Promise<Array<Pick<DeviceSample, C>>> {
  const { limit, columns } = options;
  const select = columns
    ? db.select(Object.fromEntries(columns.map((name) => [name, deviceMetrics[name]])))
    : db.select();
  const query = select
    .from(deviceMetrics)
    .where(and(
      eq(deviceMetrics.deviceId, device.deviceId),
      device.orgId === null ? undefined : eq(deviceMetrics.orgId, device.orgId),
      gte(deviceMetrics.timestamp, window.from),
      lt(deviceMetrics.timestamp, window.to),
    ))
    .orderBy(desc(deviceMetrics.timestamp));
  return (await (limit === undefined ? query : query.limit(limit))) as unknown as Array<Pick<DeviceSample, C>>;
}
