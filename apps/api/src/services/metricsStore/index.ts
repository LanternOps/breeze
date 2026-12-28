/**
 * metricsStore: the one place that names a metric table (#14216).
 *
 * Callers outside this directory import from here. Files that still name
 * `metric_rollups`, `device_metrics` or `device_process_samples` themselves are
 * frozen in `boundary.contract.test.ts`; the list only shrinks.
 *
 * The interfaces below declare the functions still to come. They are types
 * only, so nothing here can be called before it works; the wave that moves the
 * first caller of a function adds its body, its result type and its export, and
 * takes it off the list.
 */
import type { Grain, TenantScope, TimeRange } from './types';

export type { Grain, TenantScope, TimeRange } from './types';
export type { DeviceTelemetryColumn, TelemetrySource } from './tables';
export { recordMetricRowsWritten, startMetricStorageSampler, stopMetricStorageSampler } from './storageMetrics';
export { isSampleColumn, latest, latestSampleSelect, recentSamples } from './read/latest';
export type { DeviceSample } from './read/latest';
export { hasProcessSample, processSampleTimes, processSnapshot } from './read/processSnapshot';
export { sampleAverages, sampleSummaryByDevice } from './read/sampleSummary';
export { closedRange, deviceSampleWindow, lookback, reportRange } from './read/window';
export { recordProcessSample, recordSample, type MetricWrite, type ProcessSample } from './write/raw';
export { processSnapshotNearest } from './read/processSnapshotNearest';
export { exportSamplesPage } from './read/rawExport';
export { telemetryFreshness } from './read/telemetryFreshness';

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

/** Planned readers. Every one takes a tenant scope, and a window or an instant that bounds it. */
export interface MetricsStoreReads {
  series(scope: TenantScope, range: TimeRange, grain: Grain, metrics: readonly string[]): Promise<unknown>;
  fleetAggregate(scope: TenantScope, range: TimeRange, grain: Grain, metrics: readonly string[]): Promise<unknown>;
}
