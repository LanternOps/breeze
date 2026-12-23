import { useTranslation } from 'react-i18next';
import { formatDate } from '@/lib/dateTimeFormat';

export function ProtectedRestorePoint({ since, timezone }: { since: string; timezone?: string | null }) {
  const { t } = useTranslation('backup');
  const date = formatDate(since, {
    year: 'numeric', month: 'short', day: 'numeric', timeZone: timezone ?? undefined,
  });
  return (
    <span data-testid="restore-point-protected" className="block whitespace-normal text-sm text-foreground">
      {t('parts.protected', { date })}
    </span>
  );
}
