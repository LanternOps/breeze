import { useState } from 'react';
import type { ListPageSize } from '@breeze/shared';
import type { C2CItem } from './c2cTypes';
import { useKeptList, type KeptList } from './useKeptList';

/** What is asked for: the filters, the page and its size. */
export interface ItemsView {
  search: string;
  itemType: string;
  userEmail: string;
  page: number;
  pageSize: ListPageSize;
}

export const FIRST_ITEMS_VIEW: ItemsView = { search: '', itemType: '', userEmail: '', page: 1, pageSize: 50 };

/** Where the view is kept. Null: it was not read yet (the address), and nothing is asked. */
export type ItemsViewStore = readonly [ItemsView | null, (patch: Partial<ItemsView>) => void];

/** A view that ends with its window. */
export function useLocalItemsView(): ItemsViewStore {
  const [view, setView] = useState(FIRST_ITEMS_VIEW);
  return [view, (patch) => setView((prev) => ({ ...prev, ...patch }))];
}

export interface C2cItems {
  list: KeptList<C2CItem>;
  search: string;
  itemType: string;
  userEmail: string;
  /** Another filter starts at the first page. */
  setFilter(patch: Partial<Pick<ItemsView, 'search' | 'itemType' | 'userEmail'>>): void;
  /** A filter is set, so an empty list does not mean that nothing was backed up. */
  filtered: boolean;
  /** What the pager counts with: null while the page is beyond the total of the read before, so that it waits for the answer. */
  total: number | null;
  /** The page and its size as the rows on screen have them: after a failed read, those of the read before. */
  page: number;
  /** The rows on screen belong to an earlier search or page, because the latest read failed. */
  older: boolean;
  setPage(page: number): void;
  pageSize: ListPageSize;
  setPageSize(size: ListPageSize): void;
  /** Clears every filter and reads again, also when none was set. */
  reset(): void;
}

/** The backed-up items: filters, pages and the read. `request` gets the query string; the caller owns the route. */
export function useC2cItems(
  request: (query: string, signal: AbortSignal) => Promise<Response>,
  [stored, change]: ItemsViewStore,
): C2cItems {
  const view = stored ?? FIRST_ITEMS_VIEW;
  const params = new URLSearchParams();
  if (view.search.trim()) params.set('search', view.search.trim());
  if (view.itemType) params.set('itemType', view.itemType);
  if (view.userEmail.trim()) params.set('userEmail', view.userEmail.trim());
  const filtered = params.size > 0;
  params.set('limit', String(view.pageSize));
  if (view.page > 1) params.set('offset', String((view.page - 1) * view.pageSize));
  const query = params.toString();

  const list = useKeptList<C2CItem>(stored ? query : null, (signal) => request(query, signal));

  const older = !!list.error && list.rowsKey !== null && list.rowsKey !== query;
  const shown = new URLSearchParams(older && list.rowsKey !== null ? list.rowsKey : query);
  const shownSize = Number(shown.get('limit')) as ListPageSize;
  const offset = Number(shown.get('offset') ?? 0);
  const counted = list.rowsKey === shown.toString() || list.total === null || offset < list.total;

  return {
    list, older, filtered,
    total: counted ? list.total : null,
    search: view.search, itemType: view.itemType, userEmail: view.userEmail,
    setFilter: (patch) => change({ ...patch, page: 1 }),
    page: offset / shownSize + 1,
    pageSize: shownSize,
    // The page that failed can be asked for again.
    setPage: (page) => (page === view.page ? list.reload() : change({ page })),
    setPageSize: (pageSize) => change({ pageSize, page: 1 }),
    reset: () => {
      change({ search: '', itemType: '', userEmail: '', page: 1 });
      list.reload();
    },
  };
}
