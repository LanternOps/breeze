import { useTranslation } from 'react-i18next';
import '../../../lib/i18n';
import { formatNumber } from '@/lib/i18n/format';

/** A list that grows by "Load more". */
interface PagedList<T> {
  rows: T[];
  /** Records the filters match on the server; null when the server did not say. */
  total: number | null;
  /** The list is being read from the top. `rows` still holds the previous answer. */
  loading: boolean;
  /** Reading from the top failed. */
  error: string | undefined;
  forbidden: boolean;
  hasMore: boolean;
  loadingMore: boolean;
  /** Reading a further page failed; the rows already shown stay. */
  moreError: boolean;
  reload: () => void;
  loadMore: () => void;
}

/** Below every billing list: how many records are shown, out of how many, and the way to the rest. */
export function ListShownFooter({ list, testIdPrefix }: {
  list: Pick<PagedList<{ id: string }>, 'rows' | 'total' | 'hasMore' | 'loading' | 'loadingMore' | 'moreError' | 'loadMore'>;
  testIdPrefix: string;
}) {
  const { t } = useTranslation('billing');
  const shown = formatNumber(list.rows.length);
  return (
    <div className="flex flex-wrap items-center justify-between gap-3 border-t px-4 py-3 text-sm text-muted-foreground" data-testid={`${testIdPrefix}-list-footer`}>
      <span role="status" data-testid={`${testIdPrefix}-shown`}>
        {list.total === null
          ? t('billingUi.listFooter.shownOnly', { shown })
          : t('billingUi.listFooter.shown', { shown, total: formatNumber(Math.max(list.total, list.rows.length)) })}
      </span>
      {list.hasMore && (
        <span className="flex flex-wrap items-center gap-3">
          {list.moreError && (
            <span role="alert" className="text-destructive" data-testid={`${testIdPrefix}-more-error`}>
              {t('billingUi.listFooter.moreFailed')}
            </span>
          )}
          <button
            type="button"
            onClick={() => { if (!list.loadingMore && !list.loading) list.loadMore(); }}
            // aria-disabled, not disabled: the button keeps the focus while it works.
            aria-disabled={list.loadingMore || list.loading}
            data-testid={`${testIdPrefix}-load-more`}
            className="rounded-md border px-3 py-1.5 text-xs font-medium text-foreground hover:bg-muted aria-disabled:opacity-60"
          >
            {list.loadingMore
              ? t('billingUi.listFooter.loadingMore')
              : list.moreError ? t('billingUi.listFooter.retry') : t('billingUi.listFooter.loadMore')}
          </button>
        </span>
      )}
    </div>
  );
}

export default ListShownFooter;
