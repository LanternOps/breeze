// What the old addresses of Printers mean now.
import { PRINTER_THRESHOLDS, type FilterCondition } from '@breeze/shared';
import type { LegacyFilterKeys } from '../shared/filter/legacyFilterKeys';
import { legacyKey } from './legacyAssetKeys';

const STATES: ReadonlyMap<string, FilterCondition> = new Map<string, FilterCondition>([
  ['monitored', { field: 'printerState', operator: 'notEquals', value: 'not_monitored' }],
  ['attention', { field: 'printerState', operator: 'in', value: ['critical', 'low'] }],
  // The same days as the card.
  ['runs_out_soon', { field: 'runsOutWithinDays', operator: 'lessThanOrEquals', value: PRINTER_THRESHOLDS.soonDays }],
  ['not_reporting', { field: 'printerState', operator: 'equals', value: 'not_reporting' }],
  ['not_monitored', { field: 'printerState', operator: 'equals', value: 'not_monitored' }],
]);

export const PRINTER_LEGACY_KEYS: LegacyFilterKeys = {
  state: legacyKey((value) => STATES.get(value) ?? null),
};

/** Old sort name to the sort key of the shared columns. */
export const PRINTER_LEGACY_SORTS: Readonly<Record<string, string>> = {
  printer: 'name', org: 'organization', site: 'site', lowest: 'lowest', runsOut: 'runsOut', pages: 'pages', lastReading: 'lastReading',
};
