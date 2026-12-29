import { useCallback, useState } from 'react';
import type { ListPageSize } from '@breeze/shared';
import { useDebouncedSearch } from '../billing/shared/usePagedBillingList';
import type { C2CItem } from './c2cTypes';
import { useKeptList, type KeptList } from './useKeptList';

export interface C2cItems {
  list: KeptList<C2CItem>;
  search: string;
  setSearch(value: string): void;
  itemType: string;
  setItemType(value: string): void;
  userEmail: string;
  setUserEmail(value: string): void;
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

/**
 * The backed-up items: filters, pages and the read. Typed filters wait for a
 * pause. `request` gets the query string; the caller owns the route.
 */
export function useC2cItems(request: (query: string, signal: AbortSignal) => Promise<Response>): C2cItems {
  const [search, setSearch] = useState('');
  const [itemType, setItemType] = useState('');
  const [userEmail, setUserEmail] = useState('');
  const [pageSize, setSize] = useState<ListPageSize>(50);
  const [paging, setPaging] = useState({ filters: '', page: 1 });
  const settledSearch = useDebouncedSearch(search);
  const settledUser = useDebouncedSearch(userEmail);

  const params = new URLSearchParams();
  if (settledSearch) params.set('search', settledSearch);
  if (itemType) params.set('itemType', itemType);
  if (settledUser) params.set('userEmail', settledUser);
  params.set('limit', String(pageSize));
  const filters = params.toString();
  // A page belongs to the filters it was opened with: other filters start at the first page.
  // The old page is forgotten at once, so it does not come back with its filters.
  if (paging.filters !== filters) setPaging({ filters, page: 1 });
  const page = paging.filters === filters ? paging.page : 1;
  if (page > 1) params.set('offset', String((page - 1) * pageSize));
  const query = params.toString();

  const list = useKeptList<C2CItem>(query, (signal) => request(query, signal));
  const { reload } = list;
  const reset = useCallback(() => {
    setSearch('');
    setItemType('');
    setUserEmail('');
    setPaging({ filters: '', page: 1 });
    reload();
  }, [reload]);

  const older = !!list.error && list.rowsKey !== null && list.rowsKey !== query;
  const shown = new URLSearchParams(older && list.rowsKey !== null ? list.rowsKey : query);
  const shownSize = Number(shown.get('limit')) as ListPageSize;

  return {
    list, search, setSearch, itemType, setItemType, userEmail, setUserEmail, older, reset,
    page: Number(shown.get('offset') ?? 0) / shownSize + 1,
    pageSize: shownSize,
    // The page that failed can be asked for again.
    setPage: (next) => (next === page ? reload() : setPaging({ filters, page: next })),
    setPageSize: setSize,
  };
}
