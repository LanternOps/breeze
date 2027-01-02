import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { LIST_PAGE_SIZES, type ListPageSize } from '@breeze/shared';
import { formatTableSort, nextTableSort, parseTableSort, sortColumns, sortRows, sortSelectProps, type TableSort } from '@/lib/tableSort';
import { pageFromHash, pageToHash, useHashParam } from '@/lib/useHashParam';
import { usePageHistory } from '@/lib/usePageHistory';

const DEFAULT_SIZE: ListPageSize = 50;
const sizeFrom = (value: string): ListPageSize => LIST_PAGE_SIZES.find((size) => String(size) === value) ?? DEFAULT_SIZE;

export interface SortedPagesOptions<T, K extends string> {
  /** Every row there is: a list that the server cut is neither sorted nor paged here (`complete: false`). */
  rows: readonly T[];
  complete?: boolean;
  /** What each sortable column is ordered by. */
  valueOf: Record<K, (row: T) => string | number | null | undefined>;
  /** Prefix of the test ids: `<testId>-sort-<key>` and `<testId>-pager-…`. */
  testId: string;
  /** False for a list inside a page whose address belongs to something else. */
  inAddress?: boolean;
}

/**
 * Sorting and pages of a settings table whose rows are all loaded. The address
 * keeps them as `sort`, `page` and `size` beside what the page keeps there.
 * Without a chosen sort the rows stand in the order the server gave them.
 */
export function useSortedPages<T, K extends string>({ rows, complete = true, valueOf, testId, inAddress = true }: SortedPagesOptions<T, K>) {
  usePageHistory();
  const hash = { sort: useHashParam('sort'), page: useHashParam('page'), size: useHashParam('size') };
  const local = { sort: useState(''), page: useState(''), size: useState('') };
  const { sort: [sortParam, setSortParam], page: [pageParam, setPageParam], size: [sizeParam, setSizeParam] } = inAddress ? hash : local;

  const keys = Object.keys(valueOf) as K[];
  const sort = complete ? parseTableSort(sortParam, keys) : null;
  const size = sizeFrom(sizeParam);
  // A link may name a page the list no longer has, and a removal may empty the last one.
  const page = Math.min(pageFromHash(pageParam), Math.max(1, Math.ceil(rows.length / size)));

  // The address names the page on screen: one that went away would come back with
  // the next new row. Without rows the list may still be on its way.
  const pageText = pageToHash(page);
  const wrongPage = complete && rows.length > 0 && pageParam !== pageText;
  useEffect(() => {
    if (wrongPage) setPageParam(pageText);
  }, [wrongPage, pageText, setPageParam]);

  const sortText = formatTableSort(sort);
  const sorted = useMemo(
    () => sortRows(rows, sort, valueOf),
    // `valueOf` is written in place by its page and says the same for the same rows.
    [rows, sortText],
  );

  const resetPage = () => setPageParam('');
  const setSort = (next: TableSort<K> | null) => {
    setSortParam(formatTableSort(next));
    resetPage();
  };

  return {
    pageRows: complete ? sorted.slice((page - 1) * size, page * size) : sorted,
    /** Back to the first page, for a search or a filter that changes the rows. */
    resetPage,
    /** Turns to the page that holds this row, for a link to one row. */
    showRow: (isRow: (row: T) => boolean) => {
      const index = sorted.findIndex(isRow);
      if (complete && index >= 0) setPageParam(pageToHash(Math.floor(index / size) + 1));
    },
    /** Props of a `SortableTh`. */
    column: sortColumns(sort, (pressed: K) => setSort(nextTableSort(sort, pressed)), testId),
    /** Props of a `ListSortSelect`, for a table that folds its headers away. */
    sortSelect: { ...sortSelectProps(sort, keys, setSort), testId: `${testId}-sort` },
    /** Props of the `ListPager`; null while every row fits on the smallest page. */
    pager: complete && rows.length > LIST_PAGE_SIZES[0] ? {
      page,
      pageSize: size,
      total: rows.length,
      pageRowCount: Math.min(size, rows.length - (page - 1) * size),
      onPageChange: (next: number) => setPageParam(pageToHash(next)),
      onPageSizeChange: (next: ListPageSize) => {
        setSizeParam(next === DEFAULT_SIZE ? '' : String(next));
        resetPage();
      },
      testId: `${testId}-pager`,
    } : null,
  };
}

/** The same for a list inside a loop, for example one list for each site: a hook cannot stand there. */
export function SortedPages<T, K extends string>({ children, ...options }: SortedPagesOptions<T, K> & {
  children: (list: ReturnType<typeof useSortedPages<T, K>>) => ReactNode;
}): ReactNode {
  return children(useSortedPages(options));
}
