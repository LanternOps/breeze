import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { LIST_PAGE_SIZES, type ListPageSize } from '@breeze/shared';
import { parseHashGrammar, writeHashKeys } from './hashParams';
import { replaceUrl } from './replaceUrl';
import { useHashState } from './useHashState';

/** A typed search reaches the server this long after the last key. */
export const SEARCH_PAUSE_MS = 300;
/** The longest search the list routes take. */
export const LIST_SEARCH_MAX = 100;

type FilterValues = Record<string, readonly string[]>;
type Chosen<F extends FilterValues> = { [K in keyof F]?: F[K][number] };

interface UrlState<F extends FilterValues> {
  search: string;
  filters: Chosen<F>;
  page: number;
  pageSize: ListPageSize;
}

export interface ListUrlState<F extends FilterValues> extends UrlState<F> {
  /** False until the link was read: the first request waits for it. */
  ready: boolean;
  /** What the search box holds; `search` follows it once typing pauses. */
  searchText: string;
  setSearchText(text: string): void;
  setFilter<K extends keyof F>(name: K, value: F[K][number] | undefined): void;
  setPage(page: number): void;
  setPageSize(size: ListPageSize): void;
  /** Search and filters off. */
  clear(): void;
}

const DEFAULT_PAGE_SIZE: ListPageSize = 50;
const useIsomorphicLayoutEffect = typeof window === 'undefined' ? useEffect : useLayoutEffect;

function parse<F extends FilterValues>(hash: string, tabs: readonly string[], known: F): UrlState<F> {
  const { params } = parseHashGrammar(hash, tabs);
  const filters: Chosen<F> = {};
  for (const name of Object.keys(known) as (keyof F & string)[]) {
    const value = params[name]?.[0];
    if (value !== undefined && known[name]!.includes(value)) filters[name] = value;
  }
  const page = Number(params.page?.[0]);
  const size = Number(params.size?.[0]);
  return {
    search: (params.q?.join(',') ?? '').trim().slice(0, LIST_SEARCH_MAX),
    filters,
    page: Number.isSafeInteger(page) && page >= 1 ? page : 1,
    pageSize: (LIST_PAGE_SIZES as readonly number[]).includes(size) ? (size as ListPageSize) : DEFAULT_PAGE_SIZE,
  };
}

/**
 * Search, filters and page of a server-paged list, kept in the URL hash after
 * the page's tab (`#baselines&q=l1&page=2`), so a reload or a shared link shows
 * the same rows. Another search, filter or page size starts at page 1.
 */
export function useListUrlState<F extends FilterValues>({ tabs, filters: known }: {
  /** The tab ids the page's hash may start with. */
  tabs: readonly string[];
  /** Hash key of each filter, with the values it can have. */
  filters: F;
}): ListUrlState<F> {
  const [state, setState] = useHashState<UrlState<F>>(
    { search: '', filters: {}, page: 1, pageSize: DEFAULT_PAGE_SIZE },
    (hash) => parse(hash, tabs, known),
  );
  const [ready, setReady] = useState(false);
  useIsomorphicLayoutEffect(() => setReady(true), []);

  const latest = useRef({ tabs, known });
  latest.current = { tabs, known };
  const update = useCallback((patch: Partial<UrlState<F>>) => {
    const { tabs: t, known: k } = latest.current;
    const next = { ...parse(window.location.hash, t, k), page: 1, ...patch };
    const owned: Record<string, string[] | null> = {
      q: next.search ? [next.search] : null,
      page: next.page > 1 ? [String(next.page)] : null,
      size: next.pageSize !== DEFAULT_PAGE_SIZE ? [String(next.pageSize)] : null,
    };
    for (const name of Object.keys(k)) owned[name] = next.filters[name] ? [next.filters[name]] : null;
    const hash = writeHashKeys(window.location.hash, owned, t);
    if (hash !== window.location.hash) replaceUrl(window.location.pathname + window.location.search + hash);
    setState(next);
  }, [setState]);

  // The box follows the link when that changes; what is typed stays as typed.
  const [searchText, setSearchText] = useState('');
  const [adopted, setAdopted] = useState('');
  if (adopted !== state.search) {
    setAdopted(state.search);
    if (searchText.trim() !== state.search) setSearchText(state.search);
  }
  const typed = searchText.trim().slice(0, LIST_SEARCH_MAX);
  useEffect(() => {
    if (typed === state.search) return undefined;
    const timer = setTimeout(() => update({ search: typed }), typed ? SEARCH_PAUSE_MS : 0);
    return () => clearTimeout(timer);
  }, [typed, state.search, update]);

  return {
    ...state,
    ready,
    searchText,
    setSearchText,
    setFilter: (name, value) => update({ filters: { ...state.filters, [name]: value } }),
    setPage: (page) => update({ page }),
    setPageSize: (pageSize) => update({ pageSize }),
    clear: () => {
      setSearchText('');
      update({ search: '', filters: {} });
    },
  };
}
