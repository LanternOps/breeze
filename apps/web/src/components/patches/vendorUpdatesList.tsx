/**
 * What the Patches page's Vendor updates tab gives the shared device list: the
 * `oemUpdate` projection, its columns, filter fields and quick filters, and the
 * adoption of a `#vendor-updates&state=…&lane=…` link as the list's own filter.
 * Plan: docs/superpowers/plans/web-ui/2026-12-11-shared-list-component.md, W6b item 2.
 */
import type { ReactNode } from 'react';
import type { TFunction } from 'i18next';
import { AlertTriangle } from 'lucide-react';
import {
  OEM_DISPLAY_STATES,
  OEM_LANES,
  type DeviceListOemUpdateProjection,
  type DeviceListQuery,
  type FilterCondition,
  type FilterConditionGroup,
  type FilterFieldDefinition,
  type FilterOperator,
  type OemDisplayState,
} from '@breeze/shared';
import { formatDateTime } from '@/lib/dateTimeFormat';
import { cn } from '@/lib/utils';
import { parseHashGrammar, writeHashKeys } from '@/lib/hashParams';
import type { DeviceRow } from '../../lib/deviceList/types';
import type { QuickFilter } from '../devices/DeviceFilterToolbar';
import { OEM_VENDOR_NAMES } from '../devices/vendorUpdatesApi';
import type { ListColumn } from '../shared/list/types';
import { listClassFromHash } from '../devices/list/DeviceListView';
import { encodeListFilter, parseListHash } from '../shared/list/useListHashState';
import { PATCHES_TABS, VENDOR_UPDATES_LIST_HASH_PREFIX, parsePatchesHash } from './patchesHash';

// Keys are namespace-qualified (`patches:`) so the key-usage guard resolves them;
// this module has no useTranslation() of its own.
type T = TFunction<'patches'>;

/** Preference key of the Vendor updates list. */
export const VENDOR_UPDATES_LIST_ID = 'patches.vendor-updates';

/** The tab's state order (`OEM_DISPLAY_STATES`), as the fleet tab listed its tiles. */
export const VENDOR_UPDATES_DEFAULT_SORT = { key: 'oemUpdate.state', dir: 'asc' } as const;

/** The projection takes no arguments: the server reads the clock and the gates once per request. */
export const VENDOR_UPDATES_INCLUDE: NonNullable<DeviceListQuery['include']> = [{ name: 'oemUpdate', args: {} }];

/** The row's vendor updates; null for a network or manual row, which has none. */
export function oemUpdateProjection(row: DeviceRow): DeviceListOemUpdateProjection | null {
  if (row.class !== 'agent') return null;
  return (row.projections?.oemUpdate as DeviceListOemUpdateProjection | undefined) ?? null;
}

/**
 * What the row shows: its state, or `pending` while its policy side is not
 * computed yet. The list never computes one, so such a device reads as not
 * managed until the refresh lands; it is shown as being evaluated instead.
 */
export type VendorUpdateRowState = OemDisplayState | 'pending';

export function rowState(projection: DeviceListOemUpdateProjection): VendorUpdateRowState {
  return projection.pendingRefresh ? 'pending' : projection.state;
}

// Same colours as the device section's badge, so a state looks alike on both.
const STATE_BADGE: Record<VendorUpdateRowState, string> = {
  up_to_date: 'bg-success/15 text-success',
  overdue: 'bg-warning/15 text-warning',
  failing: 'bg-destructive/15 text-destructive',
  not_supported: 'bg-muted text-muted-foreground',
  not_managed: 'bg-muted text-muted-foreground',
  waiting_for_reboot: 'bg-warning/15 text-warning',
  reboot_overdue: 'bg-destructive/15 text-destructive',
  pending: 'border border-dashed border-muted-foreground/40 text-muted-foreground',
};

// Explicit switch rather than a key built from the value: these come from the
// server, and keyUsage.test.ts can only verify a literal key.
export function stateLabel(state: VendorUpdateRowState, t: T): string {
  switch (state) {
    case 'up_to_date':
      return t('patches:vendorUpdates.state.upToDate');
    case 'overdue':
      return t('patches:vendorUpdates.state.overdue');
    case 'failing':
      return t('patches:vendorUpdates.state.failing');
    case 'not_supported':
      return t('patches:vendorUpdates.state.notSupported');
    case 'not_managed':
      return t('patches:vendorUpdates.state.notManaged');
    case 'waiting_for_reboot':
      return t('patches:vendorUpdates.state.waitingForReboot');
    case 'reboot_overdue':
      return t('patches:vendorUpdates.state.rebootOverdue');
    case 'pending':
      return t('patches:vendorUpdates.state.pendingRefresh');
  }
}

