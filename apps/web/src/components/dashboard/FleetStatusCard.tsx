import { isInMaintenance } from '../../lib/maintenanceResource';
import { CheckCircle2, WifiOff } from 'lucide-react';
import { formatTimeAgo } from '@/lib/formatTime';
import { useTranslation } from 'react-i18next';
import { cn } from '@/lib/utils';
import { formatDateTime } from '@/lib/dateTimeFormat';
import { deviceDisplayLabel } from '@/lib/deviceDisplayLabel';
import { EntityLink } from '@/components/shared/EntityLink';
import { useOpensRecords } from '../../hooks/useOpensRecords';
import { useOrgStore } from '../../stores/orgStore';
import { DeviceMenuOnDemand } from '../devices/DeviceMenu';
import type { Device } from '../devices/deviceTypes';
import SegmentedBar from './SegmentedBar';
import { DashboardMetric } from './DashboardMetric';
import type { DashboardQueryState } from '../../hooks/useDashboardQuery';
import type { AlertsSummary, DeviceStats, OfflineDevice } from './types';

/** The Offline count leaves out a device in maintenance and one that was removed. */
const countsAsGone = (device: Device) => isInMaintenance(device) || device.status === 'decommissioned';

/**
 * Fleet availability at a glance: online/offline/other split as a status
 * bar, then the most recently seen offline devices as jump-off points.
 */
