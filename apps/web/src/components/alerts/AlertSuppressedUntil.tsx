import { useTranslation } from 'react-i18next';
import '../../lib/i18n';
import { cn } from '@/lib/utils';
import { formatDateTime } from './alertConfig';

/**
 * Until when a suppressed alert stays suppressed, or that it has no end (`null`).
 * Nothing for any other status, or when the answer did not carry the field.
 */
export default function AlertSuppressedUntil({ status, suppressedUntil, className }: {
  status?: string;
  suppressedUntil?: string | null;
  className?: string;
}) {
  const { t } = useTranslation('alerts');
  if (status !== 'suppressed' || suppressedUntil === undefined) return null;
  return (
    <p data-testid="alert-suppressed-until" className={cn('text-xs text-muted-foreground', className)}>
      {suppressedUntil
        ? t('alertActions.suppressedUntil', { date: formatDateTime(suppressedUntil) })
        : t('alertActions.suppressedForever')}
    </p>
  );
}
