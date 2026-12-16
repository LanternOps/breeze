/**
 * Readers of the device metric rollups (#14216 W2a-2).
 *
 * Moved from their callers with the SQL unchanged, except that the tenant
 * scope arrives as a `TenantScope` and both time bounds are required. Each
 * reader runs on the ambient `db`, inside the caller's DB access context.
 */
import { and, asc, desc, eq, gte, inArray, lt, sql, type SQL } from 'drizzle-orm';
import { neverAutoPrepare } from '../../../db/autoPrepare';
import { db } from '../../../db';
import { devices, metricRollups } from '../../../db/schema';
import type { TenantScope, TimeRange } from '../types';
import { assertTenantScope, scopeConditions, sqlIdsCondition } from './scope';

/** The `source_table` of a device series (a logical source name, not a table). */
const DEVICE_SOURCE = 'device_metrics';

/**
 * Labels some responses carry to say where a series came from. They are part
 * of those responses, so they stay the same when the physical tables change.
 */
export const METRIC_READ_SOURCE = { rollups: 'metric_rollups', raw: 'device_metrics' } as const;

/** One stored rollup row. */
export type MetricRollupRow = typeof metricRollups.$inferSelect;

/** One time bucket of the device metrics chart (`GET /devices/:id/metrics`). */
export type DeviceMetricBucket = {
  bucket: Date;
  avgCpuPercent: number;
  avgRamPercent: number;
  avgRamUsedMb: number;
  avgDiskPercent: number;
  avgDiskUsedGb: number;
  diskActivityAvailable: boolean;
  totalDiskReadBytes: bigint;
  totalDiskWriteBytes: bigint;
  avgDiskReadBps: number;
  avgDiskWriteBps: number;
  totalDiskReadOps: bigint;
  totalDiskWriteOps: bigint;
  totalNetworkIn: bigint;
  totalNetworkOut: bigint;
  avgBandwidthIn: number;
  avgBandwidthOut: number;
  avgProcessCount: number;
};

const rollupScope = (scope: TenantScope, deviceId = metricRollups.deviceId) =>
  scopeConditions(scope, { orgId: metricRollups.orgId, deviceId });

const inRange = (range: TimeRange): SQL[] => [
  gte(metricRollups.bucketStart, range.from),
  lt(metricRollups.bucketStart, range.to),
];

const weightedAvg = () =>
  sql<number>`sum(${metricRollups.avgValue} * ${metricRollups.sampleCount}) / nullif(sum(${metricRollups.sampleCount}), 0)`;

// ---------------------------------------------------------------------------
// GET /devices/:id/metrics
// ---------------------------------------------------------------------------

const DEVICE_CHART_METRICS = [
  'cpu_percent',
  'ram_percent',
  'ram_used_mb',
  'disk_percent',
  'disk_used_gb',
  'disk_read_bps',
  'disk_write_bps',
  'bandwidth_in_bps',
  'bandwidth_out_bps',
  'process_count',
] as const;

function chartWeightedAvg(metricName: (typeof DEVICE_CHART_METRICS)[number]) {
  return sql<number>`
    sum(${metricRollups.avgValue} * ${metricRollups.sampleCount})
      filter (where ${metricRollups.metricName} = ${metricName})
    / nullif(
      sum(${metricRollups.sampleCount})
        filter (where ${metricRollups.metricName} = ${metricName}),
      0
    )
  `;
}

