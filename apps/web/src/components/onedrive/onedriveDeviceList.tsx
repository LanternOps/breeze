/**
 * What the OneDrive page gives the shared device list: the `onedrive`
 * projection, the locked "reported a state" preset, the page's columns, its
 * filter fields and its quick filters.
 * Plan: docs/superpowers/plans/web-ui/2026-12-11-shared-list-component.md, W6b item 4.
 */
import type { TFunction } from 'i18next';
import type {
  DeviceListCountsRequest,
  DeviceListOneDriveProjection,
  DeviceListQuery,
  FilterConditionGroup,
  FilterFieldDefinition,
  FilterOperator,
} from '@breeze/shared';
import { cn, formatNumber, formatRelativeTime } from '@/lib/utils';
import { toDeviceListQuery, type DeviceListContext } from '../../lib/deviceList/deviceListClient';
import type { DeviceRow } from '../../lib/deviceList/types';
import type { QuickFilter } from '../devices/DeviceFilterToolbar';
import { deviceNameCell } from '../devices/list/deviceColumnCells';
import type { ListColumn } from '../shared/list/types';
import { Blank, Pill } from '../security/securityDeviceList';

// Keys are namespace-qualified (`common:`, `devices:`) so the key-usage guard resolves them.
type T = TFunction<'common'>;

/** Preference key of the list. */
export const ONEDRIVE_LIST_ID = 'onedrive.fleet';

/** The projection takes no args. */
export const ONEDRIVE_INCLUDE: NonNullable<DeviceListQuery['include']> = [{ name: 'onedrive', args: {} }];

/** The row's reported OneDrive state; null for a network or manual row, which has none. */
export function onedriveOf(row: DeviceRow): DeviceListOneDriveProjection | null {
  if (row.class !== 'agent') return null;
  return (row.projections?.onedrive as DeviceListOneDriveProjection | undefined) ?? null;
}

/**
 * The locked filter: devices with a reported state row (`onedrive.reported
 * equals true`), as the page's endpoint lists only those. The catalog has no
 * OneDrive field, so the list offers no "Open in Devices" link.
 */
export function onedrivePreset(t: T) {
  const filter: FilterConditionGroup = {
    operator: 'AND',
    conditions: [{ field: 'onedrive.reported', operator: 'equals', value: true }],
  };
  return { filter, label: t('common:longTail.onedrive.presetLabel'), openInDevicesFilter: null };
}

export const ONEDRIVE_COLUMN_IDS = {
  signedIn: 'onedriveSignedIn',
  filesOnDemand: 'onedriveFilesOnDemand',
  kfm: 'onedriveKfm',
  mounted: 'onedriveMounted',
  entitled: 'onedriveEntitled',
  drift: 'onedriveDrift',
  lastReported: 'onedriveLastReported',
} as const;

/** The list leaves the organization out by itself while one is selected. */
export const ONEDRIVE_DEFAULT_COLUMNS: readonly string[] = ['hostname', 'organization', ...Object.values(ONEDRIVE_COLUMN_IDS)];

const boolExport = (value: boolean | null | undefined) => (typeof value === 'boolean' ? String(value) : null);
const countExport = (value: number | null | undefined) => (typeof value === 'number' ? value : null);

/** A count, or blank when the server stored it as unknown (never 0). */
function CountCell({ value, testId, warnAbove }: { value: number | null | undefined; testId: string; warnAbove?: boolean }) {
  if (typeof value !== 'number') return <Blank testId={testId} />;
  return (
    <span data-testid={testId} className={cn('tabular-nums', warnAbove && value > 0 && 'font-medium text-amber-600')}>
      {formatNumber(value)}
    </span>
  );
}

/**
 * The device column, opening the device's OneDrive tab; it takes the standard
 * device column's place (same id, label, sort and card role).
 */
