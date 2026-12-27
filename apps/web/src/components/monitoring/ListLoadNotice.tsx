import { useTranslation } from 'react-i18next';
import { ErrorState } from '../shared/states/ErrorState';
import { type LoadError } from '../shared/states/loadError';
import type { ListLoad } from './useListLoad';

/** Under a picker: says that its list could not be read (with Retry, unless it was refused) or is not complete. */
export default function ListLoadNotice({ list, failedText, testId }: {
  list: Pick<ListLoad<unknown>, 'status' | 'truncated' | 'reload'> & { data: unknown[]; error?: LoadError | null };
  failedText: string;
  testId: string;
}) {
  const { t } = useTranslation(['monitoring', 'common']);
  const refused = list.error?.kind === 'forbidden';
  if (list.status === 'error') {
    return (
      <ErrorState
        size="sm"
        title={failedText}
        message={refused ? t('common:shared.accessDenied.message') : undefined}
        onRetry={refused ? undefined : list.reload}
        testId={`${testId}-failed`}
        retryTestId={`${testId}-retry`}
      />
    );
  }
  if (!list.truncated) return null;
  return (
    <p data-testid={`${testId}-truncated`} className="text-xs text-muted-foreground">
      {t('monitoring:editor.pickers.truncated', { shown: list.data.length })}
    </p>
  );
}