/** One row per hourly or daily bucket with every chart series, oldest first. */
export async function deviceChartRollups(
  scope: TenantScope,
  range: TimeRange,
  bucketSeconds: 3600 | 86400,
): Promise<DeviceMetricBucket[]> {
  // #13913: never automatically prepared. metric_rollups is partitioned by
  // month and bucket width, and a generic plan loses plan-time pruning.
  return neverAutoPrepare(db
    .select({
      bucket: metricRollups.bucketStart,
      avgCpuPercent: chartWeightedAvg('cpu_percent'),
      avgRamPercent: chartWeightedAvg('ram_percent'),
      avgRamUsedMb: chartWeightedAvg('ram_used_mb'),
      avgDiskPercent: chartWeightedAvg('disk_percent'),
      avgDiskUsedGb: chartWeightedAvg('disk_used_gb'),
      diskActivityAvailable: sql<boolean>`
        coalesce(
          sum(${metricRollups.sampleCount})
            filter (where ${metricRollups.metricName} in ('disk_read_bps', 'disk_write_bps')),
          0
        ) > 0
      `,
      totalDiskReadBytes: sql<bigint>`0::bigint`,
      totalDiskWriteBytes: sql<bigint>`0::bigint`,
      avgDiskReadBps: chartWeightedAvg('disk_read_bps'),
      avgDiskWriteBps: chartWeightedAvg('disk_write_bps'),
      totalDiskReadOps: sql<bigint>`0::bigint`,
      totalDiskWriteOps: sql<bigint>`0::bigint`,
      totalNetworkIn: sql<bigint>`0::bigint`,
      totalNetworkOut: sql<bigint>`0::bigint`,
      avgBandwidthIn: chartWeightedAvg('bandwidth_in_bps'),
      avgBandwidthOut: chartWeightedAvg('bandwidth_out_bps'),
      avgProcessCount: chartWeightedAvg('process_count'),
    })
    .from(metricRollups)
    .where(
      and(
        ...rollupScope(scope),
        eq(metricRollups.sourceTable, DEVICE_SOURCE),
        eq(metricRollups.bucketSeconds, bucketSeconds),
        inArray(metricRollups.metricName, [...DEVICE_CHART_METRICS]),
        sql`${metricRollups.sampleCount} > 0`,
        ...inRange(range),
      )
    )
    .groupBy(metricRollups.bucketStart)
    .orderBy(asc(metricRollups.bucketStart)));
}

// ---------------------------------------------------------------------------
// POST /analytics/query
// ---------------------------------------------------------------------------

export type RollupAggregation = 'avg' | 'min' | 'max' | 'count';

/** The aggregations a rollup can answer; the others need raw samples. */
export function isRollupAggregation(aggregation: string): aggregation is RollupAggregation {
  return aggregation === 'avg' || aggregation === 'min' || aggregation === 'max' || aggregation === 'count';
}

function rollupAggregationSql(aggregation: RollupAggregation) {
  switch (aggregation) {
    case 'avg':
      return weightedAvg();
    case 'min':
      return sql<number>`min(${metricRollups.minValue})`;
    case 'max':
      return sql<number>`max(${metricRollups.maxValue})`;
    case 'count':
      return sql<number>`sum(${metricRollups.sampleCount})`;
  }
}

/** One aggregated value per bucket of one series across the scope's devices, oldest first. */
export async function rollupSeries(
  scope: TenantScope,
  range: TimeRange,
  options: { bucketSeconds: number; metricName: string; aggregation: RollupAggregation },
): Promise<Array<{ bucket: Date | string; value: number | null }>> {
  return db
    .select({
      bucket: metricRollups.bucketStart,
      value: rollupAggregationSql(options.aggregation),
    })
    .from(metricRollups)
    .where(
      and(
        ...rollupScope(scope),
        eq(metricRollups.sourceTable, DEVICE_SOURCE),
        eq(metricRollups.bucketSeconds, options.bucketSeconds),
        eq(metricRollups.metricName, options.metricName),
        sql`${metricRollups.sampleCount} > 0`,
        ...inRange(range),
      )
    )
    .groupBy(metricRollups.bucketStart)
    .orderBy(metricRollups.bucketStart);
}

// ---------------------------------------------------------------------------
// Capacity (GET /analytics/capacity, the AI capacity fallback) and trends (GET /metrics/trends)
// ---------------------------------------------------------------------------

const dailyAverageConditions = (scope: TenantScope, range: TimeRange): SQL[] => [
  eq(metricRollups.sourceTable, DEVICE_SOURCE),
  eq(metricRollups.bucketSeconds, 86400),
  ...inRange(range),
  sql`${metricRollups.sampleCount} > 0`,
  sql`${metricRollups.avgValue} IS NOT NULL`,
  ...rollupScope(scope),
];

