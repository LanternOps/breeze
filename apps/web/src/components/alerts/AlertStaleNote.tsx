import { useTranslation } from 'react-i18next';
import '../../lib/i18n';
import { WifiOff } from 'lucide-react';
import { cn } from '@/lib/utils';
import { formatDateTime } from '@/lib/dateTimeFormat';
import { useDeviceTimezone } from '../devices/deviceTimezone';

/** The two fields the API derives for an alert on an offline device; absent when the answer did not carry them. */
export type AlertStaleFields = {
  /** Open, and its condition gets no new readings because the device is offline. */
  stale?: boolean;
  /** When the offline device was last seen; null when unknown. */
  deviceOfflineSince?: string | null;
};

/**
 * "Device offline" with the time, for an alert that gets no new readings.
 * Nothing for an alert that is closed on screen, whatever the last answer said.
 */
export default function AlertStaleNote({ status, stale, deviceOfflineSince, explain = false, className }: AlertStaleFields & {
  status?: string;
  /** Also say what it means for the alert. */
  explain?: boolean;
  className?: string;
}) {
  const { t } = useTranslation('alerts');
  const timeZone = useDeviceTimezone();
  if (!stale || (status !== 'active' && status !== 'acknowledged')) return null;
  return (
    <div data-testid="alert-stale" className={cn('text-xs text-muted-foreground', className)}>
      <span className="inline-flex items-center gap-1 whitespace-nowrap rounded-full border bg-muted px-2 py-0.5 text-xs font-medium text-foreground">
        <WifiOff className="h-3 w-3 shrink-0" aria-hidden="true" />
        {t('alertStale.badge')}
      </span>
      {deviceOfflineSince && <p className="mt-0.5">{t('alertStale.since', { date: formatDateTime(deviceOfflineSince, { timeZone }) })}</p>}
      {explain && <p className="mt-0.5">{t('alertStale.explain')}</p>}
    </div>
  );
}
