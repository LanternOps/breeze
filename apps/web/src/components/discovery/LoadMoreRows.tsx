import { useTranslation } from 'react-i18next';
import { LoadErrorState, type LoadError } from '../shared/states';

interface LoadMoreRowsProps {
  onLoadMore: () => void;
  busy: boolean;
  /** The list itself is read again: its next part waits for that. */
  waiting: boolean;
  error: LoadError | null;
  errorTitle: string;
  /** Says what the page numbers above count. */
  note: string;
  testId: string;
}

/** Beneath a list of which the server has more rows than are loaded. */
export default function LoadMoreRows({ onLoadMore, busy, waiting, error, errorTitle, note, testId }: LoadMoreRowsProps) {
  const { t } = useTranslation('discovery');
  return (
    <div className="mt-4 flex flex-col items-center gap-2 text-sm text-muted-foreground">
      <p className="text-xs" data-testid={`${testId}-note`}>{note}</p>
      {error ? (
        <LoadErrorState error={error} onRetry={onLoadMore} title={errorTitle} size="sm" testId={`${testId}-error`} />
      ) : (
        <button
          type="button"
          onClick={onLoadMore}
          disabled={busy || waiting}
          className="rounded-md border px-3 py-1.5 text-sm text-foreground hover:bg-muted disabled:opacity-50"
          data-testid={testId}
        >
          {busy ? t('networkChangesPanel.actions.loadingMore') : t('networkChangesPanel.actions.loadMore')}
        </button>
      )}
    </div>
  );
}
