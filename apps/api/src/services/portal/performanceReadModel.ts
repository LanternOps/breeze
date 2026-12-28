import { and, eq } from 'drizzle-orm';
import { db } from '../../db';
import { devices } from '../../db/schema';
import {
  interfaceHistory,
  portalDailyNetworkVolume,
  portalRollupSeries,
  type InterfaceHistoryRow,
  type PortalRollupRow,
  type PortalVolumeRow,
  type TenantScope,
} from '../metricsStore';
import { dateFromSqlValue } from './sqlTimestamp';

export const PORTAL_PERFORMANCE_RANGES = ['24h', '7d', '30d'] as const;
export type PortalPerformanceRange = (typeof PORTAL_PERFORMANCE_RANGES)[number];

const RANGE_CONFIG = {
  '24h': { milliseconds: 24 * 60 * 60 * 1000, bucketSeconds: 300 },
  '7d': { milliseconds: 7 * 24 * 60 * 60 * 1000, bucketSeconds: 3600 },
  '30d': { milliseconds: 30 * 24 * 60 * 60 * 1000, bucketSeconds: 3600 },
} as const satisfies Record<PortalPerformanceRange, { milliseconds: number; bucketSeconds: 300 | 3600 }>;

const PERFORMANCE_METRICS = [
  ['cpu_percent', 'cpuPercent'],
  ['ram_percent', 'ramPercent'],
  ['ram_used_mb', 'ramUsedMb'],
  ['disk_percent', 'diskPercent'],
  ['disk_used_gb', 'diskUsedGb'],
  ['disk_read_bps', 'diskReadBps'],
  ['disk_write_bps', 'diskWriteBps'],
  ['bandwidth_in_bps', 'bandwidthInBps'],
  ['bandwidth_out_bps', 'bandwidthOutBps'],
] as const;

type MetricName = (typeof PERFORMANCE_METRICS)[number][0];
type MetricKey = (typeof PERFORMANCE_METRICS)[number][1];

