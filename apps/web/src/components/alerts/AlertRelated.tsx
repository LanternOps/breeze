import { useTranslation } from 'react-i18next';
import { fillDevicePlaceholders } from '@breeze/shared';
import { cn } from '@/lib/utils';
import '../../lib/i18n';
import { useMlFeatureFlags } from '../../hooks/useMlFeatureFlags';
import { fetchWithAuth } from '../../stores/auth';
import { EntityLink } from '../shared/EntityLink';
import ReadFailed from '../shared/ReadFailed';
import { readBody, useRead } from '../shared/states/useRead';
import { formatDateTime, severityConfig, statusConfig, type AlertSeverity, type AlertStatus } from './alertConfig';

type RelatedAlert = { id: string; title: string; severity: AlertSeverity; status: AlertStatus; triggeredAt: string; context?: unknown };

/** The device as the alert recorded it: this answer names it nowhere else. */
function recordedDevice(alert: RelatedAlert): string | null {
  const context = (alert.context ?? {}) as Record<string, unknown>;
  const name = context.deviceName ?? context.hostname;
  return typeof name === 'string' && name ? name : null;
}

async function loadRelated(url: string, signal: AbortSignal): Promise<RelatedAlert[]> {
  const body = await readBody<{ relatedAlerts?: unknown }>(await fetchWithAuth(url, { signal }));
  if (!Array.isArray(body?.relatedAlerts)) throw new Error('related alerts: malformed answer');
  return body.relatedAlerts as RelatedAlert[];
}

/**
 * The alerts that were paired with this one. The answer holds the direct pairs only, so the
 * group in the list can have more members. Nothing when there are none, or while correlation is off.
 */
export default function AlertRelated({ alertId, orgId }: { alertId: string; orgId: string }) {
  const { t } = useTranslation('alerts');
  const flags = useMlFeatureFlags(orgId);
  const on = flags.loaded && !flags.isDisabled('ml.alert_correlation.enabled');
  const { data, error, reload } = useRead(on ? `/alerts/${alertId}/correlations` : null, loadRelated);
  if (!error && !data?.length) return null;
  return (
    <section data-testid="alert-related" aria-labelledby="alert-related-heading" className="rounded-lg border bg-card p-6 shadow-xs">
      <h3 id="alert-related-heading" className="mb-3 text-sm font-semibold text-muted-foreground">{t('alertDetailPage.directlyRelatedAlerts')}</h3>
      {error?.kind === 'forbidden' ? (
        <p className="text-sm text-muted-foreground">{t('common:shared.accessDenied.message')}</p>
      ) : error ? (
        <ReadFailed
          message={t('alertDetailPage.relatedAlertsFailed')}
          onRetry={reload}
          testId="alert-related-failed"
          retryTestId="alert-related-retry"
        />
      ) : (
        <ul className="space-y-2">
          {data!.map((alert) => (
            <li key={alert.id} className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 text-sm">
              <EntityLink kind="alert" id={alert.id} name={fillDevicePlaceholders(alert.title, recordedDevice(alert) ?? t('alertDetailPage.unknownDevice'))} className="font-medium" />
              <span className="flex flex-wrap items-center gap-2 text-xs">
                <span className={cn('rounded-full border px-2 py-0.5', severityConfig[alert.severity].bg, severityConfig[alert.severity].border, severityConfig[alert.severity].color)}>
                  {t(/* i18n-dynamic */ `alertDetailPage.severity.${alert.severity}`)}
                </span>
                <span className={cn('rounded-full border px-2 py-0.5', statusConfig[alert.status].color)}>
                  {t(/* i18n-dynamic */ `alertDetailPage.status.${alert.status}`)}
                </span>
                <span className="text-muted-foreground">{formatDateTime(alert.triggeredAt)}</span>
              </span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
