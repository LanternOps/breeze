/**
 * The raw sample writers (#14216 W04).
 *
 * Both run in the caller's DB access context and let a failed insert reach it:
 * the heartbeat's sample belongs to the beat's transaction. Each returns what
 * it wrote, for the caller to pass to `recordMetricRowsWritten` once that
 * transaction has committed.
 */
import { db } from '../../../db';
import { deviceMetrics, deviceProcessSamples } from '../../../db/schema';
import type { MetricTable } from '../tables';

/** One heartbeat's device sample. */
export type DeviceSample = typeof deviceMetrics.$inferInsert;
/** One top-processes sample. */
export type ProcessSample = typeof deviceProcessSamples.$inferInsert;

export interface MetricWrite {
  table: MetricTable;
  rows: number;
}

export async function recordSample(sample: DeviceSample): Promise<MetricWrite> {
  await db.insert(deviceMetrics).values(sample);
  return { table: 'device_metrics', rows: 1 };
}

export async function recordProcessSample(sample: ProcessSample): Promise<MetricWrite> {
  await db.insert(deviceProcessSamples).values(sample);
  return { table: 'device_process_samples', rows: 1 };
}