export default function FleetStatusCard({
  devices,
  offline,
  alerts,
  showOrg,
  onChanged,
  wide = false,
}: {
  devices: DashboardQueryState<DeviceStats>;
  offline: DashboardQueryState<OfflineDevice[]>;
  /** "Healthy" is said only when these counts are known and show no critical or high alert. */
  alerts: DashboardQueryState<AlertsSummary>;
  /** All organizations are shown: a device says whose it is. */
  showOrg: boolean;
  /** An offline device is no longer one, by what its menu did: read the card again. */
  onChanged: () => void;
  /** The card has the whole row: its parts stand side by side where there is room. */
  wide?: boolean;
}) {
  const { t } = useTranslation('common');
  const organizations = useOrgStore((s) => s.organizations);
  const opens = useOpensRecords();

  if (devices.isLoading) {
    return (
      <div className="rounded-lg border bg-card p-5 shadow-xs" data-testid="dashboard-fleet-status">
        <div className="skeleton mb-4 h-4 w-24 rounded" />
        <div className="skeleton mb-3 h-2 w-full rounded" />
        <div className="space-y-2">
          {[1, 2, 3].map((i) => (
            <div key={i} className="skeleton h-4 w-full" />
          ))}
        </div>
      </div>
    );
  }

  const stats = devices.data;
  // A failed /devices/stats must not vanish the card: an absent card reads as
  // "nothing to report", which is the same false-negative #3613 is about. The
  // 403/404 permission-hide is the one case where disappearing is deliberate.
  if (!stats && devices.error && !devices.unavailable) {
    return (
      <div className="rounded-lg border bg-card p-5 shadow-xs" data-testid="dashboard-fleet-status">
        <DashboardMetric metric="fleet.title" className="text-sm font-semibold no-underline transition-colors hover:text-primary">
          {t('dashboard.fleetStatus.title')}
        </DashboardMetric>
        <p className="mt-3 text-xs text-muted-foreground">{t('dashboard.stats.loadFailed')}</p>
      </div>
    );
  }
  if (!stats || stats.total === 0) return null;

  const other = Math.max(stats.total - stats.online - (stats.byStatus.offline ?? 0), 0);
  const offlineExact = stats.byStatus.offline ?? 0;

  // The Offline count leaves out a device in maintenance; so do these rows.
  const offlineDevices = (offline.data ?? [])
    .filter((device) => !isInMaintenance(device))
    .sort((a, b) => (b.lastSeenAt ?? '').localeCompare(a.lastSeenAt ?? ''))
    .slice(0, 5);

  const allOnline = stats.online === stats.total;
  // Only devices in another state: nothing stands beside the bar.
  const sideBySide = wide && (allOnline || offlineExact > 0 || offlineDevices.length > 0 || (offline.error != null && !offline.data));
  // Counts of the organization the user has just left, or kept from before a
  // refresh that failed, prove nothing here.
  const open = alerts.staleScope || alerts.error ? undefined : alerts.data?.openBySeverity;
  const noSeriousAlert = open !== undefined && open.critical === 0 && open.high === 0;

  return (
    <div className="rounded-lg border bg-card p-5 shadow-xs" data-testid="dashboard-fleet-status">
      <div className="mb-3 flex items-center justify-between">
        <DashboardMetric metric="fleet.title" className="text-sm font-semibold no-underline transition-colors hover:text-primary">
          {t('dashboard.fleetStatus.title')}
        </DashboardMetric>
        <span className="text-xs font-medium tabular-nums text-muted-foreground">
          <DashboardMetric metric="fleet.headerOnline">
            {t('dashboard.fleetStatus.onlineCount', { online: stats.online, total: stats.total })}
          </DashboardMetric>
        </span>
      </div>

      <div data-testid="dashboard-fleet-parts" className={cn(sideBySide && 'md:grid md:grid-cols-2 md:items-start md:gap-8')}>
        <SegmentedBar
          data={{ devices: stats }}
          ariaLabel={t('dashboard.fleetStatus.onlineCount', { online: stats.online, total: stats.total })}
          segments={[
            { key: 'online', metric: 'fleet.legend.online', label: t('states.online'), count: stats.online, colorClass: 'bg-success' },
            { key: 'offline', metric: 'fleet.legend.offline', label: t('states.offline'), count: offlineExact, colorClass: 'bg-chart-neutral' },
            // Deliberately omitted when zero (unlike SegmentedBar's stable-legend
            // default): "Other" is rare, and a permanent 0-count legend entry
            // would beg the question of what it means.
            ...(other > 0
              ? [{ key: 'other', metric: 'fleet.legend.other' as const, label: t('dashboard.fleetStatus.other'), count: other, colorClass: 'bg-info' }]
              : []),
          ]}
        />

        {allOnline ? (
          <div className={cn('flex flex-col items-center py-5 text-center', sideBySide && 'md:py-0')}>
            <div className="mb-2.5 rounded-full bg-success/10 p-2.5">
              <CheckCircle2 className="h-5 w-5 text-success" />
            </div>
            <p className="text-sm font-medium text-foreground">{t('dashboard.fleetStatus.allOnline')}</p>
            {noSeriousAlert && (
              <p className="mt-0.5 text-xs text-muted-foreground" data-testid="dashboard-fleet-healthy">
                {t('dashboard.fleetStatus.healthy')}
              </p>
            )}
          </div>
        ) : (
          <div className={cn('mt-4 min-w-0 space-y-0.5', sideBySide && 'md:mt-0')}>
            {offline.error != null && !offline.data && (
              <p className="px-2 py-1.5 text-xs text-muted-foreground">{t('dashboard.stats.loadFailed')}</p>
            )}
            {offlineDevices.map((device) => {
              const name = deviceDisplayLabel(device.displayName, device.hostname) || t('states.unknown');
              const orgName = showOrg ? organizations?.find((org) => org.id === device.orgId)?.name : undefined;
              return (
                <div
                  key={device.id}
                  data-testid={`dashboard-offline-device-${device.id}`}
                  className="flex items-center gap-2.5 rounded-md px-2 py-1.5 text-sm transition-colors hover:bg-muted/40"
                >
                  <WifiOff className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
                  <div className="min-w-0 flex-1">
                    <div className="truncate font-medium">
                      <EntityLink kind="device" id={device.id} name={name} />
                    </div>
                    {orgName && (
                      <div className="truncate text-xs">
                        <EntityLink kind="org" id={opens.org ? device.orgId! : ''} name={orgName} tone="muted" />
                      </div>
                    )}
                  </div>
                  <span
                    className="shrink-0 text-xs tabular-nums text-muted-foreground"
                    title={device.lastSeenAt
                      ? t('dashboard.fleetStatus.lastSeenAt', { time: formatDateTime(device.lastSeenAt), interpolation: { escapeValue: false } })
                      : undefined}
                  >
                    {device.lastSeenAt ? formatTimeAgo(device.lastSeenAt) : t('dashboard.fleetStatus.neverSeen')}
                  </span>
                  <DeviceMenuOnDemand
                    deviceId={device.id}
                    name={name}
                    testId={`dashboard-offline-menu-${device.id}`}
                    onRead={(read, _asked, before) => {
                      if (!read || (before && !countsAsGone(before) && countsAsGone(read))) onChanged();
                    }}
                  />
                </div>
              );
            })}
            {offlineExact > offlineDevices.length && (
              <div className="pt-2 text-center text-xs font-medium text-primary">
                <DashboardMetric metric="fleet.viewOffline" data={{ devices: stats }}>
                  {t('dashboard.fleetStatus.viewOffline', { count: offlineExact })}
                </DashboardMetric>
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
