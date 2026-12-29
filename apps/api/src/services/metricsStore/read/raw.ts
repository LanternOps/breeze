/**
 * Raw-sample fallbacks of the rollup readers (#14216 W2a-2): what a caller
 * reads when the rollups have no rows for its window.
 *
 * Moved from their callers with the SQL unchanged, except that the tenant
 * scope arrives as a `TenantScope` and both time bounds are required. Each
 * reader runs on the ambient `db`, inside the caller's DB access context.
 */
import { and, asc, avg, desc, eq, gte, lt, sql, type SQL } from 'drizzle-orm';
import { db } from '../../../db';
import { deviceMetrics, devices } from '../../../db/schema';
import type { TenantScope, TimeRange } from '../types';
import type { DeviceMetricBucket } from './rollups';
import { assertTenantScope, scopeConditions, sqlIdsCondition } from './scope';

/** One stored raw device sample. */
export type RawDeviceMetricRow = typeof deviceMetrics.$inferSelect;

/** Raw device-sample fields a caller may name. */
export type RawMetricField =
  | 'cpuPercent'
  | 'ramPercent'
  | 'ramUsedMb'
  | 'diskPercent'
  | 'diskUsedGb'
  | 'networkInBytes'
  | 'networkOutBytes'
  | 'bandwidthInBps'
  | 'bandwidthOutBps'
  | 'processCount';

/** A field's column, looked up per call so importing the module reads no schema export. */
const rawColumn = (field: RawMetricField) => deviceMetrics[field];

/** Samples of the scope's devices; org through the device row where the caller joined it. */
const rawScope = (scope: TenantScope) =>
  scopeConditions(scope, { orgId: deviceMetrics.orgId, deviceId: deviceMetrics.deviceId });
const joinedRawScope = (scope: TenantScope) =>
  scopeConditions(scope, { orgId: devices.orgId, deviceId: deviceMetrics.deviceId, siteId: devices.siteId });

const inRange = (range: TimeRange): SQL[] => [
  gte(deviceMetrics.timestamp, range.from),
  lt(deviceMetrics.timestamp, range.to),
];

// ---------------------------------------------------------------------------
// GET /devices/:id/metrics
// ---------------------------------------------------------------------------

/**
 * Raw samples bucketed at `bucketSeconds` in SQL (#4513). `date_bin` from the
 * epoch lands on the same boundaries as the caller's re-bucketing, so it sees
 * one row per bucket. The width is interpolated raw from a fixed set.
 */
export async function deviceChartRawBuckets(
  scope: TenantScope,
  range: TimeRange,
  bucketSeconds: 60 | 300 | 3600 | 86400,
): Promise<DeviceMetricBucket[]> {
  const seconds = sql.raw(String(bucketSeconds));
  const bucket = sql<Date>`date_bin(make_interval(secs => ${seconds}), ${deviceMetrics.timestamp}, timestamp 'epoch')`;
  return db
    .select({
      bucket,
      avgCpuPercent: sql<number>`avg(${deviceMetrics.cpuPercent})`,
      avgRamPercent: sql<number>`avg(${deviceMetrics.ramPercent})`,
      avgRamUsedMb: sql<number>`avg(${deviceMetrics.ramUsedMb})`,
      avgDiskPercent: sql<number>`avg(${deviceMetrics.diskPercent})`,
      avgDiskUsedGb: sql<number>`avg(${deviceMetrics.diskUsedGb})`,
      diskActivityAvailable: sql<boolean>`bool_or(coalesce(${deviceMetrics.diskActivityAvailable}, false))`,
      totalDiskReadBytes: sql<bigint>`sum(${deviceMetrics.diskReadBytes})`,
      totalDiskWriteBytes: sql<bigint>`sum(${deviceMetrics.diskWriteBytes})`,
      avgDiskReadBps: sql<number>`avg(${deviceMetrics.diskReadBps})::float8`,
      avgDiskWriteBps: sql<number>`avg(${deviceMetrics.diskWriteBps})::float8`,
      totalDiskReadOps: sql<bigint>`sum(${deviceMetrics.diskReadOps})`,
      totalDiskWriteOps: sql<bigint>`sum(${deviceMetrics.diskWriteOps})`,
      totalNetworkIn: sql<bigint>`sum(${deviceMetrics.networkInBytes})`,
      totalNetworkOut: sql<bigint>`sum(${deviceMetrics.networkOutBytes})`,
      avgBandwidthIn: sql<number>`avg(${deviceMetrics.bandwidthInBps})::float8`,
      avgBandwidthOut: sql<number>`avg(${deviceMetrics.bandwidthOutBps})::float8`,
      avgProcessCount: sql<number>`avg(${deviceMetrics.processCount})`
    })
    .from(deviceMetrics)
    .where(and(...rawScope(scope), ...inRange(range)))
    .groupBy(bucket)
    .orderBy(asc(bucket));
}

// ---------------------------------------------------------------------------
// POST /analytics/query
// ---------------------------------------------------------------------------

export type RawAggregation = 'avg' | 'min' | 'max' | 'sum' | 'count' | 'p95' | 'p99';
export type DateTruncUnit = 'minute' | 'hour' | 'day' | 'week' | 'month';
const DATE_TRUNC_UNITS: readonly string[] = ['minute', 'hour', 'day', 'week', 'month'];

