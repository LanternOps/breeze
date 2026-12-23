import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { LIST_PAGE_SIZES, type ListPageSize } from '@breeze/shared';
import { parseHashGrammar, writeHashKeys } from './hashParams';
import { replaceUrl } from './replaceUrl';
import { useHashState } from './useHashState';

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
  setSearch(search: string): void;
  setFilter<K extends keyof F>(name: K, value: F[K][number] | undefined): void;
  setPage(page: number): void;
  setPageSize(size: ListPageSize): void;
  /** Search and filters off. */
  clear(): void;
}

const DEFAULT_PAGE_SIZE: ListPageSize = 50;
const useIsomorphicLayoutEffect = typeof window === 'undefined' ? useEffect : useLayoutEffect;

/** What the routes take, without the half character a plain cut can leave (the link could not hold it). */
const cut = (search: string) => search.slice(0, LIST_SEARCH_MAX).replace(/[\uD800-\uDBFF]$/, '');

interface Options<F extends FilterValues> {
  /** The tab ids the page's hash may start with. */
  tabs: readonly string[];
  /** Hash key of each filter, with the values it can have. */
  filters: F;
  /** Whose rows the list shows (the selected organization); null = not known yet. */
  scope: string | null;
  /** The sizes the route has. */
  pageSizes?: readonly ListPageSize[];
}

function parse<F extends FilterValues>(hash: string, { tabs, filters: known, pageSizes = LIST_PAGE_SIZES }: Options<F>): UrlState<F> {
  const { params } = parseHashGrammar(hash, tabs);
  const filters: Chosen<F> = {};
  for (const name of Object.keys(known) as (keyof F & string)[]) {
    const value = params[name]?.[0];
    if (value !== undefined && known[name]!.includes(value)) filters[name] = value;
  }
  const page = Number(params.page?.[0]);
  const size = Number(params.size?.[0]);
  return {
    search: cut(params.q?.join(',') ?? ''),
    filters,
    page: Number.isSafeInteger(page) && page >= 1 ? page : 1,
    pageSize: (pageSizes as readonly number[]).includes(size) ? (size as ListPageSize) : DEFAULT_PAGE_SIZE,
  };
}

/**
 * Search, filters and page of a server-paged list, kept in the URL hash after
 * the page's tab (`#baselines&q=l1&page=2`), so a reload or a shared link shows
 * the same rows. Another search, filter, page size or organization starts at page 1.
 */
export function useListUrlState<F extends FilterValues>(options: Options<F>): ListUrlState<F> {
  const [state, setState] = useHashState<UrlState<F>>(
    { search: '', filters: {}, page: 1, pageSize: DEFAULT_PAGE_SIZE },
    (hash) => parse(hash, options),
  );
  const [ready, setReady] = useState(false);
  useIsomorphicLayoutEffect(() => setReady(true), []);

  const latest = useRef(options);
  latest.current = options;
  const update = useCallback((patch: Partial<UrlState<F>>) => {
    const { tabs, filters: known } = latest.current;
    const next = { ...parse(window.location.hash, latest.current), page: 1, ...patch };
    const owned: Record<string, string[] | null> = {
      q: next.search ? [next.search] : null,
      page: next.page > 1 ? [String(next.page)] : null,
      size: next.pageSize !== DEFAULT_PAGE_SIZE ? [String(next.pageSize)] : null,
    };
    for (const name of Object.keys(known)) owned[name] = next.filters[name] ? [next.filters[name]] : null;
    const hash = writeHashKeys(window.location.hash, owned, tabs);
    if (hash !== window.location.hash) replaceUrl(window.location.pathname + window.location.search + hash);
    setState(next);
  }, [setState]);

  const { scope } = options;
  const lastScope = useRef(scope);
  useIsomorphicLayoutEffect(() => {
    if (scope === null || scope === lastScope.current) return;
    if (lastScope.current !== null) update({});
    lastScope.current = scope;
  }, [scope, update]);

  return {
    ...state,
    ready,
    setSearch: (search) => update({ search: cut(search) }),
    setFilter: (name, value) => update({ filters: { ...state.filters, [name]: value } }),
    setPage: (page) => update({ page }),
    setPageSize: (pageSize) => update({ pageSize }),
    clear: () => update({ search: '', filters: {} }),
  };
}
