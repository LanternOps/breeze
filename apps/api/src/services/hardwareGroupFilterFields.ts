/**
 * The `device_hardware` columns a dynamic group rule can read, each as the
 * filter field `hardware.<column>` (services/filterFieldCatalog.ts). The
 * hardware report writes all of them. `hardware.health` is not here: it is read
 * from `device_hardware_health`, whose ingest requests its own re-evaluation.
 *
 * Kept dependency-free so it can be tested without the route or the queue.
 */
export const HARDWARE_GROUP_FILTER_COLUMNS = [
  'manufacturer',
  'model',
  'serialNumber',
  'cpuModel',
  'cpuCores',
  'ramTotalMb',
  'diskTotalGb',
  'gpuModel',
] as const;

export type HardwareGroupFilterColumn = typeof HARDWARE_GROUP_FILTER_COLUMNS[number];

type HardwareFilterValues = Partial<Record<HardwareGroupFilterColumn, string | number | null | undefined>>;

/**
 * The `hardware.*` filter fields whose reported value differs from the stored
 * one (#13916). A column the report leaves out is not written by the upsert,
 * so it is not a change. With no stored row (`stored` null or undefined), every
 * reported filterable column counts as changed: a group can now match it.
 */
export function changedHardwareFilterFields(
  stored: HardwareFilterValues | null | undefined,
  reported: HardwareFilterValues,
): string[] {
  const changed: string[] = [];
  for (const column of HARDWARE_GROUP_FILTER_COLUMNS) {
    const next = reported[column];
    if (next === undefined) continue;
    if ((stored?.[column] ?? null) !== next) changed.push(`hardware.${column}`);
  }
  return changed;
}