// ---------------------------------------------------------------------------
// Filters
// ---------------------------------------------------------------------------

const stateCondition = (state: OemDisplayState): FilterCondition => ({ field: 'oemUpdate.state', operator: 'equals', value: state });
const laneCondition = (lane: string): FilterCondition => ({ field: 'oemUpdate.lane', operator: 'equals', value: lane });

/** One quick filter per state, in the tab's order, with the fleet's count once it has loaded. */
export function vendorUpdatesQuickFilters(t: T, counts: Record<OemDisplayState, number> | null): QuickFilter[] {
  return OEM_DISPLAY_STATES.map((state) => ({
    id: state,
    label: stateLabel(state, t),
    count: counts?.[state],
    condition: stateCondition(state),
  }));
}

const ENUM_OPERATORS: FilterOperator[] = ['equals', 'notEquals', 'in', 'notIn'];
const TIME_OPERATORS: FilterOperator[] = ['withinLast', 'notWithinLast', 'before', 'after', 'isNull', 'isNotNull'];

/** The projection's filter fields (`deviceListQuery/projections/oemUpdate.ts` in the API), in the order of the columns. */
export function vendorUpdatesFilterFields(t: T): FilterFieldDefinition[] {
  const stateLabels = Object.fromEntries(OEM_DISPLAY_STATES.map((state) => [state, stateLabel(state, t)]));
  return [
    {
      key: 'oemUpdate.lane',
      label: t('patches:vendorUpdates.columns.vendor'),
      category: 'patches',
      type: 'enum',
      operators: [...ENUM_OPERATORS, 'isNull', 'isNotNull'],
      enumValues: [...OEM_LANES],
      enumLabels: { ...OEM_VENDOR_NAMES },
    },
    {
      key: 'oemUpdate.state',
      label: t('patches:vendorUpdates.columns.state'),
      category: 'patches',
      type: 'enum',
      operators: ENUM_OPERATORS,
      enumValues: [...OEM_DISPLAY_STATES],
      enumLabels: stateLabels,
    },
    {
      key: 'oemUpdate.lastAttemptAt',
      label: t('patches:vendorUpdates.columns.lastRun'),
      category: 'patches',
      type: 'datetime',
      operators: TIME_OPERATORS,
    },
    {
      key: 'oemUpdate.lastSuccessAt',
      label: t('patches:vendorUpdates.columns.lastSuccess'),
      category: 'patches',
      type: 'datetime',
      operators: TIME_OPERATORS,
    },
  ];
}

/**
 * Whether the fleet route's state counts describe what the list shows: they
 * count every agent device of the scope per state, so they fit a list narrowed
 * by its state quick filters alone, and no other filter, group or search.
 */
export function countsDescribeList(hash: string): boolean {
  const opts = { hashPrefix: VENDOR_UPDATES_LIST_HASH_PREFIX, knownTabs: PATCHES_TABS };
  const { filter, groupIds, search } = parseListHash(hash, opts);
  if (search.trim() !== '' || groupIds.length > 0) return false;
  if (listClassFromHash(hash, VENDOR_UPDATES_LIST_HASH_PREFIX) !== 'agent') return false;
  return (filter?.conditions ?? []).every(
    (condition) => !('conditions' in condition) && condition.field === 'oemUpdate.state' && condition.operator === 'equals',
  );
}

/**
 * The hash with a link's `state=` and `lane=` turned into the list's own
 * filter, or null when the hash names neither. The link's filter replaces one
 * the list had (and its page); every other key stays.
 */
export function adoptVendorUpdatesLink(hash: string): string | null {
  const { tab, params } = parseHashGrammar(hash, PATCHES_TABS);
  // Only a link into this tab: a hash change towards another tab is that tab's.
  if (tab !== 'vendor-updates') return null;
  if (params.state === undefined && params.lane === undefined) return null;
  const { vendorState, vendorLane } = parsePatchesHash(hash);
  const conditions = [
    ...(vendorState ? [stateCondition(vendorState)] : []),
    ...(vendorLane ? [laneCondition(vendorLane)] : []),
  ];
  const filter: FilterConditionGroup = { operator: 'AND', conditions };
  return writeHashKeys(
    hash,
    {
      state: null,
      lane: null,
      // A value outside the vocabulary filters nothing, as it did before.
      [`${VENDOR_UPDATES_LIST_HASH_PREFIX}.filters`]: conditions.length > 0 ? [encodeListFilter(filter)] : null,
      [`${VENDOR_UPDATES_LIST_HASH_PREFIX}.page`]: null,
    },
    PATCHES_TABS,
  );
}

