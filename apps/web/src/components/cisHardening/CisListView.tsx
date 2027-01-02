import type { JSX, ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import { cn } from '@/lib/utils';
import { SearchBox } from '../shared/filter/SearchBox';
import { ResponsiveTable } from '../shared/ResponsiveTable';
import { ListPager } from '../shared/list';
import { shownPage } from '../shared/list/usePagedRead';
import { EmptyState, LoadErrorState, LoadingState, NoMatchState, StateRegion } from '../shared/states';
import type { FilterValues } from '@/lib/useListUrlState';
import type { CisList } from './useCisList';
import { STICKY_HEAD_SHADE } from '../shared/list/parts';

/** The search box of a CIS list. `scope` says what it looks in. */
export function CisListSearch({ list, scope, className, testId }: {
  list: { view: Pick<CisList<unknown, FilterValues>['view'], 'search' | 'setSearch'> };
  scope: string;
  /** Another width, for a hint that the usual one cuts. */
  className?: string;
  testId: string;
}): JSX.Element {
  return (
    <SearchBox framed value={list.view.search} onChange={list.view.setSearch} scope={scope} className={className} testId={`${testId}-search`} />
  );
}

/** The column of a row's buttons: it stays in view when a narrow page scrolls the table. */
export const CIS_ACTIONS_TH = `sticky right-0 px-4 py-3 text-right ${STICKY_HEAD_SHADE}`;
export const CIS_ACTIONS_TD = 'sticky right-0 bg-card px-4 py-3';

/** The rows of a CIS list with its pager, or the state that stands in their place. */
export function CisListView<Row, F extends FilterValues>({
  list,
  label,
  object,
  loadingLabel,
  emptyText,
  head,
  columnCount,
  testId,
  children,
  card,
  cardsHead,
}: {
  list: CisList<Row, F>;
  label: string;
  /** What the rows are, in the plural (`NoMatchState`). */
  object: string;
  loadingLabel: string;
  emptyText: string;
  /** The header cells. */
  head: ReactNode;
  columnCount: number;
  testId: string;
  children: (row: Row) => ReactNode;
  /** A row on a phone, in place of the table; an `li`. */
  card?: (row: Row) => ReactNode;
  /** Above the cards: what the head of the table holds for all rows. */
  cardsHead?: ReactNode;
}): JSX.Element {
  const { t } = useTranslation('security');
  const { view, read, rows, total, narrowed } = list;

  let content: ReactNode;
  if (read.error) {
    content = (
      <LoadErrorState
        error={read.error}
        onRetry={read.reload}
        title={t('cisHardeningCisHardeningPage.messages.loadFailed')}
        testId={`${testId}-error`}
      />
    );
  } else if (rows === null || (read.loading && total === 0)) {
    content = <LoadingState layout="rows" columns={columnCount} label={loadingLabel} testId={`${testId}-loading`} />;
  } else if (rows.length === 0 && total === 0) {
    content = narrowed
      ? <NoMatchState object={object} size="sm" onClearFilters={view.clear} testId={`${testId}-no-match`} />
      : <EmptyState size="sm" title={emptyText} testId={`${testId}-empty`} />;
  } else {
    const table = (
      <table className="min-w-full divide-y">
        <thead className="bg-muted/40">
          <tr className="text-left text-xs font-medium text-muted-foreground">{head}</tr>
        </thead>
        <tbody className="divide-y">{rows.map(children)}</tbody>
      </table>
    );
    content = (
      <div className={card ? 'rounded-md sm:border' : 'rounded-md border'} aria-busy={read.loading}>
        {card ? (
          // A container: a line in the table can be as wide as the part of it that is in view.
          <ResponsiveTable
            variant="flat"
            className={cn('@container', read.loading && 'opacity-60')}
            table={table}
            cards={<>{cardsHead}<ul role="list" className="space-y-2">{rows.map(card)}</ul></>}
          />
        ) : (
          <div className={cn('overflow-x-auto', read.loading && 'opacity-60')}>{table}</div>
        )}
        <ListPager
          page={shownPage(view.page, view.pageSize, total, read.loading)}
          pageSize={view.pageSize}
          total={total}
          pageRowCount={rows.length}
          onPageChange={view.setPage}
          onPageSizeChange={view.setPageSize}
          testId={`${testId}-pager`}
        />
      </div>
    );
  }
  return (
    <div className="mt-4">
      <StateRegion label={label}>{content}</StateRegion>
    </div>
  );
}
