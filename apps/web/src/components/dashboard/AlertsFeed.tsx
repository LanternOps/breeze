import { AlertTriangle, AlertCircle, Info, XCircle, CheckCircle2, ChevronRight, HardDriveDownload } from 'lucide-react';
import { resolveAlertTitle } from '@breeze/shared';
import { cn } from '@/lib/utils';
import { getErrorMessage, getErrorTitle } from '@/lib/errorMessages';
import { formatTimeAgo } from '@/lib/formatTime';
import { formatNumber } from '@/lib/i18n/format';
import { useTranslation } from 'react-i18next';
import { navigateTo } from '@/lib/navigation';
import { EntityLink, entityHref } from '@/components/shared/EntityLink';
import AlertSubjectChip, { isDeviceAlert } from '../alerts/AlertSubjectChip';
import { fleetPresence } from './fleetPresence';
import { DashboardMetric } from './DashboardMetric';
import { metricHref } from './dashboardLinks';
import type { DashboardQueryState } from '../../hooks/useDashboardQuery';
import type { AlertsFeedData, AlertsSummary, DeviceStats } from './types';

const severityConfig: Record<string, { icon: typeof Info; chipClass: string; iconClass: string }> = {
  critical: { icon: XCircle, chipClass: 'bg-destructive/10', iconClass: 'text-destructive' },
  high: { icon: AlertCircle, chipClass: 'bg-destructive/10', iconClass: 'text-destructive' },
  medium: { icon: AlertTriangle, chipClass: 'bg-warning/15', iconClass: 'text-warning-strong' },
  low: { icon: Info, chipClass: 'bg-muted', iconClass: 'text-muted-foreground' },
  info: { icon: Info, chipClass: 'bg-muted', iconClass: 'text-muted-foreground' },
};

/**
 * The triage feed: only active/acknowledged alerts appear (the query
 * filters server-side); a row opens its alert. Hidden when the
 * caller can't read alerts — an empty success state on a 403 would be a
 * false health claim.
 *
 * An empty feed is only "all clear" once the fleet denominator is known to be
 * non-zero — see `fleetPresence` (#3613).
 */
