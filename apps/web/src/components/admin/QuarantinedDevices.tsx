import { useCallback, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ShieldAlert, RefreshCw, Loader2 } from 'lucide-react';
import type { DeviceListQuarantineProjection, DeviceListQuery, FilterConditionGroup } from '@breeze/shared';
import { formatDateTime } from '@/lib/dateTimeFormat';
// Initializes the shared i18next singleton. Islands hydrate independently, so
// an island that hydrates before whichever other island happens to pull i18n in
// would otherwise render raw keys (and mismatch the SSR markup).
import '../../lib/i18n';
import { ENABLE_ENDPOINT_MESSAGING } from '@/lib/featureFlags';
import { showToast } from '../shared/Toast';
import type { ActionTargets, ListColumn } from '../shared/list/types';
import type { DeviceRow } from '../../lib/deviceList/types';
import { DeviceListView } from '../devices/list/DeviceListView';
import type { DeviceAction } from '../devices/list/deviceActions';
import { useDeviceListPreview } from '../devices/list/useDeviceListPreview';
import { ReasonBadge, useQuarantineActions, type QuarantineTarget } from './quarantineActions';
import { LegacyQuarantinedTable } from './QuarantinedDevicesTable';

/** Preference key of the page's list (feature #13852 W5). */
export const QUARANTINED_DEVICES_LIST_ID = 'admin-quarantined';

/** The page lists quarantined devices only. */
export const QUARANTINED_PRESET: FilterConditionGroup = {
  operator: 'AND',
  conditions: [{ field: 'status', operator: 'equals', value: 'quarantined' }],
};

/** When and why each device was quarantined (`POST /devices/query` projection). */
const QUARANTINE_INCLUDE = [{ name: 'quarantine' }];
/**
 * No quick filters (#14388): every row is quarantined, so the Devices list's
 * chips (Online, Servers, Needs patches) would select nothing useful here.
 * Add filter stays.
 */
const NO_QUICK_FILTERS: readonly never[] = [];

/** Newest quarantine first, as the table before it. */
const QUARANTINED_DEFAULT_SORT = { key: 'quarantine.at', dir: 'desc' } as const;

const QUARANTINED_AT_COLUMN_ID = 'quarantine.at';
const QUARANTINE_REASON_COLUMN_ID = 'quarantine.reason';
const AGENT_ID_COLUMN_ID = 'quarantine.agentId';

/** Columns the page shows until the account chooses its own: the old table's. */
const QUARANTINED_DEFAULT_COLUMNS = ['hostname', AGENT_ID_COLUMN_ID, 'os', QUARANTINED_AT_COLUMN_ID, QUARANTINE_REASON_COLUMN_ID] as const;

function quarantineOf(row: DeviceRow): DeviceListQuarantineProjection | undefined {
  return row.projections?.quarantine as DeviceListQuarantineProjection | undefined;
}

export default function QuarantinedDevices() {
  const { t } = useTranslation('admin');
  const preview = useDeviceListPreview();
  // The shared list reads again when this changes; the table refetches itself.
  const [listRefreshKey, setListRefreshKey] = useState(0);
  const [legacyRefresh, setLegacyRefresh] = useState<{ run: () => void; loading: boolean } | null>(null);

  const refresh = () => {
    if (preview.available) setListRefreshKey((k) => k + 1);
    else legacyRefresh?.run();
  };
  const refreshing = !preview.available && (legacyRefresh?.loading ?? false);

  return (
    <div className="space-y-6">
      <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h1 className="text-xl font-semibold tracking-tight">{t('admin.quarantinedDevices.title')}</h1>
          <p className="text-muted-foreground">
            {t('admin.quarantinedDevices.description')}
          </p>
        </div>
        <button
          type="button"
          onClick={refresh}
          disabled={!preview.settled || refreshing}
          data-testid="quarantined-devices-refresh"
          className="inline-flex h-10 items-center justify-center gap-2 rounded-md border bg-background px-4 text-sm font-medium transition hover:bg-muted disabled:cursor-not-allowed disabled:opacity-60"
        >
          <RefreshCw className={`h-4 w-4 ${refreshing ? 'animate-spin' : ''}`} />
          {t('admin.quarantinedDevices.refresh')}
        </button>
      </div>

      {!preview.settled ? (
        <div data-testid="quarantined-devices-loading" className="flex u-min-h-px-220 items-center justify-center">
          <Loader2 className="h-6 w-6 animate-spin text-muted-foreground" />
        </div>
      ) : preview.available ? (
        <QuarantinedDeviceList refreshKey={listRefreshKey} onChanged={() => setListRefreshKey((k) => k + 1)} />
      ) : (
        <LegacyQuarantinedTable onRefreshState={setLegacyRefresh} />
      )}
    </div>
  );
}

/**
 * The shared device list: quarantined devices only, with when and why, and
 * Approve and Deny on each row. Rows are not selectable (#13852): Approve and
 * Deny are per row only, and no Devices-list bulk action is valid for a
 * quarantined device (its commands are not delivered until it is approved,
 * Enable maintenance refuses it, Disable maintenance, Restore and Permanent
 * delete have nothing to act on, and Remove would be Deny by another name).
 * "Export all matching" stays.
 */
