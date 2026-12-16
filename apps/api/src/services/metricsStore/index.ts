/**
 * metricsStore: the one place that names a metric table (#14216).
 *
 * Callers outside this directory import from here. Files that still name
 * `metric_rollups`, `device_metrics` or `device_process_samples` themselves are
 * frozen in `boundary.contract.test.ts`; the list only shrinks.
 *
 * The interfaces below declare the functions it will export. They are types only,
 * so nothing here can be called before it works; the wave that moves the first
 * caller of a function adds its body, its result type and its export.
 */
import type { Grain, TenantScope, TimeRange } from './types';

export type { Grain, TenantScope, TimeRange } from './types';
export { recordMetricRowsWritten, startMetricStorageSampler, stopMetricStorageSampler } from './storageMetrics';
export { isSampleColumn, latest, latestSampleSelect, recentSamples } from './read/latest';
export type { DeviceSample } from './read/latest';
export { hasProcessSample, processSampleTimes, processSnapshot } from './read/processSnapshot';
export { sampleAverages, sampleSummaryByDevice } from './read/sampleSummary';
export { closedRange, deviceSampleWindow, lookback, reportRange } from './read/window';

/** Planned writers. */
export interface MetricsStoreWrites {
  /** One heartbeat's device sample. */
  recordSample(sample: unknown): Promise<void>;
  /** One top-processes sample. */
  recordProcessSample(sample: unknown): Promise<void>;
  /** The rollup pass for one org over one window. */
  writeRollups(orgId: string, range: TimeRange): Promise<unknown>;
}

/** Planned readers. Every one takes a tenant scope, and a window or an instant that bounds it. */
export interface MetricsStoreReads {
  series(scope: TenantScope, range: TimeRange, grain: Grain, metrics: readonly string[]): Promise<unknown>;
  fleetAggregate(scope: TenantScope, range: TimeRange, grain: Grain, metrics: readonly string[]): Promise<unknown>;
  interfaceHistory(scope: TenantScope, range: TimeRange, deviceId: string): Promise<unknown>;
  telemetryFreshness(scope: TenantScope, range: TimeRange): Promise<unknown>;
}