function rawAggregationSql(column: ReturnType<typeof rawColumn>, aggregation: RawAggregation) {
  switch (aggregation) {
    case 'avg': return sql<number>`avg(${column})`;
    case 'min': return sql<number>`min(${column})`;
    case 'max': return sql<number>`max(${column})`;
    case 'sum': return sql<number>`sum(${column})`;
    case 'count': return sql<number>`count(${column})`;
    case 'p95': return sql<number>`percentile_cont(0.95) within group (order by ${column})`;
    case 'p99': return sql<number>`percentile_cont(0.99) within group (order by ${column})`;
    default: throw new Error(`Unsupported aggregation type: ${String(aggregation)}`);
  }
}

/** One aggregated value per `date_trunc` bucket of one field across the scope's devices, oldest first. */
export async function rawSeries(
  scope: TenantScope,
  range: TimeRange,
  options: { field: RawMetricField; aggregation: RawAggregation; interval: DateTruncUnit },
): Promise<Array<{ bucket: Date | string; value: number | null }>> {
  // Inline the unit as a literal: a bound parameter makes SELECT and GROUP BY
  // distinct $n placeholders, which Postgres rejects. Allowlist checked right
  // before sql.raw.
  if (!DATE_TRUNC_UNITS.includes(options.interval)) throw new Error('Invalid interval');
  const bucket = sql<Date>`date_trunc(${sql.raw(`'${options.interval}'`)}, ${deviceMetrics.timestamp})`;
  return db
    .select({
      bucket,
      value: rawAggregationSql(rawColumn(options.field), options.aggregation),
    })
    .from(deviceMetrics)
    .innerJoin(devices, eq(deviceMetrics.deviceId, devices.id))
    .where(and(...joinedRawScope(scope), ...inRange(range)))
    .groupBy(bucket)
    .orderBy(bucket);
}

// ---------------------------------------------------------------------------
// GET /analytics/capacity and GET /metrics/trends
// ---------------------------------------------------------------------------

const rawDay = () => sql<Date>`date_trunc('day', ${deviceMetrics.timestamp})`;

/** The daily average of one field across the scope's devices, oldest first. */
export async function rawDailyAverage(
  scope: TenantScope,
  range: TimeRange,
  field: 'cpuPercent' | 'ramPercent' | 'diskPercent',
): Promise<Array<{ timestamp: Date; value: number }>> {
  return db
    .select({
      timestamp: rawDay(),
      value: sql<number>`avg(${rawColumn(field)})`,
    })
    .from(deviceMetrics)
    .innerJoin(devices, eq(deviceMetrics.deviceId, devices.id))
    .where(and(...inRange(range), ...joinedRawScope(scope)))
    .groupBy(rawDay())
    .orderBy(rawDay());
}

/** Daily CPU and RAM averages across the scope's devices, oldest first. */
export async function rawDailyCpuRam(
  scope: TenantScope,
  range: TimeRange,
): Promise<Array<{ bucket: string; cpu: string | null; memory: string | null }>> {
  return db
    .select({
      bucket: sql<string>`date_trunc('day', ${deviceMetrics.timestamp})`.as('bucket'),
      cpu: avg(deviceMetrics.cpuPercent).as('cpu'),
      memory: avg(deviceMetrics.ramPercent).as('memory'),
    })
    .from(deviceMetrics)
    .innerJoin(devices, eq(deviceMetrics.deviceId, devices.id))
    .where(and(...inRange(range), ...joinedRawScope(scope)))
    .groupBy(rawDay())
    .orderBy(rawDay());
}

// ---------------------------------------------------------------------------
// AI analyze_metrics (raw)
// ---------------------------------------------------------------------------

/** The newest `limit` samples of the scope's devices, newest first. */
export async function recentRawSamples(
  scope: TenantScope,
  range: TimeRange,
  limit: number,
): Promise<RawDeviceMetricRow[]> {
  return db
    .select()
    .from(deviceMetrics)
    .where(and(...rawScope(scope), ...inRange(range)))
    .orderBy(desc(deviceMetrics.timestamp))
    .limit(limit);
}

// ---------------------------------------------------------------------------
// Customer portal performance
// ---------------------------------------------------------------------------

export type PortalVolumeRow = {
  day: Date | string;
  network_in_bytes: string | number | bigint | null;
  network_out_bytes: string | number | bigint | null;
};

/** Network bytes per UTC day across the scope's non-ephemeral devices, ascending. */
export async function portalDailyNetworkVolume(scope: TenantScope, range: TimeRange): Promise<PortalVolumeRow[]> {
  assertTenantScope(scope);
  const deviceClause = scope.deviceIds ? sql`AND ${sqlIdsCondition(sql`dm.device_id`, scope.deviceIds)}` : sql``;
  const siteClause = scope.siteIds ? sql`AND ${sqlIdsCondition(sql`d.site_id`, scope.siteIds)}` : sql``;
  return [...await db.execute<PortalVolumeRow>(sql`
    SELECT
      date_bin(interval '1 day', dm.timestamp, timestamp 'epoch') AS day,
      coalesce(sum(dm.network_in_bytes), 0)::text AS network_in_bytes,
      coalesce(sum(dm.network_out_bytes), 0)::text AS network_out_bytes
    FROM device_metrics dm
    INNER JOIN devices d ON d.id = dm.device_id AND d.org_id = dm.org_id
    WHERE ${sqlIdsCondition(sql`dm.org_id`, scope.orgIds)}
      ${deviceClause}
      AND ${sqlIdsCondition(sql`d.org_id`, scope.orgIds)}
      ${siteClause}
      AND d.is_ephemeral = false
      AND dm.timestamp >= ${range.from.toISOString()}::timestamp
      AND dm.timestamp < ${range.to.toISOString()}::timestamp
    GROUP BY day
    ORDER BY day
  `)];
}
