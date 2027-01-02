import { useCallback, useEffect, useLayoutEffect, useMemo, useRef } from 'react';
import type { ListFilterHashState } from '../filter/useListFilterHash';
import type { SetListFilter } from '../filter/types';
import { useListHashState, type ListHashOptions, type ListHashState } from './useListHashState';

const useIsomorphicLayoutEffect = typeof window === 'undefined' ? useEffect : useLayoutEffect;

export interface ListState {
  /** The state the list shows, whoever holds its filter and search. */
  state: ListHashState;
  /** Everything but the filter and the search, which have setters of their own. */
  update(patch: Partial<Omit<ListHashState, 'filter' | 'search' | 'unreadableFilter'>>): void;
  setFilter: SetListFilter;
  setSearch(search: string): void;
  /** Filter, search, class and groups. */
  clearFilters(): void;
  /** False while the page that holds the filter has not read it yet: nothing is known to load or draw. */
  ready: boolean;
  /** The page that holds the filter cannot read or send it. */
  held: boolean;
}

/**
 * The one place that knows who holds a list's filter and search: the list, in
 * its own hash state, or the page (`filterState`). The page's are then neither
 * read from the address nor written to it by the list, and a change of them
 * goes to page 1. Whether a page gives `filterState` is fixed for the life of
 * the list.
 */
export function useListState(opts: ListHashOptions, page?: ListFilterHashState): ListState {
  const pageHoldsFilter = page !== undefined;
  const hashOptions = useMemo<ListHashOptions>(() => ({ ...opts, pageHoldsFilter }), [opts, pageHoldsFilter]);
  const { state: hash, update, setFilter: setOwnFilter, adoptions } = useListHashState(hashOptions);

  const ready = page?.ready ?? true;
  const pageKey = page ? JSON.stringify([page.filter, page.search, page.unreadable, page.unreadableFilter ?? null]) : '';
  // Another filter from the page is another set of rows, so page 1; the render that brings it says so
  // already, and sends one request. Not when the address itself was read again (Back, a link), which names
  // its own page, and not for the first filter of a page that was not ready.
  const shown = useRef({ pageKey, ready, adoptions });
  const moved = shown.current.ready && shown.current.pageKey !== pageKey && shown.current.adoptions === adoptions;
  useIsomorphicLayoutEffect(() => {
    shown.current = { pageKey, ready, adoptions };
    if (moved) update({ page: 1 });
    // `moved` follows from the other three.
  }, [pageKey, ready, adoptions, update]);

  const pageRef = useRef(page);
  pageRef.current = page;
  const setFilter = useCallback<SetListFilter>(
    (next, o) => (pageRef.current ? pageRef.current.setFilter(next, o) : setOwnFilter(next, o)),
    [setOwnFilter],
  );
  const setSearch = useCallback(
    (search: string) => (pageRef.current ? pageRef.current.setSearch(search) : update({ search })),
    [update],
  );
  const clearFilters = useCallback(() => {
    pageRef.current?.clearFilters();
    update({ filter: null, search: '', cls: null, groupIds: [] });
  }, [update]);

  const state: ListHashState = page
    ? {
        ...hash,
        filter: page.filter,
        search: page.search,
        ...(page.unreadable ? { unreadableFilter: page.unreadableFilter ?? '' } : {}),
        page: moved ? 1 : hash.page,
      }
    : hash;
  return { state, update, setFilter, setSearch, clearFilters, ready, held: page?.held ?? false };
}
