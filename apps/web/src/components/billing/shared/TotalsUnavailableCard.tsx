import { useTranslation } from 'react-i18next';
import { StatCard } from './StatCard';

/** Stands in for a money card whose total could not be read. */
export function TotalsUnavailableCard({ label, loading, onRetry, testIdPrefix, className }: {
  label: string;
  loading: boolean;
  onRetry: () => void;
  testIdPrefix: string;
  className?: string;
}) {
  const { t } = useTranslation('billing');
  return (
    <StatCard
      label={label}
      value="—"
      className={className}
      testId={`${testIdPrefix}-totals-error`}
      detail={(
        <div className="flex items-center gap-2 text-xs text-muted-foreground" role="status">
          <span>{t('billingUi.totals.failed')}</span>
          <button
            type="button"
            onClick={onRetry}
            disabled={loading}
            className="font-medium text-primary hover:underline disabled:opacity-50"
            data-testid={`${testIdPrefix}-totals-retry`}
          >
            {t('billingUi.listFooter.retry')}
          </button>
        </div>
      )}
    />
  );
}