/** The sample-weighted daily average of one series across the scope's devices, oldest first. */
export async function dailyRollupAverage(
  scope: TenantScope,
  range: TimeRange,
  metricName: string,
): Promise<Array<{ timestamp: Date; value: number }>> {
  return db
    .select({
      timestamp: metricRollups.bucketStart,
      value: weightedAvg(),
    })
    .from(metricRollups)
    .where(and(...dailyAverageConditions(scope, range), eq(metricRollups.metricName, metricName)))
    .groupBy(metricRollups.bucketStart)
    .orderBy(metricRollups.bucketStart);
}

/** The same per series for several series, oldest bucket first. */
export async function dailyRollupAverages(
  scope: TenantScope,
  range: TimeRange,
  metricNames: readonly string[],
): Promise<Array<{ bucket: Date; metricName: string; value: number }>> {
  return db
    .select({
      bucket: metricRollups.bucketStart,
      metricName: metricRollups.metricName,
      value: weightedAvg(),
    })
    .from(metricRollups)
    .where(and(...dailyAverageConditions(scope, range), inArray(metricRollups.metricName, [...metricNames])))
    .groupBy(metricRollups.bucketStart, metricRollups.metricName)
    .orderBy(metricRollups.bucketStart);
}

// ---------------------------------------------------------------------------
// AI analyze_metrics (hourly / daily)
// ---------------------------------------------------------------------------

const ANALYSIS_METRICS = ['cpu_percent', 'ram_percent', 'ram_used_mb', 'disk_percent', 'disk_used_gb'] as const;

export type AnalysisRollupPoint = {
  timestamp: Date;
  cpuPercent: number;
  ramPercent: number;
  ramUsedMb: number;
  diskPercent: number;
  diskUsedGb: number;
  sampleCount: number;
};

function analysisWeightedAvg(metricName: (typeof ANALYSIS_METRICS)[number]) {
  return sql<number>`
    coalesce(
      sum(${metricRollups.avgValue} * ${metricRollups.sampleCount})
        filter (where ${metricRollups.metricName} = ${metricName})
      / nullif(
        sum(${metricRollups.sampleCount})
          filter (where ${metricRollups.metricName} = ${metricName}),
        0
      ),
      0
    )
  `;
}

/** Newest first, at most `limit` buckets. */
export async function analysisRollups(
  scope: TenantScope,
  range: TimeRange,
  options: { bucketSeconds: 3600 | 86400; limit: number },
): Promise<AnalysisRollupPoint[]> {
  return db
    .select({
      timestamp: metricRollups.bucketStart,
      cpuPercent: analysisWeightedAvg('cpu_percent'),
      ramPercent: analysisWeightedAvg('ram_percent'),
      ramUsedMb: analysisWeightedAvg('ram_used_mb'),
      diskPercent: analysisWeightedAvg('disk_percent'),
      diskUsedGb: analysisWeightedAvg('disk_used_gb'),
      sampleCount: sql<number>`
        greatest(
          coalesce(max(${metricRollups.sampleCount}) filter (where ${metricRollups.metricName} = 'cpu_percent'), 0),
          coalesce(max(${metricRollups.sampleCount}) filter (where ${metricRollups.metricName} = 'ram_percent'), 0),
          coalesce(max(${metricRollups.sampleCount}) filter (where ${metricRollups.metricName} = 'disk_percent'), 0)
        )
      `,
    })
    .from(metricRollups)
    .where(
      and(
        ...rollupScope(scope),
        eq(metricRollups.sourceTable, DEVICE_SOURCE),
        eq(metricRollups.bucketSeconds, options.bucketSeconds),
        inArray(metricRollups.metricName, [...ANALYSIS_METRICS]),
        sql`${metricRollups.sampleCount} > 0`,
        ...inRange(range),
      )
    )
    .groupBy(metricRollups.bucketStart)
    .orderBy(desc(metricRollups.bucketStart))
    .limit(options.limit);
}

// ---------------------------------------------------------------------------
// AI analyze_fleet_metrics
// ---------------------------------------------------------------------------

export type FleetDeviceRow = {
  deviceId: string;
  hostname: string;
  weightedAvgSum: number | string | null;
  totalSamples: number | string | null;
  maxValue: number | string | null;
  peakP95: number | string | null;
};