function deviceColumn(t: T): ListColumn<DeviceRow> {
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

/** The page's columns, each sorted on the server by the projection's key. */
export function onedriveColumns(t: T): ListColumn<DeviceRow>[] {
  return [
    deviceColumn(t),
    {
      id: ONEDRIVE_COLUMN_IDS.signedIn,
      label: t('common:longTail.onedrive.columns.signIn'),
      sortKey: 'onedrive.signedIn',
      card: 'subtitle',
      testId: 'device-col-onedriveSignedIn',
      exportProjection: { projection: 'onedrive', field: 'signedIn' },
      exportValue: (row) => boolExport(onedriveOf(row)?.signedIn),
      cell: (row) => {
        const signedIn = onedriveOf(row)?.signedIn;
        const testId = `onedrive-signed-in-${row.id}`;
        if (signedIn === true) return <Pill tone="green" testId={testId}>{t('common:longTail.onedrive.values.signedIn')}</Pill>;
        if (signedIn === false) return <Pill tone="slate" testId={testId}>{t('common:longTail.onedrive.values.notSignedIn')}</Pill>;
        return <Blank testId={testId} />;
      },
    },
    {
      id: ONEDRIVE_COLUMN_IDS.filesOnDemand,
      label: t('common:longTail.onedrive.columns.filesOnDemand'),
      sortKey: 'onedrive.filesOnDemandOn',
      card: 'field',
      testId: 'device-col-onedriveFilesOnDemand',
      exportProjection: { projection: 'onedrive', field: 'filesOnDemandOn' },
      exportValue: (row) => boolExport(onedriveOf(row)?.filesOnDemandOn),
      cell: (row) => {
        const on = onedriveOf(row)?.filesOnDemandOn;
        const testId = `onedrive-fod-${row.id}`;
        if (typeof on !== 'boolean') return <Blank testId={testId} />;
        return <span data-testid={testId}>{on ? t('common:longTail.onedrive.values.on') : t('common:longTail.onedrive.values.off')}</span>;
      },
    },
    {
      id: ONEDRIVE_COLUMN_IDS.kfm,
      label: t('common:longTail.onedrive.columns.kfm'),
      // By the share redirected, so 3 of 3 stands above 4 of 10. `onedrive.kfmRedirected`, the number, stays valid in old links.
      sortKey: 'onedrive.kfmShare',
      card: 'field',
      testId: 'device-col-onedriveKfm',
      exportProjection: { projection: 'onedrive', field: 'kfmRedirected' },
      exportValue: (row) => countExport(onedriveOf(row)?.kfmRedirected),
      cell: (row) => {
        const state = onedriveOf(row);
        const testId = `onedrive-kfm-${row.id}`;
        const folders = state?.kfmFolders;
        const redirected = state?.kfmRedirected;
        if (typeof folders !== 'number' || typeof redirected !== 'number') return <Blank testId={testId} />;
        if (folders === 0) {
          return <span data-testid={testId} className="text-muted-foreground">{t('common:longTail.onedrive.values.noFolders')}</span>;
        }
        return (
          <span data-testid={testId} className={cn('tabular-nums', state?.kfmProtected === true ? 'text-emerald-700' : 'text-amber-600')}>
            {t('common:longTail.onedrive.values.redirected', { redirected: formatNumber(redirected), total: formatNumber(folders) })}
          </span>
        );
      },
    },
    {
      id: ONEDRIVE_COLUMN_IDS.mounted,
      label: t('common:longTail.onedrive.columns.mounted'),
      sortKey: 'onedrive.mountedCount',
      card: 'field',
      align: 'right',
      testId: 'device-col-onedriveMounted',
      exportProjection: { projection: 'onedrive', field: 'mountedCount' },
      exportValue: (row) => countExport(onedriveOf(row)?.mountedCount),
      cell: (row) => <CountCell value={onedriveOf(row)?.mountedCount} testId={`onedrive-mounted-${row.id}`} />,
    },
    {
      id: ONEDRIVE_COLUMN_IDS.entitled,
      label: t('common:longTail.onedrive.columns.entitled'),
      sortKey: 'onedrive.entitledCount',
      card: 'field',
      align: 'right',
      testId: 'device-col-onedriveEntitled',
      exportProjection: { projection: 'onedrive', field: 'entitledCount' },
      exportValue: (row) => countExport(onedriveOf(row)?.entitledCount),
      cell: (row) => <CountCell value={onedriveOf(row)?.entitledCount} testId={`onedrive-entitled-${row.id}`} />,
    },
    {
      id: ONEDRIVE_COLUMN_IDS.drift,
      label: t('common:longTail.onedrive.columns.drift'),
      sortKey: 'onedrive.driftCount',
      card: 'field',
      align: 'right',
      testId: 'device-col-onedriveDrift',
      exportProjection: { projection: 'onedrive', field: 'driftCount' },
      exportValue: (row) => countExport(onedriveOf(row)?.driftCount),
      cell: (row) => <CountCell value={onedriveOf(row)?.driftCount} testId={`onedrive-drift-${row.id}`} warnAbove />,
    },
    {
      id: ONEDRIVE_COLUMN_IDS.lastReported,
      label: t('common:longTail.onedrive.columns.lastReported'),
      sortKey: 'onedrive.lastReportedAt',
      card: 'field',
      testId: 'device-col-onedriveLastReported',
      exportProjection: { projection: 'onedrive', field: 'lastReportedAt' },
      exportValue: (row) => onedriveOf(row)?.lastReportedAt ?? null,
      cell: (row) => {
        const at = onedriveOf(row)?.lastReportedAt;
        const date = at ? new Date(at) : null;
        const testId = `onedrive-reported-${row.id}`;
        if (!date || Number.isNaN(date.getTime())) return <Blank testId={testId} />;
        return (
          <span data-testid={testId} className="whitespace-nowrap text-muted-foreground">
            {formatRelativeTime(date)}
          </span>
        );
      },
    },
  ];
}

const BOOLEAN_OPERATORS: FilterOperator[] = ['equals', 'notEquals'];
const COUNT_OPERATORS: FilterOperator[] = [
  'greaterThan', 'greaterThanOrEquals', 'equals', 'notEquals', 'lessThan', 'lessThanOrEquals',
];
const TIME_OPERATORS: FilterOperator[] = ['withinLast', 'notWithinLast', 'before', 'after'];

/**
 * The OneDrive facts this page filters by (`deviceFacts/onedrive.ts` in
 * `@breeze/shared`), with those of the server's operators it offers.
 * `onedrive.reported` is the locked preset; `isNull` on the report time would
 * match no listed device. The server also takes `isNull` ("is unknown") and
 * `isNotNull` on folder protection and the five counts, not offered here.
 */
export function onedriveFilterFields(t: T): FilterFieldDefinition[] {
  const field = (key: string, label: string, type: FilterFieldDefinition['type'], operators: FilterOperator[]): FilterFieldDefinition => ({
    key, label, category: 'computed', type, operators,
  });
  return [
    field('onedrive.signedIn', t('common:longTail.onedrive.columns.signIn'), 'boolean', BOOLEAN_OPERATORS),
    field('onedrive.filesOnDemandOn', t('common:longTail.onedrive.columns.filesOnDemand'), 'boolean', BOOLEAN_OPERATORS),
    field('onedrive.kfmProtected', t('common:longTail.onedrive.filters.kfmProtected'), 'boolean', BOOLEAN_OPERATORS),
    field('onedrive.kfmFolders', t('common:longTail.onedrive.filters.kfmFolders'), 'number', COUNT_OPERATORS),
    field('onedrive.kfmRedirected', t('common:longTail.onedrive.filters.kfmRedirected'), 'number', COUNT_OPERATORS),
    field('onedrive.mountedCount', t('common:longTail.onedrive.columns.mounted'), 'number', COUNT_OPERATORS),
    field('onedrive.entitledCount', t('common:longTail.onedrive.columns.entitled'), 'number', COUNT_OPERATORS),
    field('onedrive.driftCount', t('common:longTail.onedrive.columns.drift'), 'number', COUNT_OPERATORS),
    field('onedrive.lastReportedAt', t('common:longTail.onedrive.columns.lastReported'), 'datetime', TIME_OPERATORS),
  ];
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
