import { useTranslation } from 'react-i18next';
import { formatNumber } from '@/lib/i18n/format';
import AccessDenied from '../shared/AccessDenied';
import HashLink from '../shared/HashLink';
import ReadFailed from '../shared/ReadFailed';
import { useRead } from '../shared/states/useRead';
import { MAX_COVERED_DEVICES, loadCoveredDevices } from './MonitorActivityTab';

/**
 * How many devices the monitor covers right now (#5289), as the link to the
 * list of them on the Activity tab. Both read `GET /monitor-definitions/:id/devices`,
 * so the number and the list are the same rows.
 */
export default function MonitorDevicesLink({ monitorId, onOpen }: { monitorId: string; onOpen(): void }) {
  const { t } = useTranslation('monitoring');
  const { data, error, reload, loading } = useRead(`/monitor-definitions/${monitorId}/devices`, loadCoveredDevices);
  if (error?.kind === 'forbidden') return <AccessDenied testId="monitor-devices-denied" />;
  if (error) {
    // Never "no devices": it would say of a monitor that runs that it runs nowhere.
    return <ReadFailed message={t('devices.errors.fetch')} onRetry={reload} retrying={loading} testId="monitor-devices-failed" />;
  }
  if (!data) return <p className="text-sm text-muted-foreground" data-state-loading="">{t('editor.loading')}</p>;
  const { devices, hasMore } = data;
  if (devices.length === 0) {
    return (
      <p className="text-sm text-muted-foreground">
        {hasMore ? t('devices.noneOfFirst', { formatted: formatNumber(MAX_COVERED_DEVICES) }) : t('devices.empty')}
      </p>
    );
  }
  return (
    <HashLink
      hash="activity"
      data-testid="monitor-devices-link"
      onClick={(event) => {
        if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
        // The editor opens it: its hash may hold more than the tab.
        event.preventDefault();
        onOpen();
      }}
      className="inline-block text-sm font-medium text-primary hover:underline"
    >
      {hasMore
        ? t('devices.countAtLeast', { formatted: formatNumber(devices.length) })
        : t('devices.count', { formatted: formatNumber(devices.length) })}
    </HashLink>
  );
}
