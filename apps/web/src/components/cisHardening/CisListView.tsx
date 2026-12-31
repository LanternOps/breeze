import type { JSX, ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import { cn } from '@/lib/utils';
import { SearchBox } from '../shared/filter/SearchBox';
import { ListPager } from '../shared/list';
import { shownPage } from '../shared/list/usePagedRead';
import { EmptyState, LoadErrorState, LoadingState, NoMatchState, StateRegion } from '../shared/states';
import type { FilterValues } from '@/lib/useListUrlState';
import type { CisList } from './useCisList';

/** The search box of a CIS list. `scope` says what it looks in. */
export function CisListSearch({ list, scope, testId }: {
  list: { view: Pick<CisList<unknown, FilterValues>['view'], 'search' | 'setSearch'> };
  scope: string;
  testId: string;
}): JSX.Element {
  return (
    <div className="flex h-10 items-center rounded-md border bg-background px-3 focus-within:ring-2 focus-within:ring-ring">
      <SearchBox value={list.view.search} onChange={list.view.setSearch} scope={scope} testId={`${testId}-search`} />
    </div>
  );
}

/** The column of a row's buttons: it stays in view when a narrow page scrolls the table. */
export const CIS_ACTIONS_TH = 'sticky right-0 bg-muted px-4 py-3 text-right';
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
    content = (
      <div className="rounded-md border" aria-busy={read.loading}>
        <div className={cn('overflow-x-auto', read.loading && 'opacity-60')}>
          <table className="min-w-full divide-y">
            <thead className="bg-muted/40">
              <tr className="text-left text-xs font-medium text-muted-foreground">{head}</tr>
            </thead>
            <tbody className="divide-y">{rows.map(children)}</tbody>
          </table>
        </div>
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