export type FleetSummaryRow = {
  deviceCount: number | string;
  weightedAvgSum: number | string | null;
  totalSamples: number | string | null;
  maxValue: number | string | null;
  avgPeakP95: number | string | null;
};

/**
 * One series folded per device in Postgres: the `topN` devices by peak bucket
 * p95, and a summary over every device in scope. Site and device restrictions
 * apply to the joined device.
 */
export async function fleetRollupsByDevice(
  scope: TenantScope,
  range: TimeRange,
  options: { metricName: string; bucketSeconds: number; topN: number },
): Promise<{ topRows: FleetDeviceRow[]; fleetRow: FleetSummaryRow | undefined }> {
  const conditions: SQL[] = [
    eq(metricRollups.metricName, options.metricName),
    eq(metricRollups.sourceTable, DEVICE_SOURCE),
    eq(metricRollups.bucketSeconds, options.bucketSeconds),
    ...inRange(range),
    sql`${metricRollups.sampleCount} > 0`,
    ...scopeConditions(scope, { orgId: metricRollups.orgId, deviceId: devices.id, siteId: devices.siteId }),
  ];

  // The GROUP BY returns one row per device, and the ORDER BY / LIMIT keep the
  // ranked page in the database.
  const perDeviceSubquery = db
    .select({
      deviceId: metricRollups.deviceId,
      hostname: devices.hostname,
      // Sample-count-weighted numerator; the caller divides by totalSamples.
      weightedAvgSum: sql<number | string | null>`SUM(${metricRollups.avgValue} * ${metricRollups.sampleCount})`.as('weighted_avg_sum'),
      totalSamples: sql<number | string | null>`SUM(${metricRollups.sampleCount})`.as('total_samples'),
      maxValue: sql<number | string | null>`MAX(${metricRollups.maxValue})`.as('max_value'),
      // Each device's PEAK per-bucket p95: a MAX, not a re-aggregated percentile.
      peakP95: sql<number | string | null>`MAX(${metricRollups.p95Value})`.as('peak_p95'),
    })
    .from(metricRollups)
    .innerJoin(devices, eq(metricRollups.deviceId, devices.id))
    .where(and(...conditions))
    .groupBy(metricRollups.deviceId, devices.hostname)
    .as('per_device');

  const topRows = await db
    .select()
    .from(perDeviceSubquery)
    // NULLS LAST: under DESC Postgres sorts NULL first, so a device with no
    // p95 would otherwise head the list.
    .orderBy(sql`${perDeviceSubquery.peakP95} DESC NULLS LAST`)
    .limit(options.topN);

  // Over EVERY device in scope, not just the page, from the same grouped rows.
  const [fleetRow] = await db
    .select({
      deviceCount: sql<number | string>`COUNT(*)`,
      weightedAvgSum: sql<number | string | null>`SUM(${perDeviceSubquery.weightedAvgSum})`,
      totalSamples: sql<number | string | null>`SUM(${perDeviceSubquery.totalSamples})`,
      maxValue: sql<number | string | null>`MAX(${perDeviceSubquery.maxValue})`,
      // AVG of the per-device peaks: an approximation, not a fleet percentile.
      avgPeakP95: sql<number | string | null>`AVG(${perDeviceSubquery.peakP95})`,
    })
    .from(perDeviceSubquery);

  return { topRows: topRows as FleetDeviceRow[], fleetRow };
}

// ---------------------------------------------------------------------------
// Alert root-cause evidence
// ---------------------------------------------------------------------------

/** The newest five-minute CPU, RAM and disk rollups of the scope's devices, newest first. */
export async function rcaRollupEvidence(
  scope: TenantScope,
  range: TimeRange,
  limit: number,
): Promise<MetricRollupRow[]> {
  return db
    .select()
    .from(metricRollups)
    .where(and(
      ...rollupScope(scope),
      eq(metricRollups.sourceTable, DEVICE_SOURCE),
      eq(metricRollups.bucketSeconds, 300),
      inArray(metricRollups.metricName, ['cpu_percent', 'ram_percent', 'disk_percent']),
      ...inRange(range),
    ))
    .orderBy(desc(metricRollups.bucketStart))
    .limit(limit);
}

