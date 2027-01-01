import type { ReactNode } from 'react';
import { ListPager } from '../shared/list/ListPager';
import { ListSortSelect } from '../shared/list/ListSortSelect';
import { SortedPages, type SortedPagesOptions } from './useSortedPages';

/** From this many rows on a list is worth an order of its own. */
const MIN_ROWS = 2;

/**
 * Sorting and pages around a list that has no column headers. Its sort choice
 * and its pager follow `useSortedPages`; `children` draws the rows of the page.
 */
export function SortedList<T, K extends string>({ labels, minRows = MIN_ROWS, children, ...options }: SortedPagesOptions<T, K> & {
  /** What each way to sort is called. */
  labels: Record<K, string>;
  /** Below this many rows no order is offered, for a short list inside another row. */
  minRows?: number;
  children: (rows: T[]) => ReactNode;
}): ReactNode {
  const { rows, complete = true } = options;
  return (
    <SortedPages {...options}>
      {(list) => (
        <>
          {complete && rows.length >= minRows && (
            <ListSortSelect
              {...list.sortSelect}
              options={(Object.keys(labels) as K[]).map((key) => ({ key, label: labels[key] }))}
              className="max-w-sm"
            />
          )}
          {children(list.pageRows)}
          {list.pager && <ListPager {...list.pager} />}
        </>
      )}
    </SortedPages>
  );
}
