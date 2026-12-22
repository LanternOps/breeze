import { useTranslation } from 'react-i18next';
import type { ListLoad } from './useListLoad';

/** Under a picker: says that its list could not be read (with Retry) or is not complete. */
export default function ListLoadNotice({ list, failedText, testId }: {
  list: Pick<ListLoad<unknown>, 'status' | 'truncated' | 'reload'> & { data: unknown[] };
  failedText: string;
  testId: string;
}) {
  const { t } = useTranslation(['monitoring', 'common']);
  if (list.status === 'error') {
    return (
      <p role="alert" data-testid={`${testId}-failed`} className="text-xs text-destructive">
        {failedText}{' '}
        <button type="button" data-testid={`${testId}-retry`} onClick={list.reload} className="font-medium underline">
          {t('common:actions.retry')}
        </button>
      </p>
    );
  }
  if (!list.truncated) return null;
  return (
    <p data-testid={`${testId}-truncated`} className="text-xs text-muted-foreground">
      {t('monitoring:editor.pickers.truncated', { shown: list.data.length })}
    </p>
  );
}
