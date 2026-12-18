import { useCallback, useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import { AlertTriangle, CheckCircle2, Cloud, ShieldCheck } from 'lucide-react';

import { formatNumber } from '@/lib/utils';
import { useOrgStore } from '../../stores/orgStore';
import { loadDeviceListCounts, type DeviceListContext } from '../../lib/deviceList/deviceListClient';
import { HostedDeviceList } from '../devices/DevicesPage';
import { DeviceListScopeGate } from '../devices/list/DeviceListScopeGate';
import AccessDenied from '../shared/AccessDenied';
import SecurityStatCard from '../security/SecurityStatCard';
import { useListAccessDenied, useSummaryRead } from '../security/securityDeviceList';
import {
  ONEDRIVE_DEFAULT_COLUMNS,
  ONEDRIVE_INCLUDE,
  ONEDRIVE_LIST_ID,
  onedriveColumns,
  onedriveFilterFields,
  onedrivePreset,
  onedriveQuickFilters,
  onedriveTilesRequest,
  type OneDriveTileKey,
} from './onedriveDeviceList';

type Stats = Record<OneDriveTileKey, number>;

const LIST_TEST_ID = 'onedrive-list';

/**
 * The OneDrive page: four tiles over the shared device list, one row per
 * device that reported a OneDrive state (`onedrive` projection, locked preset
 * `onedrive.reported equals true`). The tiles count the list's own devices for
 * the switcher's scope (`POST /devices/query/counts`, the list's query): the
 * total is the list's total, and each other tile is the list's total under its
 * quick filter. The list's own filters and search do not narrow them. Ticked
 * rows (or "all matching", with the projection and preset) get the Devices
 * list's bulk actions through the Devices page's own handlers
 * (`HostedDeviceList`, #13852); after one the list reads again and so do the
 * tiles.
 */
export function OneDriveFleetPage() {
  const { t } = useTranslation('common');
  // Neither the tiles nor the list read, and no row can be ticked, until the
  // switcher resolves: an absent organization must not read as every one (#14441).
  return (
    <DeviceListScopeGate
      empty={
        <p className="px-6 py-8 text-center text-sm text-muted-foreground" data-testid="onedrive-empty">
          {t('common:longTail.onedrive.empty')}
        </p>
      }
    >
      {(context) => <ScopedOneDriveFleetPage context={context} />}
    </DeviceListScopeGate>
  );
}

function ScopedOneDriveFleetPage({ context }: { context: DeviceListContext }) {
  const { t } = useTranslation('common');
  const [listDenied, setListDenied] = useListAccessDenied();
  const currentOrgId = context.scope === 'org' ? context.orgId : null;
  const tilesRequest = useMemo(() => onedriveTilesRequest(context, t), [context, t]);
  const readTiles = useCallback(
    async (signal: AbortSignal) => (await loadDeviceListCounts(tilesRequest, signal)) as Stats,
    [tilesRequest],
  );
  const { summary, errorKind, error, reload } = useSummaryRead<Stats>(
    `onedrive-tiles|${currentOrgId ?? ''}`,
    readTiles,
    'OneDriveFleetPage',
  );

  const preset = useMemo(() => onedrivePreset(t), [t]);
  const columns = useMemo(() => onedriveColumns(t), [t]);
  const filterFields = useMemo(() => onedriveFilterFields(t), [t]);
  const quickFilters = useMemo(() => onedriveQuickFilters(t), [t]);
  const emptyState = useMemo(
    () => (
      <p className="px-6 py-8 text-center text-sm text-muted-foreground" data-testid="onedrive-empty">
        {t('common:longTail.onedrive.empty')}
      </p>
    ),
    [t],
  );

  // A 403 is terminal for this user: no tiles, whose numbers they may not see.
  if (errorKind === 'denied' || listDenied) {
    return <AccessDenied testId="onedrive-denied" />;
  }

  // Until the stats load, and after a failure, a tile shows an em dash, never a 0.
  const stat = (value: number | undefined) => (summary && value !== undefined ? formatNumber(value) : '—');
  const ofReporting = summary ? t('common:longTail.onedrive.tiles.ofReporting', { total: formatNumber(summary.total) }) : undefined;

  return (
    <div className="space-y-4" data-testid="onedrive-page">
      <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
        <SecurityStatCard
          icon={Cloud}
          label={t('common:longTail.onedrive.tiles.devicesReporting')}
          testId="onedrive-stat-total"
          value={stat(summary?.total)}
          detail={summary ? t('common:longTail.onedrive.tiles.devicesWithState') : undefined}
        />
        <SecurityStatCard
          icon={CheckCircle2}
          label={t('common:longTail.onedrive.values.signedIn')}
          testId="onedrive-stat-signed-in"
          value={stat(summary?.signedIn)}
          variant={summary ? 'success' : 'default'}
          detail={ofReporting}
        />
        <SecurityStatCard
          icon={ShieldCheck}
          label={t('common:longTail.onedrive.filters.kfmProtected')}
          testId="onedrive-stat-kfm"
          value={stat(summary?.kfmProtected)}
          // Every listed device is the denominator; a device whose folders are unknown is not protected (#2336).
          variant={summary ? (summary.kfmProtected < summary.total ? 'warning' : 'success') : 'default'}
          detail={ofReporting}
        />
        <SecurityStatCard
          icon={AlertTriangle}
          label={t('common:longTail.onedrive.columns.drift')}
          testId="onedrive-stat-drift"
          value={stat(summary?.withDrift)}
          variant={summary ? (summary.withDrift > 0 ? 'danger' : 'success') : 'default'}
          detail={summary ? t('common:longTail.onedrive.tiles.devicesWithDrift') : undefined}
        />
      </div>

      {error && (
        <div
          role="alert"
          data-testid="onedrive-summary-error"
          className="rounded-lg border border-destructive/40 bg-destructive/10 p-4 text-center"
        >
          <p className="text-sm text-destructive">{error}</p>
          <button
            type="button"
            data-testid="onedrive-summary-retry"
            className="mt-2 inline-flex items-center rounded-md border px-3 py-1 text-sm font-medium hover:bg-muted"
            onClick={reload}
          >
            {t('common:actions.retry')}
          </button>
        </div>
      )}

      <HostedDeviceList
        context={context}
        onDevicesChanged={reload}
        list={{
          listId: ONEDRIVE_LIST_ID,
          label: preset.label,
          preset,
          include: ONEDRIVE_INCLUDE,
          extraColumns: columns,
          defaultColumns: ONEDRIVE_DEFAULT_COLUMNS,
          filterFields,
          quickFilters,
          onAccessDenied: setListDenied,
          emptyState,
          testId: LIST_TEST_ID,
        }}
      />
    </div>
  );
}

export default OneDriveFleetPage;
