import type { TFunction } from 'i18next';
import { useTranslation } from 'react-i18next';
import '../../lib/i18n';
import { cn } from '@/lib/utils';
import { formatDateTime } from '@/lib/dateTimeFormat';
import { useDeviceTimezone } from '../devices/deviceTimezone';

function untilText(t: TFunction<'alerts'>, suppressedUntil: string | null, timeZone: string | undefined): string {
  if (!suppressedUntil) return t('alertActions.suppressedForever');
  const date = formatDateTime(suppressedUntil, { timeZone });
  // Between the end and the moment the server reopens the alert.
  return new Date(suppressedUntil).getTime() <= Date.now()
    ? t('alertActions.suppressionPassed', { date })
    : t('alertActions.suppressedUntil', { date });
}

/**
 * Until when a suppressed alert stays suppressed, that it has no end (`null`), or that the end has passed.
 * Nothing for any other status, or when the answer did not carry the field.
 */
export default function AlertSuppressedUntil({ status, suppressedUntil, className }: {
  status?: string;
  suppressedUntil?: string | null;
  className?: string;
}) {
  const { t } = useTranslation('alerts');
  const timeZone = useDeviceTimezone();
  if (status !== 'suppressed' || suppressedUntil === undefined) return null;
  return (
    <p data-testid="alert-suppressed-until" className={cn('text-xs text-muted-foreground', className)}>
      {untilText(t, suppressedUntil, timeZone)}
    </p>
  );
}