function QuarantinedDeviceList({ refreshKey, onChanged }: { refreshKey: number; onChanged: () => void }) {
  const { t } = useTranslation('admin');
  const { approve, requestDeny, denyDialog } = useQuarantineActions(onChanged);

  const extraColumns = useMemo<ListColumn<DeviceRow>[]>(
    () => [
      {
        id: AGENT_ID_COLUMN_ID,
        label: t('admin.quarantinedDevices.table.agentId'),
        defaultVisible: true,
        card: 'subtitle',
        testId: 'device-col-quarantine-agent-id',
        cell: (row) => <span className="font-mono text-xs text-muted-foreground">{row.agentId ?? '-'}</span>,
        // The CSV writes the projection's copy of the agent id (#14388): a page
        // column is written only from a projection value.
        exportProjection: { projection: 'quarantine', field: 'agentId' },
        exportValue: (row) => row.agentId ?? null,
      },
      {
        id: QUARANTINED_AT_COLUMN_ID,
        label: t('admin.quarantinedDevices.table.quarantinedAt'),
        sortKey: QUARANTINED_AT_COLUMN_ID,
        defaultVisible: true,
        card: 'field',
        testId: 'device-col-quarantine-at',
        cell: (row) => (
          <span className="text-muted-foreground">{formatDateTime(quarantineOf(row)?.at ?? null, { fallback: '-' })}</span>
        ),
        exportProjection: { projection: 'quarantine', field: 'at' },
        exportValue: (row) => quarantineOf(row)?.at ?? null,
      },
      {
        id: QUARANTINE_REASON_COLUMN_ID,
        label: t('admin.quarantinedDevices.table.reason'),
        defaultVisible: true,
        card: 'field',
        testId: 'device-col-quarantine-reason',
        cell: (row) => <ReasonBadge reason={quarantineOf(row)?.reason} />,
        exportProjection: { projection: 'quarantine', field: 'reason' },
        exportValue: (row) => quarantineOf(row)?.reason ?? null,
      },
    ],
    [t],
  );

  // The name the Deny dialog shows, by row id, from the rows the list read.
  const hostnames = useRef(new Map<string, string>());
  const onRowsLoaded = useCallback((rows: DeviceRow[]) => {
    for (const row of rows) hostnames.current.set(row.rowId, row.displayName || row.hostname);
  }, []);

  const pageActions = useMemo<DeviceAction[]>(() => {
    // Only an agent device still quarantined can be approved or denied; the API checks again.
    const quarantined = (row: DeviceRow) => row.class === 'agent' && row.status === 'quarantined';
    /** The one ticked row as a device, or null for anything else. */
    const single = (targets: ActionTargets<DeviceListQuery>): QuarantineTarget | null => {
      const rowId = targets.mode === 'ids' && targets.ids.length === 1 ? targets.ids[0]! : null;
      if (!rowId?.startsWith('agent:')) {
        // Row-only actions on agent rows: anything else is a fault, so say so rather than doing nothing.
        console.error('[quarantined] Approve or Deny was run on something other than one agent row', targets);
        showToast({ type: 'error', message: t('common:list.actionFailed') });
        return null;
      }
      return { id: rowId.slice('agent:'.length), hostname: hostnames.current.get(rowId) ?? '' };
    };
    return [
      {
        id: 'approve',
        label: t('admin.quarantinedDevices.actions.approve'),
        permission: 'devices:write',
        appliesTo: () => true,
        visibleFor: quarantined,
        run: async (targets) => {
          const device = single(targets);
          if (device) await approve(device);
        },
        surfaces: ['row'],
        primary: true,
      },
      {
        id: 'deny',
        label: t('admin.quarantinedDevices.actions.deny'),
        permission: 'devices:write',
        confirm: 'destructive',
        appliesTo: () => true,
        visibleFor: quarantined,
        run: async (targets) => {
          const device = single(targets);
          if (device) requestDeny(device);
        },
        surfaces: ['row'],
      },
    ];
    // `approve` and `requestDeny` read the latest state through refs and setters.
  }, [t]);

  return (
    <>
      <DeviceListView
        listId={QUARANTINED_DEVICES_LIST_ID}
        label={t('admin.quarantinedDevices.title')}
        context={{ scope: 'all' }}
        preset={{ filter: QUARANTINED_PRESET, label: t('devices:deviceList.statuses.full.quarantined') }}
        include={QUARANTINE_INCLUDE}
        defaultSort={QUARANTINED_DEFAULT_SORT}
        extraColumns={extraColumns}
        defaultColumns={QUARANTINED_DEFAULT_COLUMNS}
        handlers={{}}
        rowSelection={false}
        quickFilters={NO_QUICK_FILTERS}
        pageActions={pageActions}
        messagingEnabled={ENABLE_ENDPOINT_MESSAGING}
        refreshKey={refreshKey}
        onRowsLoaded={onRowsLoaded}
        testId="quarantined-devices-list"
        emptyState={
          <div data-testid="quarantined-devices-empty" className="p-12 text-center">
            <ShieldAlert className="mx-auto h-12 w-12 text-muted-foreground/40" />
            <h3 className="mt-4 text-lg font-semibold">{t('admin.quarantinedDevices.empty.title')}</h3>
            <p className="mt-2 text-sm text-muted-foreground">{t('admin.quarantinedDevices.empty.description')}</p>
          </div>
        }
      />
      {denyDialog}
    </>
  );
}
