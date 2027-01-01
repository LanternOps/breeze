import type { TFunction } from 'i18next';
import type { DeviceRow } from '../../../lib/deviceList/types';
import type { ListColumn } from '../../shared/list/types';

/**
 * What a family of device facts adds to every full device list (#15690):
 * `facts/<family>.tsx`. The list itself adds the family's heading in the column
 * chooser, and draws a dash on rows that are no agent device, so a cell is
 * asked for an agent row only.
 */
export interface DeviceFactColumns {
  columns(t: TFunction): ListColumn<DeviceRow>[];
  /** Ids of the columns that `show=<family>` switches on for one visit. */
  defaultColumns: readonly string[];
  /** The filter's words by the fact's whole key. A fact without an entry is not offered as a filter. */
  filterLabels(t: TFunction): Record<string, { label: string; values?: Record<string, string> }>;
}

/** A family without columns or filters yet. */
export const NO_FACT_COLUMNS: DeviceFactColumns = {
  columns: () => [],
  defaultColumns: [],
  filterLabels: () => ({}),
};
