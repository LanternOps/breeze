import { Loader2 } from 'lucide-react';
import { useTranslation } from 'react-i18next';

/** Under a list that is cut: how much of it is shown, and the way to the rest. */
export function ListCutNote({
  shown,
  total,
  loading,
  onLoadMore,
  note,
  testId,
}: {
  shown: number;
  total: number;
  loading: boolean;
  onLoadMore: () => void;
  /** What else the cut means here, for example for a filter. */
  note?: string;
  testId: string;
}) {
  const { t } = useTranslation('reports');
  return (
    <div className="flex flex-wrap items-center justify-between gap-3 border-t px-4 py-3 text-sm text-muted-foreground" data-testid={testId}>
      <p role="status">
        {t('reports.reportsList.shownOfTotal', { shown, total })} {note}
      </p>
      <button
        type="button"
        onClick={onLoadMore}
        disabled={loading}
        className="inline-flex h-8 items-center gap-1 rounded-md border px-3 text-sm text-foreground hover:bg-muted disabled:opacity-50"
        data-testid={`${testId}-more`}
      >
        {loading && <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />}
        {t('reports.reportsList.loadMore')}
      </button>
    </div>
  );
}
