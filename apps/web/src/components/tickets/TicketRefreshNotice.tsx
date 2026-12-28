import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import { useStateRegion } from '../shared/states/StateRegion';

/** The ticket on screen could not be read again. `RecordPage` says the same for a record it draws. */
export default function TicketRefreshNotice({ onRetry }: { onRetry: () => void }) {
  const { t } = useTranslation('common');
  const region = useStateRegion();
  return (
    <div
      className="flex flex-wrap items-center gap-3 rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-sm"
      data-testid="ticket-workbench-refresh-failed"
    >
      <span>{t('recordPage.refreshFailed')}</span>
      <button
        type="button"
        className="font-medium underline underline-offset-2"
        data-testid="ticket-workbench-refresh-retry"
        onClick={(e) => {
          region?.retryStarted(e.currentTarget);
          onRetry();
        }}
      >
        {t('stateParts.error.retry')}
      </button>
    </div>
  );
}
