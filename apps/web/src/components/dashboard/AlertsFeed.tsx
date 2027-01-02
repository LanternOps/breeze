import { useEffect, useState } from 'react';
import { AlertTriangle, AlertCircle, Info, XCircle, CheckCircle2, ChevronRight, EyeOff, HardDriveDownload } from 'lucide-react';
import { resolveAlertTitle } from '@breeze/shared';
import { cn } from '@/lib/utils';
import { getErrorMessage, getErrorTitle } from '@/lib/errorMessages';
import { formatTimeAgo } from '@/lib/formatTime';
import { formatNumber } from '@/lib/i18n/format';
import { useTranslation } from 'react-i18next';
import { navigateTo } from '@/lib/navigation';
import { EntityLink, entityHref } from '@/components/shared/EntityLink';
import ReadFailed from '@/components/shared/ReadFailed';
import { StateRegion } from '@/components/shared/states/StateRegion';
import { ActionMenu, type ActionMenuItem } from '@/components/shared/ActionMenu';
import { useOpensRecords } from '../../hooks/useOpensRecords';
import { usePermissions } from '../../lib/permissions';
import AlertActionDialogs from '../alerts/AlertActionDialogs';
import { useAlertActions, type ActionableAlert } from '../alerts/useAlertActions';
import { severityConfig, severityOrder, type AlertSeverity } from '../alerts/alertConfig';
import AlertSubjectChip, { isDeviceAlert } from '../alerts/AlertSubjectChip';
import { coverageVerdict, useMonitorCoverage } from '../monitoring/useMonitorCoverage';
import { fleetPresence } from './fleetPresence';
import { DashboardMetric } from './DashboardMetric';
import { metricHref } from './dashboardLinks';
import type { DashboardQueryState } from '../../hooks/useDashboardQuery';
import type { AlertsFeedData, AlertsSummary, DeviceStats } from './types';

/** Colours come from the Alerts page (`severityConfig`); the icon is this panel's own. */
const severityIcon: Record<AlertSeverity, typeof Info> = {
  critical: XCircle,
  high: AlertCircle,
  medium: AlertTriangle,
  low: Info,
  info: Info,
};

const toSeverity = (value: string | null | undefined): AlertSeverity => {
  const key = value?.toLowerCase();
  return severityOrder.find((severity) => severity === key) ?? 'low';
};

/** How often an empty feed asks again whether a monitor watches. The feed itself is read every minute. */
const COVERAGE_MAX_AGE = 5 * 60_000;

