/**
 * Top-process samples of one device (#14219), never older than process-sample
 * retention.
 */
import { and, asc, desc, eq, gte, lt, lte } from 'drizzle-orm';

import { db } from '../../../db';
import { deviceProcessSamples } from '../../../db/schema';
import type { TimeRange } from '../types';
import { processSampleWindow } from './window';

/** One device the caller has already resolved and may read. */
export interface SampledDevice {
  deviceId: string;
  orgId: string;
}

export type ProcessSnapshot = Pick<
  typeof deviceProcessSamples.$inferSelect,
  'timestamp' | 'agentTimestamp' | 'topProcesses'
>;

const ofDevice = ({ deviceId, orgId }: SampledDevice) =>
  and(eq(deviceProcessSamples.deviceId, deviceId), eq(deviceProcessSamples.orgId, orgId));

/** The newest sample at or before `at`, or null. */
export async function processSnapshot(device: SampledDevice, at: Date): Promise<ProcessSnapshot | null> {
  const [sample] = await db
    .select({
      timestamp: deviceProcessSamples.timestamp,
      agentTimestamp: deviceProcessSamples.agentTimestamp,
      topProcesses: deviceProcessSamples.topProcesses,
    })
    .from(deviceProcessSamples)
    .where(and(
      ofDevice(device),
      gte(deviceProcessSamples.timestamp, processSampleWindow().from),
      lte(deviceProcessSamples.timestamp, at),
    ))
    .orderBy(desc(deviceProcessSamples.timestamp))
    .limit(1);
  return sample ?? null;
}

/** Whether retention holds any sample: tells "never recorded" from "none at or before that time" (#1722). */
export async function hasProcessSample(device: SampledDevice): Promise<boolean> {
  const window = processSampleWindow();
  const [any] = await db
    .select({ timestamp: deviceProcessSamples.timestamp })
    .from(deviceProcessSamples)
    .where(and(
      ofDevice(device),
      gte(deviceProcessSamples.timestamp, window.from),
      lt(deviceProcessSamples.timestamp, window.to),
    ))
    .limit(1);
  return Boolean(any);
}

/** When the device was sampled inside `range`, oldest first. */
export async function processSampleTimes(device: SampledDevice, range: TimeRange): Promise<Date[]> {
  const rows = await db
    .select({ timestamp: deviceProcessSamples.timestamp })
    .from(deviceProcessSamples)
    .where(and(
      ofDevice(device),
      gte(deviceProcessSamples.timestamp, range.from),
      lt(deviceProcessSamples.timestamp, range.to),
    ))
    .orderBy(asc(deviceProcessSamples.timestamp));
  return rows.map((row) => row.timestamp);
}
