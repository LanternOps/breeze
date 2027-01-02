import { useCallback, useMemo, type ComponentProps } from 'react';
import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import { AlertTriangle, CheckCircle2, Cloud, ShieldCheck } from 'lucide-react';

import { formatNumber } from '@/lib/utils';
import { loadDeviceListCounts, type DeviceListContext } from '../../lib/deviceList/deviceListClient';
import { HostedDeviceList } from '../devices/DevicesPage';
import { DeviceListScopeGate } from '../devices/list/DeviceListScopeGate';
import AccessDenied from '../shared/AccessDenied';
import { EmptyState } from '../shared/EmptyState';
import { PageHeader } from '../shared/PageHeader';
import SecurityStatCard from '../security/SecurityStatCard';
import { useListAccessDenied, useSummaryRead } from '../security/securityDeviceList';
import {
  ONEDRIVE_DEFAULT_COLUMNS,
  ONEDRIVE_INCLUDE,
  ONEDRIVE_LIST_ID,
  onedriveDeviceColumn,
  onedrivePreset,
  onedriveQuickFilters,
  onedriveTilesRequest,
  type OneDriveTileKey,
} from './onedriveDeviceList';
import { usePageHistory } from '../../lib/usePageHistory';
import { useOneDriveTileFilter } from './useOneDriveTileFilter';

type Stats = Record<OneDriveTileKey, number>;

const LIST_TEST_ID = 'onedrive-list';

const TILE_BUTTON =
  'block h-full w-full rounded-lg text-left focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background';

/** A tile that lists the devices it counts. `pressed` is left out by the total, which only takes filters off. */
function StatTile({ pressed, onClick, ...card }: { pressed?: boolean; onClick: () => void } & ComponentProps<typeof SecurityStatCard>) {
  return (
    <button type="button" aria-pressed={pressed} onClick={onClick} className={TILE_BUTTON}>
      <SecurityStatCard {...card} interactive active={pressed} />
    </button>
  );
}

/** Nothing reports yet: what to do, and the page to do it on. */
function OneDriveEmpty() {
  const { t } = useTranslation('common');
  return (
    <EmptyState
      variant="plain"
      testId="onedrive-empty"
      icon={<Cloud className="h-7 w-7" />}
      title={t('common:longTail.onedrive.emptyTitle')}
      description={t('common:longTail.onedrive.empty')}
      action={
        <a href="/configuration-policies" className="inline-flex items-center rounded-md border px-3 text-sm font-medium hover:bg-muted">
          {t('common:longTail.onedrive.openPolicies')}
        </a>
      }
    />
  );
}

/**
 * The OneDrive page: four tiles over the shared device list, one row per
 * device that reported a OneDrive state (`onedrive` projection, locked preset
 * `onedrive.reported equals true`). The tiles count the list's own devices for
 * the switcher's scope (`POST /devices/query/counts`, the list's query): the
 * total is the list's total, and each other tile is the list's total under its
 * quick filter. A click on a tile puts exactly that set in the list. The
 * list's own filters and search do not narrow the tiles. The columns and
 * filters are the OneDrive facts of every device list (`ownFacts`). Ticked
 * rows (or "all matching", with the projection and preset) get the Devices
 * list's bulk actions through the Devices page's own handlers
 * (`HostedDeviceList`, #13852); after one the list reads again and so do the
 * tiles.
 */
export function OneDriveFleetPage() {
  usePageHistory();
  const { t } = useTranslation('common');
  // Neither the tiles nor the list read, and no row can be ticked, until the
  // switcher resolves: an absent organization must not read as every one (#14441).
  return (
    <div className="space-y-6">
      <PageHeader
        icon={<Cloud className="h-5 w-5" />}
        title={t('pages:titles.onedrive')}
        description={t('common:longTail.onedrive.description')}
      />
      <DeviceListScopeGate empty={<OneDriveEmpty />}>
        {(context) => <ScopedOneDriveFleetPage context={context} />}
      </DeviceListScopeGate>
    </div>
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
  const columns = useMemo(() => [onedriveDeviceColumn(t)], [t]);
  const quickFilters = useMemo(() => onedriveQuickFilters(t), [t]);
  const emptyState = useMemo(() => <OneDriveEmpty />, []);
  const tileFilter = useOneDriveTileFilter(quickFilters);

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
        <StatTile
          onClick={tileFilter.clear}
          icon={Cloud}
          label={t('common:longTail.onedrive.tiles.devicesReporting')}
          testId="onedrive-stat-total"
          value={stat(summary?.total)}
          detail={summary ? t('common:longTail.onedrive.tiles.devicesWithState') : undefined}
        />
        <StatTile
          pressed={tileFilter.active === 'signedIn'}
          onClick={() => tileFilter.toggle('signedIn')}
          icon={CheckCircle2}
          label={t('common:longTail.onedrive.values.signedIn')}
          testId="onedrive-stat-signed-in"
          value={stat(summary?.signedIn)}
          variant={summary ? 'success' : 'default'}
          detail={ofReporting}
        />
        <StatTile
          pressed={tileFilter.active === 'kfmProtected'}
          onClick={() => tileFilter.toggle('kfmProtected')}
          icon={ShieldCheck}
          label={t('common:longTail.onedrive.filters.kfmProtected')}
          testId="onedrive-stat-kfm"
          value={stat(summary?.kfmProtected)}
          // Every listed device is the denominator; a device whose folders are unknown is not protected (#2336).
          variant={summary ? (summary.kfmProtected < summary.total ? 'warning' : 'success') : 'default'}
          detail={ofReporting}
        />
        <StatTile
          pressed={tileFilter.active === 'withDrift'}
          onClick={() => tileFilter.toggle('withDrift')}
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
          ownFacts: 'onedrive',
          extraColumns: columns,
          defaultColumns: ONEDRIVE_DEFAULT_COLUMNS,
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
