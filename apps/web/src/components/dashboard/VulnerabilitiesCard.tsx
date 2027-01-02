import { ShieldCheck, HardDriveDownload, Info } from 'lucide-react';
import { cn } from '@/lib/utils';
import { getErrorMessage } from '@/lib/errorMessages';
import { useTranslation } from 'react-i18next';
import { formatNumber } from '@/lib/i18n/format';
import { fleetPresence } from './fleetPresence';
import { DashboardMetric } from './DashboardMetric';
import type { DashboardQueryState } from '../../hooks/useDashboardQuery';
import type { DeviceStats, VulnerabilityStats } from './types';

/**
 * Open vulnerability exposure: critical findings, known-exploited (KEV)
 * reach, and how many findings already have a patch waiting. Hidden when
 * the caller can't read /vulnerabilities/stats.
 *
 * Zero findings only means "no open vulnerabilities" once the fleet
 * denominator is known to be non-zero — "we scanned and found nothing" and
 * "we never looked" are opposite facts (#3613).
 */
export default function VulnerabilitiesCard({
  vulns,
  devices,
}: {
  vulns: DashboardQueryState<VulnerabilityStats>;
  devices: DashboardQueryState<DeviceStats>;
}) {
  const { t } = useTranslation('common');

  if (vulns.unavailable) return null;

  if (vulns.isLoading) {
    return (
      <div className="rounded-lg border bg-card p-5 shadow-xs" data-testid="dashboard-vulnerabilities-card">
        <div className="skeleton mb-4 h-4 w-28 rounded" />
        <div className="space-y-2.5">
          {[1, 2, 3].map((i) => (
            <div key={i} className="skeleton h-5 w-full" />
          ))}
        </div>
      </div>
    );
  }

  // Visible failure state — a 500 must not look like the permission-hide.
  if (vulns.error && !vulns.data) {
    return (
      <div className="rounded-lg border bg-card p-5 shadow-xs" data-testid="dashboard-vulnerabilities-card">
        <DashboardMetric metric="vuln.title" className="text-sm font-semibold no-underline transition-colors hover:text-primary">
          {t('dashboard.vuln.title')}
        </DashboardMetric>
        <p className="mt-3 text-xs text-muted-foreground">{getErrorMessage(vulns.error)}</p>
      </div>
    );
  }

  const data = vulns.data;
  if (!data) return null;

  const presence = fleetPresence(devices);
  const noFindings = data.totalFindings === 0;

  const renderNoFindings = () => {
    if (presence === 'loading') {
      return (
        <div className="flex flex-col items-center gap-2.5 py-5" data-testid="dashboard-vuln-pending">
          <div className="skeleton h-10 w-10 rounded-full" />
          <div className="skeleton h-3.5 w-40 rounded" />
        </div>
      );
    }

    if (presence === 'none') {
      return (
        <div className="flex flex-col items-center py-5 text-center" data-testid="dashboard-vuln-no-devices">
          <div className="mb-2.5 rounded-full bg-muted p-2.5">
            <HardDriveDownload className="h-5 w-5 text-muted-foreground" aria-hidden="true" />
          </div>
          <p className="text-sm font-medium text-foreground">{t('dashboard.vuln.noDevicesTitle')}</p>
          <p className="mt-0.5 text-xs text-muted-foreground">{t('dashboard.vuln.noDevicesHint')}</p>
        </div>
      );
    }

    if (presence === 'unknown') {
      return (
        <div className="flex flex-col items-center py-5 text-center" data-testid="dashboard-vuln-coverage-unknown">
          <div className="mb-2.5 rounded-full bg-muted p-2.5">
            <Info className="h-5 w-5 text-muted-foreground" aria-hidden="true" />
          </div>
          <p className="text-sm font-medium text-foreground">{t('dashboard.vuln.noneReported')}</p>
          <p className="mt-0.5 text-xs text-muted-foreground">{t('dashboard.vuln.coverageUnknown')}</p>
        </div>
      );
    }

    return (
      <div className="flex flex-col items-center py-5 text-center" data-testid="dashboard-vuln-all-clear">
        <div className="mb-2.5 rounded-full bg-success/10 p-2.5">
          <ShieldCheck className="h-5 w-5 text-success" />
        </div>
        <p className="text-sm font-medium text-foreground">{t('dashboard.vuln.allClear')}</p>
      </div>
    );
  };

  return (
    <div className="rounded-lg border bg-card p-5 shadow-xs" data-testid="dashboard-vulnerabilities-card">
      <div className="mb-3 flex items-center justify-between">
        <DashboardMetric metric="vuln.title" className="text-sm font-semibold no-underline transition-colors hover:text-primary">
          {t('dashboard.vuln.title')}
        </DashboardMetric>
        {!noFindings && (
          <span className="text-xs tabular-nums text-muted-foreground">
            <DashboardMetric metric="vuln.openFindings">
              {t('dashboard.vuln.totalOpen', { count: data.openFindings, formatted: formatNumber(data.openFindings) })}
            </DashboardMetric>
          </span>
        )}
      </div>

      {noFindings ? (
        renderNoFindings()
      ) : (
        <dl className="space-y-2.5">
          <div className="flex items-center justify-between gap-3">
            <dt className="flex items-center gap-1.5 text-sm text-foreground/80">
              <span
                className={cn('h-2 w-2 rounded-full', data.criticalOpen > 0 ? 'bg-destructive' : 'bg-chart-neutral')}
                aria-hidden="true"
              />
              {t('dashboard.vuln.criticalOpen')}
            </dt>
            <dd className={cn('text-sm font-semibold tabular-nums', data.criticalOpen > 0 && 'text-destructive')}>
              <DashboardMetric metric="vuln.criticalOpen">{formatNumber(data.criticalOpen)}</DashboardMetric>
            </dd>
          </div>

          <div className="flex items-center justify-between gap-3">
            <dt className="flex items-center gap-1.5 text-sm text-foreground/80">
              <span
                className={cn('h-2 w-2 rounded-full', data.kevCveCount > 0 ? 'bg-warning-strong' : 'bg-chart-neutral')}
                aria-hidden="true"
              />
              {t('dashboard.vuln.kev')}
            </dt>
            <dd className="text-sm tabular-nums text-muted-foreground">
              <DashboardMetric metric="vuln.kevCves">
                {t('dashboard.vuln.kevCves', { count: data.kevCveCount, formatted: formatNumber(data.kevCveCount) })}
              </DashboardMetric>
              {' · '}
              <DashboardMetric metric="vuln.kevDevices">
                {t('dashboard.vuln.kevDevices', { count: data.kevDeviceCount, formatted: formatNumber(data.kevDeviceCount) })}
              </DashboardMetric>
            </dd>
          </div>

          <div className="flex items-center justify-between gap-3">
            <dt className="flex items-center gap-1.5 text-sm text-foreground/80">
              <span className="h-2 w-2 rounded-full bg-success" aria-hidden="true" />
              {t('dashboard.vuln.patchReady')}
            </dt>
            <dd className="text-sm font-semibold tabular-nums">
              <DashboardMetric metric="vuln.patchReady">{formatNumber(data.patchReadyFindingCount)}</DashboardMetric>
            </dd>
          </div>
        </dl>
      )}

      {!noFindings && (data.openFindings > 0 || data.criticalOpen > 0 || data.patchReadyFindingCount > 0) && (
        <div className="mt-3 flex flex-wrap gap-x-4 gap-y-1 border-t border-border/60 pt-3 text-xs text-muted-foreground">
          {data.openFindings > 0 && (
            <DashboardMetric metric="vuln.viewOpen">{t('dashboard.vuln.viewOpen')}</DashboardMetric>
          )}
          {data.criticalOpen > 0 && (
            <DashboardMetric metric="vuln.viewCritical">{t('dashboard.vuln.viewCritical')}</DashboardMetric>
          )}
          {data.patchReadyFindingCount > 0 && (
            <DashboardMetric metric="vuln.viewPatchReady">{t('dashboard.vuln.viewPatchReady')}</DashboardMetric>
          )}
        </div>
      )}
    </div>
  );
}
