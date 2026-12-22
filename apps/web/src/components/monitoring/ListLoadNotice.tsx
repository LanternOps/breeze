import { useTranslation } from 'react-i18next';
import { ErrorState } from '../shared/states';
import type { ListLoad } from './useListLoad';

/** Under a picker: says that its list could not be read (with Retry) or is not complete. */
export default function ListLoadNotice({ list, failedText, testId }: {
  list: Pick<ListLoad<unknown>, 'status' | 'truncated' | 'reload'> & { data: unknown[] };
  failedText: string;
  testId: string;
}) {
  const { t } = useTranslation('monitoring');
  if (list.status === 'error') {
    return (
      <ErrorState
        size="sm"
        title={failedText}
        onRetry={list.reload}
        testId={`${testId}-failed`}
        retryTestId={`${testId}-retry`}
      />
    );
  }
  if (!list.truncated) return null;
  return (
    <p data-testid={`${testId}-truncated`} className="text-xs text-muted-foreground">
      {t('editor.pickers.truncated', { shown: list.data.length })}
    </p>
  );
}