// ---------------------------------------------------------------------------
// Disk space over time: legacy system-drive days
// ---------------------------------------------------------------------------

const utcDay = (date: Date): string => date.toISOString().slice(0, 10);

/**
 * Per UTC day, the daily `disk_used_gb` and `disk_percent` averages, ascending.
 * `range` is whole UTC days: the bounds are compared as dates, so the day
 * strings never pass through a JavaScript Date.
 */
export async function dailyDiskRollups(
  scope: TenantScope,
  range: TimeRange,
): Promise<Array<{ day: string; usedGb: unknown; percent: unknown }>> {
  // bucket_start is `timestamp` without zone; to_char keeps the day out of any JavaScript Date.
  const dayExpr = sql<string>`to_char(${metricRollups.bucketStart}, 'YYYY-MM-DD')`;
  return db
    .select({
      day: dayExpr,
      usedGb: sql<unknown>`max(${metricRollups.avgValue}) filter (where ${metricRollups.metricName} = 'disk_used_gb')`,
      percent: sql<unknown>`max(${metricRollups.avgValue}) filter (where ${metricRollups.metricName} = 'disk_percent')`,
    })
    .from(metricRollups)
    .where(and(
      ...rollupScope(scope),
      eq(metricRollups.sourceTable, DEVICE_SOURCE),
      eq(metricRollups.metricType, 'disk'),
      eq(metricRollups.bucketSeconds, 86400),
      inArray(metricRollups.metricName, ['disk_used_gb', 'disk_percent']),
      sql`${metricRollups.sampleCount} > 0`,
      sql`${metricRollups.avgValue} is not null`,
      gte(metricRollups.bucketStart, sql`${utcDay(range.from)}::date`),
      lt(metricRollups.bucketStart, sql`${utcDay(range.to)}::date`),
    ))
    .groupBy(dayExpr)
    .orderBy(dayExpr);
}

// ---------------------------------------------------------------------------
// Customer portal performance
// ---------------------------------------------------------------------------

export type PortalRollupRow = {
  bucket_start: Date | string;
  metric_name: string;
  avg_value: number | string | null;
  max_value: number | string | null;
};

/**
 * Per bucket and series, the weighted average and the maximum across the
 * scope's non-ephemeral devices, ascending.
 */
export async function portalRollupSeries(
  scope: TenantScope,
  range: TimeRange,
  options: { bucketSeconds: 300 | 3600; metricNames: readonly string[] },
): Promise<PortalRollupRow[]> {
  assertTenantScope(scope);
  const bucket = sql.raw(String(options.bucketSeconds));
  const deviceClause = scope.deviceIds ? sql`AND ${sqlIdsCondition(sql`mr.device_id`, scope.deviceIds)}` : sql``;
  const siteClause = scope.siteIds ? sql`AND ${sqlIdsCondition(sql`d.site_id`, scope.siteIds)}` : sql``;
  const metricNames = sql.join(options.metricNames.map((name) => sql`${name}`), sql`, `);
  return [...await db.execute<PortalRollupRow>(sql`
    SELECT
      mr.bucket_start,
      mr.metric_name,
      (
        sum(mr.avg_value * mr.sample_count)
        / nullif(sum(mr.sample_count), 0)
      )::double precision AS avg_value,
      max(mr.max_value)::double precision AS max_value
    FROM metric_rollups mr
    INNER JOIN devices d ON d.id = mr.device_id AND d.org_id = mr.org_id
    WHERE ${sqlIdsCondition(sql`mr.org_id`, scope.orgIds)}
      ${deviceClause}
      AND ${sqlIdsCondition(sql`d.org_id`, scope.orgIds)}
      ${siteClause}
      AND d.is_ephemeral = false
      AND mr.source_table = 'device_metrics'
      AND mr.bucket_seconds = ${bucket}
      AND mr.metric_name IN (${metricNames})
      AND mr.sample_count > 0
      AND mr.bucket_start >= ${range.from.toISOString()}::timestamp
      AND mr.bucket_start < ${range.to.toISOString()}::timestamp
    GROUP BY mr.bucket_start, mr.metric_name
    ORDER BY mr.bucket_start, mr.metric_name
  `)];
}