/**
 * The triage feed: only active/acknowledged alerts appear (the query
 * filters server-side); a row opens its alert. Hidden when the
 * caller can't read alerts — an empty success state on a 403 would be a
 * false health claim.
 *
 * An empty feed is only "all clear" once the fleet denominator is known to be
 * non-zero — see `fleetPresence` (#3613) — and a monitor watches the devices
 * of every organization in view.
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
  const { t } = useTranslation(['common', 'alerts']);
  const { can } = usePermissions();
  const opens = useOpensRecords();
  // What an action made of an alert, until the feed is read again.
  const [changed, setChanged] = useState<{ of: AlertsFeedData | null; status: Record<string, string> }>({ of: null, status: {} });
  const actions = useAlertActions<ActionableAlert>({
    refresh: onRetry,
    patchAlert: (id, { status }) => {
      if (typeof status !== 'string') return;
      setChanged((prev) => ({ of: alerts.data, status: { ...(prev.of === alerts.data ? prev.status : {}), [id]: status } }));
    },
  });
  // Another organization was chosen: a question about an alert of the one before is over.
  const { cancelQuestions } = actions;
  useEffect(() => { if (alerts.staleScope) cancelQuestions(); }, [alerts.staleScope, cancelQuestions]);

  const presence = fleetPresence(devices);
  const empty = !alerts.isLoading && !alerts.staleScope && alerts.data?.rows.length === 0;
  const coverage = useMonitorCoverage({
    enabled: empty && presence === 'present',
    refreshToken: Math.floor((alerts.updatedAt ?? 0) / COVERAGE_MAX_AGE),
  });
  const verdict = coverageVerdict(coverage);

  const menuItems = (alert: ActionableAlert): ActionMenuItem[] => {
    const active = alert.status === 'active';
    if (!active && alert.status !== 'acknowledged') return [];
    const disabled = actions.submittingIds.has(alert.id);
    return [
      ...(active && can('alerts', 'acknowledge')
        ? [{ id: 'acknowledge', label: t('alerts:alertList.acknowledge'), disabled, onSelect: () => void actions.acknowledge(alert) }]
        : []),
      ...(can('alerts', 'write')
        ? [
            { id: 'resolve', label: t('alerts:alertList.resolve'), hint: t('alerts:alertList.closeThisAlertMarksTheIssueAs'), disabled, onSelect: () => actions.requestResolve(alert) },
            { id: 'suppress', label: t('alerts:alertList.suppress'), hint: t('alerts:alertList.silenceThisAlertStopsNotificationsWithoutResolving'), disabled, onSelect: () => actions.requestSuppress(alert) },
            { id: 'dismiss', label: t('alerts:alertList.dismiss'), hint: t('alerts:alertList.dismissHint'), tone: 'destructive' as const, separatorBefore: true, disabled, onSelect: () => actions.requestDismiss(alert) },
          ]
        : []),
    ];
  };

  if (alerts.unavailable) return null;

  const open = summary.data?.openBySeverity;
  const counts = open
    ? ([
        { key: 'critical', metric: 'alerts.criticalCount', count: open.critical, label: t('dashboard.stats.critical') },
        { key: 'high', metric: 'alerts.highCount', count: open.high, label: t('dashboard.stats.high') },
        { key: 'medium', metric: 'alerts.mediumCount', count: open.medium, label: t('dashboard.stats.medium') },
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
          <span className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs tabular-nums text-muted-foreground">
            {counts.map((entry) => (
              <span key={entry.key} className="inline-flex items-center gap-1.5 whitespace-nowrap">
                <span className={cn('h-2 w-2 rounded-full', severityConfig[entry.key].dotColor)} aria-hidden="true" />
                <DashboardMetric metric={entry.metric} label={entry.label}>{formatNumber(entry.count)}</DashboardMetric>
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

  // An empty feed says nothing about fleet health until the device count and
  // the monitors are known. Only devices that are all watched earn the green
  // all-clear; the other states report what we actually know instead of asserting health.
  const renderEmpty = () => {
    if (presence === 'loading' || (presence === 'present' && verdict === null)) {
      return (
        <div
          className="flex h-40 flex-col items-center justify-center gap-2"
          data-state-loading=""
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

    if (presence === 'unknown' || verdict === 'unknown') {
      return (
        <div
          className="flex h-40 flex-col items-center justify-center gap-2 text-center"
          data-testid="dashboard-alerts-empty-coverage-unknown"
        >
          <div className="rounded-full bg-muted p-2.5">
            <Info className="h-5 w-5 text-muted-foreground" aria-hidden="true" />
          </div>
          <p className="text-sm font-medium text-foreground/80">{t('dashboard.alerts.noActiveAlerts')}</p>
          {presence === 'present' && coverage.state === 'failed'
            ? <ReadFailed message={t('alerts:monitorCoverage.unknown')} onRetry={coverage.retry} />
            : <p className="text-xs text-muted-foreground">{presence === 'unknown' ? t('dashboard.alerts.deviceStatusUnavailable') : t('alerts:monitorCoverage.unknown')}</p>}
        </div>
      );
    }

    if (verdict !== 'all') {
      const without = coverage.rows.filter((row) => row.watched === 'no').length;
      const maySetUp = can('alerts', 'write');
      return (
        <div
          className="flex min-h-40 flex-col items-center justify-center gap-2 text-center"
          data-testid={verdict === 'none' ? 'dashboard-alerts-nothing-watched' : 'dashboard-alerts-partly-watched'}
        >
          <div className="rounded-full bg-muted p-2.5">
            <EyeOff className="h-5 w-5 text-muted-foreground" aria-hidden="true" />
          </div>
          <p className="text-sm font-medium text-foreground/80">
            {verdict === 'none' ? t('alerts:monitorCoverage.noneTitle') : t('alerts:monitorCoverage.someTitle', {
              count: without, without: formatNumber(without), total: formatNumber(coverage.rows.length),
            })}
          </p>
          <p className="max-w-sm text-xs text-muted-foreground">
            {verdict === 'some' ? t('alerts:monitorCoverage.someDescription')
              : maySetUp ? t('alerts:monitorCoverage.noneDescription') : t('alerts:monitorCoverage.noneAskAdministrator')}
          </p>
          {maySetUp && (
            <a href="/alerts/monitors" className="text-xs font-medium text-primary transition-colors hover:text-primary/80">
              {t('alerts:alertsPage.setUpMonitors')}
            </a>
          )}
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
        <StateRegion label={t('dashboard.attention.title')}>{renderEmpty()}</StateRegion>
      ) : (
        <div className="-mx-2 divide-y divide-border/60">
          {rows.map((alert) => {
            const severity = toSeverity(alert.severity);
            const config = severityConfig[severity];
            const Icon = severityIcon[severity];
            const title = resolveAlertTitle(
              alert.title || alert.message,
              alert.subjectName || alert.deviceName || alert.deviceHostname,
              t('dashboard.alerts.fallbackTitle'),
            );
            const timestamp = alert.triggeredAt || alert.createdAt;
            const status = (changed.of === alerts.data && changed.status[alert.id]) || alert.status;
            const items = menuItems({ id: alert.id, title, status });
            const inner = (
              <>
                <span className={cn('flex h-8 w-8 shrink-0 items-center justify-center rounded-md', config.bg)}>
                  <Icon className={cn('h-4 w-4', config.color)} aria-hidden="true" />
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
                        id={isDeviceAlert(alert) && can('devices', 'read') ? alert.deviceId ?? '' : ''}
                        name={alert.deviceName || alert.deviceHostname || t('states.unknown')}
                        tone="muted"
                      />
                    )}
                    {showOrg && alert.orgName && (
                      <>
                        {' · '}
                        <EntityLink kind="org" id={opens.org ? alert.orgId ?? '' : ''} name={alert.orgName} tone="muted" />
                      </>
                    )}
                    {status !== 'active' && (
                      <>{' · '}<span>{t(/* i18n-dynamic */ `alerts:alertDetails.status.${status}`, { defaultValue: status })}</span></>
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
                {items.length > 0 && (
                  // The menu belongs to the alert: a click there never opens the row.
                  <span role="presentation" className="shrink-0" onClick={(event) => event.stopPropagation()}>
                    <ActionMenu
                      label={t('common:list.row.menuLabel', { name: title })}
                      items={items}
                      testId={`dashboard-alert-menu-${alert.id}`}
                      triggerClassName="inline-flex h-8 w-8 items-center justify-center rounded-md text-muted-foreground transition hover:bg-muted hover:text-foreground"
                    />
                  </span>
                )}
                <ChevronRight className="h-4 w-4 shrink-0 text-muted-foreground/0 transition-colors group-hover:text-muted-foreground" aria-hidden="true" />
              </div>
            );
          })}
        </div>
      )}
      <AlertActionDialogs actions={actions} />
    </div>
  );
}
