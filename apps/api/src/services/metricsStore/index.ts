/**
 * metricsStore: the one place that names a metric table (#14216).
 *
 * Callers outside this directory import from here. Files that still name
 * `metric_rollups`, `device_metrics` or `device_process_samples` themselves are
 * frozen in `boundary.contract.test.ts`; the list only shrinks.
 *
 * Today the module holds the shared types and the two storage metrics. The
 * interfaces below declare the functions it will export. They are types only,
 * so nothing here can be called before it works; the wave that moves the first
 * caller of a function adds its body, its result type and its export.
 */
import type { Grain, TenantScope, TimeRange } from './types';

export type { Grain, TenantScope, TimeRange } from './types';
export { recordMetricRowsWritten, startMetricStorageSampler, stopMetricStorageSampler } from './storageMetrics';

// Rollup readers, their raw fallbacks and the rollup writer (W2a-2).
export { inclusiveEnd, intersectDeviceIds, openEndedTo, scopeOrgIds } from './read/scope';
export {
  analysisRollups,
  dailyDiskRollups,
  dailyRollupAverage,
  dailyRollupAverages,
  deviceChartRollups,
  fleetRollupsByDevice,
  isRollupAggregation,
  METRIC_READ_SOURCE,
  portalRollupSeries,
  rcaRollupEvidence,
  rollupSeries,
} from './read/rollups';
export type {
  AnalysisRollupPoint,
  DeviceMetricBucket,
  FleetDeviceRow,
  FleetSummaryRow,
  MetricRollupRow,
  PortalRollupRow,
  RollupAggregation,
} from './read/rollups';
export {
  deviceChartRawBuckets,
  portalDailyNetworkVolume,
  rawDailyAverage,
  rawDailyCpuRam,
  rawSeries,
  recentRawSamples,
} from './read/raw';
export type { DateTruncUnit, PortalVolumeRow, RawAggregation, RawDeviceMetricRow, RawMetricField } from './read/raw';
export { interfaceHistory } from './read/interfaceHistory';
export type { InterfaceHistoryRow } from './read/interfaceHistory';
export { writeRollups } from './write/rollups';
export type { MetricRollupResult, WriteRollupsOptions } from './write/rollups';

/** Planned writers. */
export interface MetricsStoreWrites {
  /** One heartbeat's device sample. */
  recordSample(sample: unknown): Promise<void>;
  /** One top-processes sample. */
  recordProcessSample(sample: unknown): Promise<void>;
}

/** Planned readers. Every one takes a tenant scope, and a window or an instant that bounds it. */
export interface MetricsStoreReads {
  /** Each device's newest sample no older than `lookbackMs`. */
  latest(
    scope: TenantScope,
    deviceIds: readonly string[],
    metrics: readonly string[],
    options: { lookbackMs: number },
  ): Promise<unknown>;
  series(scope: TenantScope, range: TimeRange, grain: Grain, metrics: readonly string[]): Promise<unknown>;
  fleetAggregate(scope: TenantScope, range: TimeRange, grain: Grain, metrics: readonly string[]): Promise<unknown>;
  /** The newest process sample at or before `at`, bounded below by process-sample retention. */
  processSnapshot(scope: TenantScope, deviceId: string, at: Date): Promise<unknown>;
  telemetryFreshness(scope: TenantScope, range: TimeRange): Promise<unknown>;
}