// ---------------------------------------------------------------------------
// Columns
// ---------------------------------------------------------------------------

export const VENDOR_UPDATES_DEFAULT_COLUMNS: readonly string[] = [
  'hostname',
  'organization',
  'site',
  'oemLane',
  'oemState',
  'oemLastAttempt',
  'oemLastSuccess',
];

const dash = <span className="text-muted-foreground">–</span>;

function stateCell(row: DeviceRow, t: T): ReactNode {
  const projection = oemUpdateProjection(row);
  if (!projection) return dash;
  const state = rowState(projection);
  return (
    <div>
      <span
        data-testid={`vendor-updates-${row.id}-state`}
        data-state={state}
        title={state === 'pending' ? t('patches:vendorUpdates.pendingRefreshHint') : undefined}
        className={cn('inline-flex items-center whitespace-nowrap rounded-full px-2 py-0.5 text-xs font-medium', STATE_BADGE[state])}
      >
        {stateLabel(state, t)}
      </span>
      {projection.scheduleNotHandedBack && (
        <div data-testid={`vendor-updates-${row.id}-schedule-note`} className="mt-1 flex items-center gap-1 text-xs text-warning">
          <AlertTriangle className="h-3 w-3 shrink-0" aria-hidden="true" />
          {t('patches:vendorUpdates.scheduleNotHandedBack')}
        </div>
      )}
    </div>
  );
}

function timeCell(row: DeviceRow, key: 'lastAttemptAt' | 'lastSuccessAt', testId: string, t: T): ReactNode {
  const projection = oemUpdateProjection(row);
  if (!projection) return dash;
  const at = projection[key];
  return (
    <span className="whitespace-nowrap text-muted-foreground" data-testid={`vendor-updates-${row.id}-${testId}`}>
      {at ? formatDateTime(at) : t('patches:vendorUpdates.never')}
    </span>
  );
}

/** Vendor, State, Last run and Last success, sorted on the server by the projection's keys. */
export function vendorUpdatesColumns(t: T): ListColumn<DeviceRow>[] {
  return [
    {
      id: 'oemLane',
      label: t('patches:vendorUpdates.columns.vendor'),
      sortKey: 'oemUpdate.lane',
      card: 'field',
      testId: 'device-col-oemLane',
      exportValue: (row) => {
        const lane = oemUpdateProjection(row)?.lane;
        return lane ? OEM_VENDOR_NAMES[lane] : null;
      },
      cell: (row) => {
        const lane = oemUpdateProjection(row)?.lane;
        return (
          <span className="text-muted-foreground" data-testid={`vendor-updates-${row.id}-lane`}>
            {lane ? OEM_VENDOR_NAMES[lane] : '–'}
          </span>
        );
      },
    },
    {
      id: 'oemState',
      label: t('patches:vendorUpdates.columns.state'),
      sortKey: VENDOR_UPDATES_DEFAULT_SORT.key,
      card: 'subtitle',
      testId: 'device-col-oemState',
      exportValue: (row) => {
        const projection = oemUpdateProjection(row);
        return projection ? rowState(projection) : null;
      },
      cell: (row) => stateCell(row, t),
    },
    {
      id: 'oemLastAttempt',
      label: t('patches:vendorUpdates.columns.lastRun'),
      sortKey: 'oemUpdate.lastAttemptAt',
      card: 'field',
      testId: 'device-col-oemLastAttempt',
      exportValue: (row) => oemUpdateProjection(row)?.lastAttemptAt ?? null,
      cell: (row) => timeCell(row, 'lastAttemptAt', 'last-run', t),
    },
    {
      id: 'oemLastSuccess',
      label: t('patches:vendorUpdates.columns.lastSuccess'),
      sortKey: 'oemUpdate.lastSuccessAt',
      card: 'field',
      testId: 'device-col-oemLastSuccess',
      exportValue: (row) => oemUpdateProjection(row)?.lastSuccessAt ?? null,
      cell: (row) => timeCell(row, 'lastSuccessAt', 'last-success', t),
    },
  ];
}
