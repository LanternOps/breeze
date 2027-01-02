import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { LIST_PAGE_SIZES, type ListPageSize } from '@breeze/shared';
import { parseListHash, writeListHash } from '@/components/shared/list/useListHashState';
import { parseHashGrammar, writeHashKeys } from './hashParams';
import { replaceUrl } from './replaceUrl';
import { useHashState } from './useHashState';

/** The longest search the list routes take. */
export const LIST_SEARCH_MAX = 100;

/** The values a filter can have: a list of them, or a test for ids that only the server can list. */
type KnownValues = readonly string[] | ((value: string) => boolean);
export type FilterValues = Record<string, KnownValues>;
type ValueOf<V extends KnownValues> = V extends readonly string[] ? V[number] : string;
type Chosen<F extends FilterValues> = { [K in keyof F]?: ValueOf<F[K]> };

const isKnown = (known: KnownValues, value: string) => (typeof known === 'function' ? known(value) : known.includes(value));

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
  setFilter<K extends keyof F>(name: K, value: ValueOf<F[K]> | undefined): void;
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
    if (value !== undefined && isKnown(known[name]!, value)) filters[name] = value as ValueOf<F[typeof name]>;
  }
  const list = parseListHash(hash, { knownTabs: tabs });
  return {
    search: cut(list.search),
    filters,
    page: list.page,
    // A size the route does not have becomes its largest.
    pageSize: Math.min(list.pageSize ?? DEFAULT_PAGE_SIZE, Math.max(...pageSizes)) as ListPageSize,
  };
}

/** `hash` with this list's state, and everything else in it as it was. */
function write<F extends FilterValues>(hash: string, state: UrlState<F>, { tabs, filters: known }: Pick<Options<F>, 'tabs' | 'filters'>): string {
  const opts = { knownTabs: tabs };
  const { search, page, pageSize } = state;
  const list = writeListHash(
    hash,
    { ...parseListHash(hash, opts), search, page, pageSize: pageSize === DEFAULT_PAGE_SIZE ? null : pageSize },
    opts,
  );
  const owned = Object.fromEntries(
    Object.keys(known).map((name): [string, string[] | null] => [name, state.filters[name] ? [state.filters[name] as string] : null]),
  );
  return writeHashKeys(list, owned, tabs);
}

/**
 * What stays of the hash when the header switches the organization, for
 * `keepHashAcrossOrgSwitch`: the tab, search, filters and page size. The page
 * number counts the rows of the organization before, so it goes.
 */
export function orgAgnosticListHash<F extends FilterValues>(hash: string, options: Pick<Options<F>, 'tabs' | 'filters'>): string {
  const { tab } = parseHashGrammar(hash, options.tabs);
  return write(tab ? `#${tab}` : '', { ...parse(hash, { ...options, scope: null }), page: 1 }, options);
}

/**
 * Search, filters and page of a server-paged list, kept in the URL hash after
 * the page's tab (`#baselines&q=l1&page=2`), so a reload or a shared link shows
 * the same rows. `parseListHash` and `writeListHash` read and write it, as for
 * every list; the filters have a key each beside theirs. Another search, filter, page size or organization starts at page 1.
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
    const next = { ...parse(window.location.hash, latest.current), page: 1, ...patch };
    const hash = write(window.location.hash, next, latest.current);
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