function numberOrNull(value: number | string | null | undefined): number | null {
  if (value == null) return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function retentionDaysFromEnv(): number {
  const parsed = Number.parseInt(process.env.DEVICE_METRICS_RETENTION_DAYS ?? '', 10);
  const value = Number.isFinite(parsed) && parsed > 0 ? parsed : 30;
  return Math.min(365, Math.max(1, value));
}

export function performanceRange(range: PortalPerformanceRange, now: Date) {
  const config = RANGE_CONFIG[range];
  const requestedFrom = new Date(now.getTime() - config.milliseconds);
  const retentionDays = retentionDaysFromEnv();
  const retentionFrom = new Date(now.getTime() - retentionDays * 24 * 60 * 60 * 1000);
  const coveredFrom = retentionFrom > requestedFrom ? retentionFrom : requestedFrom;
  return {
    bucketSeconds: config.bucketSeconds,
    requestedFrom,
    coveredFrom,
    rawCoverage: {
      complete: retentionFrom <= requestedFrom,
      retentionDays,
      requestedFrom: requestedFrom.toISOString(),
      coveredFrom: coveredFrom.toISOString(),
    },
  };
}

const PERFORMANCE_METRIC_NAMES = PERFORMANCE_METRICS.map(([name]) => name);

/** The device-free portal reads cover the whole org; a device read narrows to it. */
const portalScope = (orgId: string, deviceId?: string): TenantScope => ({
  orgIds: [orgId],
  ...(deviceId ? { deviceIds: [deviceId] } : {}),
});

function rollups(orgId: string, range: PortalPerformanceRange, now: Date, deviceId?: string) {
  const cfg = performanceRange(range, now);
  return portalRollupSeries(portalScope(orgId, deviceId), { from: cfg.requestedFrom, to: now }, {
    bucketSeconds: cfg.bucketSeconds,
    metricNames: PERFORMANCE_METRIC_NAMES,
  });
}

function dailyNetworkVolume(orgId: string, range: PortalPerformanceRange, now: Date, deviceId?: string) {
  const cfg = performanceRange(range, now);
  return portalDailyNetworkVolume(portalScope(orgId, deviceId), { from: cfg.coveredFrom, to: now });
}

function deviceInterfaceSeries(orgId: string, deviceId: string, range: PortalPerformanceRange, now: Date) {
  const cfg = performanceRange(range, now);
  return interfaceHistory(portalScope(orgId), { from: cfg.coveredFrom, to: now }, deviceId, cfg.bucketSeconds);
}

function emptyMetricPoint() {
  return Object.fromEntries(PERFORMANCE_METRICS.map(([, key]) => [key, { average: null, maximum: null }])) as Record<
    MetricKey,
    { average: number | null; maximum: number | null }
  >;
}

function buildSeries(rows: PortalRollupRow[]) {
  const byBucket = new Map<string, ReturnType<typeof emptyMetricPoint>>();
  const keyByName = new Map<MetricName, MetricKey>(PERFORMANCE_METRICS);
  for (const row of rows) {
    const timestamp = dateFromSqlValue(row.bucket_start).toISOString();
    const metricKey = keyByName.get(row.metric_name as MetricName);
    if (!metricKey) continue;
    const metrics = byBucket.get(timestamp) ?? emptyMetricPoint();
    metrics[metricKey] = {
      average: numberOrNull(row.avg_value),
      maximum: numberOrNull(row.max_value),
    };
    byBucket.set(timestamp, metrics);
  }
  return [...byBucket.entries()].map(([timestamp, metrics]) => ({ timestamp, metrics }));
}

function buildVolumes(rows: PortalVolumeRow[]) {
  return rows.map((row) => ({
    day: dateFromSqlValue(row.day).toISOString(),
    networkInBytes: Number(row.network_in_bytes ?? 0),
    networkOutBytes: Number(row.network_out_bytes ?? 0),
  }));
}

function buildInterfaces(rows: InterfaceHistoryRow[]) {
  const byBucket = new Map<string, Array<{
    name: string;
    speed: number | null;
    inBytesPerSec: number | null;
    outBytesPerSec: number | null;
    inErrors: number | null;
    outErrors: number | null;
  }>>();
  for (const row of rows) {
    const timestamp = dateFromSqlValue(row.bucket_start).toISOString();
    const interfaces = byBucket.get(timestamp) ?? [];
    interfaces.push({
      name: row.name,
      speed: numberOrNull(row.speed),
      inBytesPerSec: numberOrNull(row.in_bytes_per_sec),
      outBytesPerSec: numberOrNull(row.out_bytes_per_sec),
      inErrors: numberOrNull(row.in_errors),
      outErrors: numberOrNull(row.out_errors),
    });
    byBucket.set(timestamp, interfaces);
  }
  return [...byBucket.entries()].map(([timestamp, interfaces]) => ({ timestamp, interfaces }));
}

export async function performanceOverview(orgId: string, range: PortalPerformanceRange, now: Date) {
  const cfg = performanceRange(range, now);
  const [rollupRows, volumeRows] = await Promise.all([
    rollups(orgId, range, now),
    dailyNetworkVolume(orgId, range, now),
  ]);
  const series = buildSeries(rollupRows);
  const networkVolume = buildVolumes(volumeRows);
  return {
    asOf: now.toISOString(),
    range,
    bucketSeconds: cfg.bucketSeconds,
    dataStatus: series.length > 0 || networkVolume.length > 0 ? ('ok' as const) : ('no_data' as const),
    rawCoverage: cfg.rawCoverage,
    series,
    networkVolume,
  };
}

export async function performanceDeviceSeries(
  orgId: string,
  deviceId: string,
  range: PortalPerformanceRange,
  now: Date,
) {
  const deviceRows = await db
    .select({
      id: devices.id,
      hostname: devices.hostname,
      displayName: devices.displayName,
      osType: devices.osType,
    })
    .from(devices)
    .where(and(eq(devices.id, deviceId), eq(devices.orgId, orgId), eq(devices.isEphemeral, false)))
    .limit(1);
  const device = deviceRows[0];
  if (!device) return null;

  const cfg = performanceRange(range, now);
  const [rollupRows, volumeRows, interfaceRows] = await Promise.all([
    rollups(orgId, range, now, deviceId),
    dailyNetworkVolume(orgId, range, now, deviceId),
    deviceInterfaceSeries(orgId, deviceId, range, now),
  ]);
  const series = buildSeries(rollupRows);
  const networkVolume = buildVolumes(volumeRows);
  const interfaces = buildInterfaces(interfaceRows);

  return {
    asOf: now.toISOString(),
    range,
    bucketSeconds: cfg.bucketSeconds,
    dataStatus: series.length > 0 || networkVolume.length > 0 || interfaces.length > 0 ? ('ok' as const) : ('no_data' as const),
    rawCoverage: cfg.rawCoverage,
    device,
    series,
    networkVolume,
    interfaces,
  };
}
