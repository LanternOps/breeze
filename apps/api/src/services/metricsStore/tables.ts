/**
 * The only list of physical metric table names (#14216).
 *
 * A leaf: no imports, so the boot sweep (`extensions/tenancyTripwire.ts`) can
 * read the planned names without loading the module. Nothing else outside this
 * directory imports it (`boundary.contract.test.ts`).
 */

/** Metric tables that exist today. */
export const CURRENT_METRIC_TABLES = ['metric_rollups', 'device_metrics', 'device_process_samples'] as const;

/** Metric tables a later release creates (names may change only before they ship). */
export const PLANNED_METRIC_TABLES = [
  'device_rollups_5m',
  'device_rollups_1h',
  'device_rollups_1d',
  // Created only if device and process series end up in separate tables.
  'process_rollups_5m',
  'device_metrics_v2',
  'device_process_samples_v2',
] as const;

/** Bookkeeping tables a later release creates beside the metric tables. */
export const PLANNED_METRIC_STATE_TABLES = ['metric_rollup_wide_coverage', 'metric_storage_state'] as const;

export type MetricTable = (typeof CURRENT_METRIC_TABLES)[number] | (typeof PLANNED_METRIC_TABLES)[number];

/**
 * Logical source names: values of `metric_rollups.source_table` and of the
 * anomaly tables' `source_table`, held by CHECK constraints. Two of them equal
 * a table name today, but they name where a series came from, not where it is
 * stored: they stay the same when the physical tables change.
 */
export const METRIC_SOURCES = ['device_metrics', 'device_process_samples', 'snmp_metrics'] as const;
export type MetricSource = (typeof METRIC_SOURCES)[number];

/** The sources an outcome probe can ask about (`telemetryFreshness`). */
export type TelemetrySource = Exclude<MetricSource, 'snmp_metrics'>;

const DEVICE_TELEMETRY_COLUMNS = [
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
export type DeviceTelemetryColumn = (typeof DEVICE_TELEMETRY_COLUMNS)[number];

/** The only columns such a probe may name: they become identifiers in its SQL. */
export const TELEMETRY_PROBE_COLUMNS: Readonly<Record<TelemetrySource, ReadonlySet<string>>> = {
  device_metrics: new Set<string>(DEVICE_TELEMETRY_COLUMNS),
  device_process_samples: new Set(['top_processes']),
};
