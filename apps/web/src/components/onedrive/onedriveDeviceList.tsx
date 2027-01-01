/**
 * What the OneDrive page gives the shared device list: the `onedrive`
 * projection, the locked "reported a state" preset, the page's device column and
 * its quick filters. Its other columns and its filter fields are the OneDrive
 * facts of every device list (`../devices/facts/onedrive.tsx`, #15690).
 * Plan: docs/superpowers/plans/web-ui/2026-12-11-shared-list-component.md, W6b item 4.
 */
import type { TFunction } from 'i18next';
import type {
  DeviceListCountsRequest,
  DeviceListQuery,
  FilterConditionGroup,
  FilterFieldDefinition,
} from '@breeze/shared';
import { toDeviceListQuery, type DeviceListContext } from '../../lib/deviceList/deviceListClient';
import type { DeviceRow } from '../../lib/deviceList/types';
import type { QuickFilter } from '../devices/DeviceFilterToolbar';
import { factFilterFields } from '../devices/facts/factRequest';
import { factFamilyLabel } from '../devices/facts/index';
import { ONEDRIVE_COLUMN_IDS, ONEDRIVE_FACT_COLUMNS } from '../devices/facts/onedrive';
import { deviceNameCell } from '../devices/list/deviceColumnCells';
import type { ListColumn } from '../shared/list/types';

// Keys are namespace-qualified (`common:`, `devices:`) so the key-usage guard resolves them.
type T = TFunction<'common'>;

/** Preference key of the list. */
export const ONEDRIVE_LIST_ID = 'onedrive.fleet';

/** The projection takes no args. */
export const ONEDRIVE_INCLUDE: NonNullable<DeviceListQuery['include']> = [{ name: 'onedrive', args: {} }];

/**
 * The locked filter: devices with a reported state row (`onedrive.reported
 * equals true`), as the page's endpoint lists only those. "Open in Devices"
 * carries it, once the server says that the Devices page takes the facts.
 */
export function onedrivePreset(t: T) {
  const filter: FilterConditionGroup = {
    operator: 'AND',
    conditions: [{ field: 'onedrive.reported', operator: 'equals', value: true }],
  };
  return { filter, label: t('common:longTail.onedrive.presetLabel') };
}

/** The list leaves the organization out by itself while one is selected. */
export const ONEDRIVE_DEFAULT_COLUMNS: readonly string[] = ['hostname', 'organization', ...Object.values(ONEDRIVE_COLUMN_IDS)];

/**
 * The device column, opening the device's OneDrive tab; it takes the standard
 * device column's place (same id, label, sort and card role).
 */
export function onedriveDeviceColumn(t: T): ListColumn<DeviceRow> {
  return {
    id: 'hostname',
    label: t('devices:deviceList.tableColumns.device'),
    sortKey: 'hostname',
    locked: true,
    card: 'title',
    testId: 'device-col-hostname',
    exportValue: (row) => row.displayName || row.hostname,
    cell: (row) => deviceNameCell(row, 'onedrive'),
  };
}

/** The columns the page shows: its device column, then the OneDrive facts of every device list (`facts/onedrive.tsx`). */
export function onedriveColumns(t: T): ListColumn<DeviceRow>[] {
  return [onedriveDeviceColumn(t), ...ONEDRIVE_FACT_COLUMNS.columns(t as unknown as TFunction)];
}

/** The filter fields the page offers whatever the server says about facts, with the operators that every server takes. */
export function onedriveFilterFields(t: T): FilterFieldDefinition[] {
  const anyT = t as unknown as TFunction;
  return factFilterFields('onedrive', { answer: null, own: 'onedrive' }, ONEDRIVE_FACT_COLUMNS.filterLabels(anyT), factFamilyLabel('onedrive', anyT));
}

/** The page's one-click filters: what the old tiles filtered by, and their opposites. */
export function onedriveQuickFilters(t: T): QuickFilter[] {
  return [
    { id: 'signed-in', label: t('common:longTail.onedrive.values.signedIn'), condition: { field: 'onedrive.signedIn', operator: 'equals', value: true } },
    { id: 'not-signed-in', label: t('common:longTail.onedrive.values.notSignedIn'), condition: { field: 'onedrive.signedIn', operator: 'equals', value: false } },
    { id: 'kfm-protected', label: t('common:longTail.onedrive.filters.kfmProtected'), condition: { field: 'onedrive.kfmProtected', operator: 'equals', value: true } },
    { id: 'kfm-gap', label: t('common:longTail.onedrive.filters.kfmGap'), condition: { field: 'onedrive.kfmProtected', operator: 'equals', value: false } },
    { id: 'has-drift', label: t('common:longTail.onedrive.filters.hasDrift'), condition: { field: 'onedrive.driftCount', operator: 'greaterThan', value: 0 } },
  ];
}

/** Each tile beside the total, and the quick filter whose list total it is. */
export const ONEDRIVE_TILE_QUICK_FILTERS = {
  signedIn: 'signed-in',
  kfmProtected: 'kfm-protected',
  withDrift: 'has-drift',
} as const;

export type OneDriveTileKey = 'total' | keyof typeof ONEDRIVE_TILE_QUICK_FILTERS;

/**
 * The tiles' `POST /devices/query/counts` request: the list's own query for the
 * scope (its include and locked preset, no user filter or search), with
 * `total` the list's total and each other tile its total under the matching
 * quick filter, so clicking that filter shows the tile's number. A count the
 * device stored as unknown matches no quick filter, so it is in no tile but
 * the total.
 */
export function onedriveTilesRequest(context: DeviceListContext, t: T): DeviceListCountsRequest {
  const query = toDeviceListQuery(
    { filter: null, search: '', sort: null, page: 1, pageSize: 25, cls: 'agent' },
    context,
    { preset: onedrivePreset(t).filter, include: ONEDRIVE_INCLUDE },
  );
  const quick = new Map(onedriveQuickFilters(t).map((filter) => [filter.id, filter.condition]));
  const counts = (Object.keys(ONEDRIVE_TILE_QUICK_FILTERS) as Array<keyof typeof ONEDRIVE_TILE_QUICK_FILTERS>).map((key) => {
    const condition = quick.get(ONEDRIVE_TILE_QUICK_FILTERS[key]);
    if (!condition) throw new Error(`OneDrive quick filter ${ONEDRIVE_TILE_QUICK_FILTERS[key]} is missing`);
    return { key, filter: { operator: 'AND' as const, conditions: [condition] } };
  });
  return { query, counts: [{ key: 'total' }, ...counts] };
}