export default function AlertsFeed({
  alerts,
  summary,
  devices,
  showOrg,
  onRetry,
}: {
  alerts: DashboardQueryState<AlertsFeedData>;
  summary: DashboardQueryState<AlertsSummary>;
  devices: DashboardQueryState<DeviceStats>;
  showOrg: boolean;
  onRetry: () => void;
}) {
  const { t } = useTranslation('common');

  if (alerts.unavailable) return null;

  const open = summary.data?.openBySeverity;
  const counts = open
    ? ([
        { key: 'critical', metric: 'alerts.criticalCount', count: open.critical, label: t('dashboard.stats.critical'), dot: 'bg-destructive' },
        { key: 'high', metric: 'alerts.highCount', count: open.high, label: t('dashboard.stats.high'), dot: 'bg-warning-strong' },
        { key: 'medium', metric: 'alerts.mediumCount', count: open.medium, label: t('dashboard.stats.medium'), dot: 'bg-warning' },
      ] as const).filter((entry) => entry.count > 0)
    : [];
  const rows = alerts.data?.rows ?? [];
  const total = alerts.data?.total ?? null;

  const header = (
    <div className="mb-3 flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <h3 data-testid="dashboard-recent-alerts-heading" className="text-sm font-semibold">
          {t('dashboard.attention.title')}
        </h3>
        {counts.length > 0 && (
          <span className="flex items-center gap-3 text-xs tabular-nums text-muted-foreground">
            {counts.map((entry) => (
              <span key={entry.key} className="inline-flex items-center gap-1.5" title={entry.label}>
                <span className={cn('h-2 w-2 rounded-full', entry.dot)} aria-hidden="true" />
                <span className="sr-only">{entry.label}</span>
                <DashboardMetric metric={entry.metric}>{entry.count}</DashboardMetric>
              </span>
            ))}
          </span>
        )}
      </div>
      <div className="flex items-baseline gap-3 text-xs">
        {total !== null && total > rows.length && (
          <span className="tabular-nums text-muted-foreground">
            <DashboardMetric metric="alerts.shownOfTotal">
              {t('dashboard.alerts.shownOfTotal', { shown: formatNumber(rows.length), total: formatNumber(total) })}
            </DashboardMetric>
          </span>
        )}
        <a href={metricHref('alerts.shownOfTotal') ?? '/alerts'} className="font-medium text-primary transition-colors hover:text-primary/80">
          {t('dashboard.alerts.viewAll')}
        </a>
      </div>
    </div>
  );

  if (alerts.isLoading) {
    return (
      <div className="rounded-lg border bg-card p-5 shadow-xs">
        {header}
        <div className="space-y-1">
          {[1, 2, 3, 4, 5].map((i) => (
            <div key={i} className="flex items-center gap-3 px-1 py-2.5">
              <div className="skeleton h-8 w-8 rounded-md" />
              <div className="flex-1 space-y-1.5">
                <div className="skeleton h-3.5 w-3/4" />
                <div className="skeleton h-3 w-1/2" />
              </div>
            </div>
          ))}
        </div>
      </div>
    );
  }

  if (alerts.error && !alerts.data) {
    return (
      <div className="rounded-lg border bg-card p-5 shadow-xs">
        {header}
        <div className="flex flex-col items-center justify-center py-8 text-center">
          <div className="mb-3 rounded-full bg-destructive/10 p-3">
            <AlertCircle className="h-5 w-5 text-destructive" />
          </div>
          <p className="mb-1 text-sm font-medium text-foreground">{getErrorTitle(alerts.error)}</p>
          <p className="mb-3 text-xs text-muted-foreground">{getErrorMessage(alerts.error)}</p>
          <button onClick={onRetry} className="text-xs font-medium text-primary hover:underline">
            {t('actions.retry')}
          </button>
        </div>
      </div>
    );
  }

  const presence = fleetPresence(devices);

  // An empty feed says nothing about fleet health until the device count is
  // known. Only `present` earns the green all-clear; the other three states
  // report what we actually know instead of asserting health.
  const renderEmpty = () => {
    if (presence === 'loading') {
      return (
        <div
          className="flex h-40 flex-col items-center justify-center gap-2"
          data-testid="dashboard-alerts-empty-pending"
        >
          <div className="skeleton h-10 w-10 rounded-full" />
          <div className="skeleton h-3.5 w-40 rounded" />
        </div>
      );
    }

    if (presence === 'none') {
      return (
        <div
          className="flex h-40 flex-col items-center justify-center gap-2 text-center"
          data-testid="dashboard-alerts-empty-no-devices"
        >
          <div className="rounded-full bg-muted p-2.5">
            <HardDriveDownload className="h-5 w-5 text-muted-foreground" aria-hidden="true" />
          </div>
          <p className="text-sm font-medium text-foreground/80">{t('dashboard.alerts.noDevicesTitle')}</p>
          <p className="text-xs text-muted-foreground">{t('dashboard.alerts.noDevicesHint')}</p>
        </div>
      );
    }

    if (presence === 'unknown') {
      return (
        <div
          className="flex h-40 flex-col items-center justify-center gap-2 text-center"
          data-testid="dashboard-alerts-empty-coverage-unknown"
        >
          <div className="rounded-full bg-muted p-2.5">
            <Info className="h-5 w-5 text-muted-foreground" aria-hidden="true" />
          </div>
          <p className="text-sm font-medium text-foreground/80">{t('dashboard.alerts.noActiveAlerts')}</p>
          <p className="text-xs text-muted-foreground">{t('dashboard.alerts.deviceStatusUnavailable')}</p>
        </div>
      );
    }

    return (
      <div className="flex h-40 flex-col items-center justify-center gap-2 text-center" data-testid="dashboard-alerts-all-clear">
        <div className="rounded-full bg-success/10 p-2.5">
          <CheckCircle2 className="h-5 w-5 text-success" />
        </div>
        <p className="text-sm font-medium text-foreground/80">{t('dashboard.alerts.allClear')}</p>
        <p className="text-xs text-muted-foreground">{t('dashboard.alerts.empty')}</p>
      </div>
    );
  };

  return (
    <div className="rounded-lg border bg-card p-5 shadow-xs">
      {header}
      {rows.length === 0 ? (
        renderEmpty()
      ) : (
        <div className="-mx-2 divide-y divide-border/60">
          {rows.map((alert) => {
            const config = severityConfig[alert.severity?.toLowerCase()] ?? severityConfig.low;
            const Icon = config.icon;
            const title = resolveAlertTitle(
              alert.title || alert.message,
              alert.subjectName || alert.deviceHostname,
              t('dashboard.alerts.fallbackTitle'),
            );
            const timestamp = alert.triggeredAt || alert.createdAt;
            const inner = (
              <>
                <span className={cn('flex h-8 w-8 shrink-0 items-center justify-center rounded-md', config.chipClass)}>
                  <Icon className={cn('h-4 w-4', config.iconClass)} aria-hidden="true" />
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-sm font-medium">
                    <EntityLink kind="alert" id={alert.id} name={title} />
                  </span>
                  <span className="block truncate text-xs text-muted-foreground">
                    {alert.ownerKind && alert.ownerKind !== 'device' ? (
                      <AlertSubjectChip {...alert} />
                    ) : (
                      <EntityLink
                        kind="device"
                        id={isDeviceAlert(alert) ? alert.deviceId ?? '' : ''}
                        name={alert.deviceHostname || t('states.unknown')}
                        tone="muted"
                      />
                    )}
                    {showOrg && alert.orgName && (
                      <>
                        {' · '}
                        <EntityLink kind="org" id={alert.orgId ?? ''} name={alert.orgName} tone="muted" />
                      </>
                    )}
                  </span>
                </span>
                <span className="shrink-0 text-xs tabular-nums text-muted-foreground">
                  {timestamp ? formatTimeAgo(timestamp) : ''}
                </span>
              </>
            );
            const rowClass =
              'flex items-center gap-3 rounded-md px-2 py-2.5 transition-colors';
            // The row is a div (not an <a>) so the title, subject and org links
            // inside it are never nested anchors; the title link provides
            // keyboard access.
            return (
              <div
                key={alert.id}
                className={cn(rowClass, 'group cursor-pointer hover:bg-muted/40')}
                onClick={() => void navigateTo(entityHref('alert', alert.id))}
              >
                {inner}
                <ChevronRight className="h-4 w-4 shrink-0 text-muted-foreground/0 transition-colors group-hover:text-muted-foreground" aria-hidden="true" />
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
