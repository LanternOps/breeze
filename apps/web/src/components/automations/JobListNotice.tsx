import { useTranslation } from 'react-i18next';
import { formatNumber } from '@/lib/i18n/format';
import ListLoadNotice from '../monitoring/ListLoadNotice';
import type { PagedState } from './useJobLists';

/**
 * Under the scripts or the software of the job form: how much of the list the
 * picker offers while more of it is being read, after a failure (with Retry),
 * and when it is not complete.
 */
export default function JobListNotice({ list, shown, reload, failedText, testId }: {
  list: PagedState;
  shown: unknown[];
  reload: () => void;
  /** When nothing at all could be read. */
  failedText: string;
  testId: string;
}) {
  const { t } = useTranslation('scripts');
  const counts = { shown: formatNumber(shown.length), total: formatNumber(list.total ?? shown.length) };
  if (list.status === 'loading') {
    if (shown.length === 0) return null;
    return (
      <p role="status" data-testid={`${testId}-reading`} className="text-xs text-muted-foreground">
        {t('automationForm.lists.reading', counts)}
      </p>
    );
  }
  if (list.changed) {
    return (
      <p data-testid={`${testId}-changed`} className="text-xs text-muted-foreground">
        {t('automationForm.lists.changed')}
      </p>
    );
  }
  return (
    <ListLoadNotice
      list={{ ...list, data: shown, reload }}
      failedText={shown.length > 0 ? t('automationForm.lists.failedPart', counts) : failedText}
      testId={testId}
    />
  );
}
