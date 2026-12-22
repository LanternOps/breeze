/**
 * Averages and peaks of raw samples over a report's range (#14219). The scope's
 * organizations, sites and devices are applied before anything is aggregated.
 */
import { and, eq, gte, inArray, lt, sql, type SQL } from 'drizzle-orm';

import { db } from '../../../db';
import { deviceMetrics, devices } from '../../../db/schema';
import type { TenantScope, TimeRange } from '../types';

function samplesIn(scope: TenantScope, range: TimeRange): SQL | undefined {
  return and(
    inArray(deviceMetrics.orgId, [...scope.orgIds]),
    scope.deviceIds && inArray(deviceMetrics.deviceId, [...scope.deviceIds]),
    scope.siteIds && sql`EXISTS (SELECT 1 FROM ${devices}
      WHERE ${devices.id} = ${deviceMetrics.deviceId} AND ${inArray(devices.siteId, [...scope.siteIds])})`,
    gte(deviceMetrics.timestamp, range.from),
    lt(deviceMetrics.timestamp, range.to),
  );
}

export interface SampleAverages {
  avgCpu: number | null;
  avgRam: number | null;
  avgDisk: number | null;
}

/** The average of every sample in scope; null for each when there is none. */
export async function sampleAverages(scope: TenantScope, range: TimeRange): Promise<SampleAverages> {
  const [row] = await db
    .select({
      avgCpu: sql<number | null>`avg(${deviceMetrics.cpuPercent})`,
      avgRam: sql<number | null>`avg(${deviceMetrics.ramPercent})`,
      avgDisk: sql<number | null>`avg(${deviceMetrics.diskPercent})`,
    })
    .from(deviceMetrics)
    .where(samplesIn(scope, range));
  return row ?? { avgCpu: null, avgRam: null, avgDisk: null };
}

/** Average and peak per device, by hostname; a device with no sample in the range has no row. */
export async function sampleSummaryByDevice(scope: TenantScope, range: TimeRange) {
  return db
    .select({
      deviceId: deviceMetrics.deviceId,
      hostname: devices.hostname,
      avgCpu: sql<number>`avg(${deviceMetrics.cpuPercent})`,
      maxCpu: sql<number>`max(${deviceMetrics.cpuPercent})`,
      avgRam: sql<number>`avg(${deviceMetrics.ramPercent})`,
      maxRam: sql<number>`max(${deviceMetrics.ramPercent})`,
      avgDisk: sql<number>`avg(${deviceMetrics.diskPercent})`,
      maxDisk: sql<number>`max(${deviceMetrics.diskPercent})`,
    })
    .from(deviceMetrics)
    .innerJoin(devices, eq(deviceMetrics.deviceId, devices.id))
    .where(samplesIn(scope, range))
    .groupBy(deviceMetrics.deviceId, devices.hostname)
    .orderBy(devices.hostname);
}
