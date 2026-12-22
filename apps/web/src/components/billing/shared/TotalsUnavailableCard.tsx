import { useTranslation } from 'react-i18next';
import { ErrorState } from '../../shared/states/ErrorState';
import { MissingValue } from '../../shared/states/MissingValue';
import { StatCard } from './StatCard';

/** Stands in for a money card whose total could not be read. Draw it in the `StateRegion` of the cards. */
export function TotalsUnavailableCard({ label, loading, onRetry, testIdPrefix }: {
  label: string;
  loading: boolean;
  onRetry: () => void;
  testIdPrefix: string;
}) {
  const { t } = useTranslation('billing');
  return (
    <StatCard
      label={label}
      value={<MissingValue reason="notReported" />}
      className="inline-flex flex-col gap-1"
      testId={`${testIdPrefix}-totals-unavailable`}
      detail={(
        <ErrorState
          size="sm"
          title={t('billingUi.totals.failed')}
          onRetry={onRetry}
          busy={loading}
          testId={`${testIdPrefix}-totals-error`}
        />
      )}
    />
  );
}
