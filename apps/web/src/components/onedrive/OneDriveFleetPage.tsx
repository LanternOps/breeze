import { useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import { AlertTriangle, CheckCircle2, Cloud, ShieldCheck } from 'lucide-react';

import { ENABLE_ENDPOINT_MESSAGING } from '@/lib/featureFlags';
import { formatNumber } from '@/lib/utils';
import { useOrgStore } from '../../stores/orgStore';
import type { DeviceListContext } from '../../lib/deviceList/deviceListClient';
import { DeviceListView } from '../devices/list/DeviceListView';
import AccessDenied from '../shared/AccessDenied';
import SecurityStatCard from '../security/SecurityStatCard';
import { useListAccessDenied, useSecuritySummary } from '../security/securityDeviceList';
import {
  ONEDRIVE_DEFAULT_COLUMNS,
  ONEDRIVE_INCLUDE,
  ONEDRIVE_LIST_ID,
  onedriveColumns,
  onedriveFilterFields,
  onedrivePreset,
  onedriveQuickFilters,
} from './onedriveDeviceList';

type Stats = { total: number; signedIn: number; kfmProtected: number; withDrift: number };

/** The page's endpoint; its `stats` count every device with a reported state in the switcher's scope. */
const STATS_PATH = '/onedrive/state';
const LIST_TEST_ID = 'onedrive-list';

function parseStats(body: unknown): Stats | null {
  const stats = (body as { stats?: Partial<Stats> } | null)?.stats;
  if (!stats) return null;
  const { total, signedIn, kfmProtected, withDrift } = stats;
  return [total, signedIn, kfmProtected, withDrift].every((n) => typeof n === 'number')
    ? (stats as Stats)
    : null;
}

/**
 * The OneDrive page: four tiles over the shared device list, one row per
 * device that reported a OneDrive state (`onedrive` projection, locked preset
 * `onedrive.reported equals true`). The tiles count the whole scope; the
 * list's filters do not narrow them. The page offers no device action.
 */
export function OneDriveFleetPage() {
  const { t } = useTranslation('common');
  const { summary, errorKind, error, reload } = useSecuritySummary(STATS_PATH, parseStats, 'OneDriveFleetPage');
  const [listDenied, setListDenied] = useListAccessDenied();
  const currentOrgId = useOrgStore((state) => state.currentOrgId);
  const context = useMemo<DeviceListContext>(
    () => (currentOrgId ? { scope: 'org', orgId: currentOrgId } : { scope: 'all' }),
    [currentOrgId],
  );

  const preset = useMemo(() => onedrivePreset(t), [t]);
  const columns = useMemo(() => onedriveColumns(t), [t]);
  const filterFields = useMemo(() => onedriveFilterFields(t), [t]);
  const quickFilters = useMemo(() => onedriveQuickFilters(t), [t]);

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
          // Every reporting device is the denominator, as the server counts it (#2336).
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

      <DeviceListView
        listId={ONEDRIVE_LIST_ID}
        label={preset.label}
        context={context}
        preset={preset}
        include={ONEDRIVE_INCLUDE}
        extraColumns={columns}
        defaultColumns={ONEDRIVE_DEFAULT_COLUMNS}
        filterFields={filterFields}
        quickFilters={quickFilters}
        handlers={{}}
        onAccessDenied={setListDenied}
        messagingEnabled={ENABLE_ENDPOINT_MESSAGING}
        emptyState={
          <p className="px-6 py-8 text-center text-sm text-muted-foreground" data-testid="onedrive-empty">
            {t('common:longTail.onedrive.empty')}
          </p>
        }
        testId={LIST_TEST_ID}
      />
    </div>
  );
}

export default OneDriveFleetPage;
