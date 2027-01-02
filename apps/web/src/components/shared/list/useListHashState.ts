// The list's transient state (filter, groups, search, sort, page, size, class)
// lives in window.location.hash so a view is linkable and survives reloads.
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef } from 'react';
import { LIST_PAGE_SIZES, type FilterConditionGroup, type ListPageSize } from '@breeze/shared';
import { parseHashGrammar, writeHashKeys } from '../../../lib/hashParams';
import { replaceUrl, URL_CHANGE_EVENT } from '../../../lib/replaceUrl';
import { useHashState } from '../../../lib/useHashState';
import { translateLegacyFilterKeys, type LegacyFilterKeys } from '../filter/legacyFilterKeys';
import type { SetListFilter } from '../filter/types';
import { translateLegacySort, type LegacySortKeys } from './legacySortKeys';
import { decodeListFilter, encodeListFilter, linkableFilter, unreadableValue } from './listFilterCodec';
import { useStableFilter } from './useStableFilter';

export { decodeListFilter, encodeListFilter };

export interface ListHashState {
  filter: FilterConditionGroup | null;
  /**
   * The link's `filters` value when it cannot be read; absent otherwise. It is
   * never taken for "no filter": the list holds, and every rewrite of the hash
   * keeps the value until the filter is cleared or edited.
   */
  unreadableFilter?: string;
  groupIds: string[];
  search: string;
  sort: { key: string; dir: 'asc' | 'desc' } | null;
  page: number;
  pageSize: ListPageSize | null;
  cls: string | null;
}

export const EMPTY_LIST_HASH_STATE: ListHashState = {
  filter: null,
  groupIds: [],
  search: '',
  sort: null,
  page: 1,
  pageSize: null,
  cls: null,
};

export interface ListHashOptions {
  hashPrefix?: string;
  knownTabs?: readonly string[];
  /** Keys the list's links used before `filters`, each turned into conditions (`legacyFilterKeys.ts`). */
  legacyKeys?: LegacyFilterKeys;
  /** Sort names the list's links used before `<key>.<direction>` (`legacySortKeys.ts`). */
  legacySortKeys?: LegacySortKeys;
  /** The page holds `filters` and `q` (`useListState`): they are not read here, and every rewrite leaves them alone. */
  pageHoldsFilter?: boolean;
  /** False: the state is kept here alone, and the address is neither read nor written. Fixed for the life of the list. */
  inAddress?: boolean;
}

/** The hash in today's form: old filter keys, then an old sort. */
function translateLegacy(hash: string, opts?: ListHashOptions): string {
  return translateLegacySort(translateLegacyFilterKeys(hash, opts), opts);
}

const MAX_PAGE_SIZE = 200;
const useIsomorphicLayoutEffect = typeof window === 'undefined' ? useEffect : useLayoutEffect;

function keyName(name: string, opts?: ListHashOptions): string {
  return opts?.hashPrefix ? `${opts.hashPrefix}.${name}` : name;
}

export function parseListHash(hash: string, opts?: ListHashOptions): ListHashState {
  const { params } = parseHashGrammar(translateLegacy(hash, opts), opts?.knownTabs ?? []);
  const get = (name: string): string | null => {
    const v = params[keyName(name, opts)];
    return v && v.length > 0 ? v.join(',') : null;
  };

  const filterRaw = (opts?.pageHoldsFilter ? null : get('filters')) ?? '';
  const filter = decodeListFilter(filterRaw);
  const unreadable = filterRaw !== '' && filter === null;

  const groupRaw = params[keyName('group', opts)];
  const groupIds = groupRaw ? [...groupRaw] : [];

  const search = (opts?.pageHoldsFilter ? null : get('q')) ?? '';

  let sort: ListHashState['sort'] = null;
  const sortRaw = get('sort');
  if (sortRaw) {
    const dot = sortRaw.lastIndexOf('.');
    const key = dot > 0 ? sortRaw.slice(0, dot) : '';
    const dir = dot > 0 ? sortRaw.slice(dot + 1) : '';
    if (key && (dir === 'asc' || dir === 'desc')) sort = { key, dir };
  }

  const pageRaw = get('page');
  const pageNum = pageRaw && /^\d+$/.test(pageRaw) ? Number(pageRaw) : 1;
  const page = Number.isSafeInteger(pageNum) && pageNum >= 1 ? pageNum : 1;

  let pageSize: ListPageSize | null = null;
  const sizeRaw = get('size');
  if (sizeRaw && /^\d+$/.test(sizeRaw)) {
    const n = Number(sizeRaw);
    if (n > MAX_PAGE_SIZE) pageSize = MAX_PAGE_SIZE as ListPageSize;
    else if ((LIST_PAGE_SIZES as readonly number[]).includes(n)) pageSize = n as ListPageSize;
  }

  return {
    filter,
    ...(unreadable ? { unreadableFilter: filterRaw } : {}),
    groupIds,
    search,
    sort,
    page,
    pageSize,
    cls: get('class'),
  };
}

/**
 * The hash with the list's own keys rewritten. The filter is written whole:
 * one with a part that cannot be read gives a link that holds the list, never
 * a link to the rest of it.
 */
export function writeListHash(
  currentHash: string,
  state: ListHashState,
  opts?: ListHashOptions,
): string {
  const filterRaw = encodeListFilter(state.filter) || state.unreadableFilter;
  const owned: Record<string, string[] | null> = {
    ...(opts?.pageHoldsFilter ? {} : { [keyName('filters', opts)]: filterRaw ? [filterRaw] : null }),
    [keyName('group', opts)]: state.groupIds.length > 0 ? state.groupIds : null,
    ...(opts?.pageHoldsFilter ? {} : { [keyName('q', opts)]: state.search !== '' ? [state.search] : null }),
    [keyName('sort', opts)]: state.sort ? [`${state.sort.key}.${state.sort.dir}`] : null,
    [keyName('page', opts)]: state.page > 1 ? [String(state.page)] : null,
    [keyName('size', opts)]: state.pageSize !== null ? [String(state.pageSize)] : null,
    [keyName('class', opts)]: state.cls ? [state.cls] : null,
  };
  return writeHashKeys(translateLegacy(currentHash, opts), owned, opts?.knownTabs ?? []);
}

const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

export function useListHashState(opts?: ListHashOptions): {
  state: ListHashState;
  update(patch: Partial<ListHashState>): void;
  /** The filter alone; see `SetListFilter` for a stored one. */
  setFilter: SetListFilter;
  /** How often the address was read (on load, Back, a link), as against changed from here. */
  adoptions: number;
} {
  const inAddress = opts?.inAddress !== false;
  const latestState = useRef(EMPTY_LIST_HASH_STATE);
  const adoptions = useRef(0);
  const [state, setState] = useHashState<ListHashState>(EMPTY_LIST_HASH_STATE, (hash) => {
    if (!inAddress) return latestState.current;
    adoptions.current += 1;
    return parseListHash(hash, opts);
  });
  const prefix = opts?.hashPrefix;
  const tabs = opts?.knownTabs;
  const legacyRef = useRef(opts?.legacyKeys);
  legacyRef.current = opts?.legacyKeys;
  const legacySortRef = useRef(opts?.legacySortKeys);
  legacySortRef.current = opts?.legacySortKeys;
  const pageHoldsFilter = opts?.pageHoldsFilter;

  // Back shows the address of the page it goes to while this list is still on
  // screen. The list writes to its own page's address only: `status` there is
  // that page's key, not an old one of ours.
  const ownPath = useRef(typeof window === 'undefined' ? '' : window.location.pathname);
  latestState.current = state;

  // A link with old keys is rewritten in place each time the hash is adopted
  // (on load, Back, an organization switch), so a copied link has one form.
  useIsomorphicLayoutEffect(() => {
    if (typeof window === 'undefined' || !inAddress || window.location.pathname !== ownPath.current) return;
    if (!legacyRef.current && !legacySortRef.current) return;
    const hash = window.location.hash;
    const next = translateLegacy(hash, {
      hashPrefix: prefix,
      knownTabs: tabs,
      legacyKeys: legacyRef.current,
      legacySortKeys: legacySortRef.current,
    });
    if (next !== hash) replaceUrl(window.location.pathname + window.location.search + next);
  }, [state, prefix, tabs, inAddress]);

  // The page that holds the filter drops `page` from the address with every write of its own, also one that
  // leaves the filter as it was: the list goes where the address says, in the same render.
  useEffect(() => {
    if (!pageHoldsFilter) return undefined;
    const follow = () => {
      if (window.location.pathname !== ownPath.current) return;
      const { page } = parseListHash(window.location.hash, { hashPrefix: prefix, knownTabs: tabs });
      setState((shown) => (shown.page === page ? shown : { ...shown, page }));
    };
    window.addEventListener(URL_CHANGE_EVENT, follow);
    return () => window.removeEventListener(URL_CHANGE_EVENT, follow);
  }, [pageHoldsFilter, prefix, tabs, setState]);

  const update = useCallback(
    ({ stored, ...patch }: Partial<ListHashState> & { stored?: boolean }) => {
      if (typeof window === 'undefined') return;
      const o: ListHashOptions = {
        hashPrefix: prefix,
        knownTabs: tabs,
        legacyKeys: legacyRef.current,
        legacySortKeys: legacySortRef.current,
        pageHoldsFilter,
      };
      // The URL is the source of truth, so rapid successive updates never go stale.
      const onOwnPage = inAddress && window.location.pathname === ownPath.current;
      const current = onOwnPage ? parseListHash(window.location.hash, o) : latestState.current;
      const next: ListHashState = { ...current, ...patch };
      let written = next.filter;
      if ('filter' in patch) {
        // Clearing or editing the filter is what lets an unreadable one go.
        delete next.unreadableFilter;
        // A row still being built stays in the list's state and out of the URL.
        written = linkableFilter(next.filter);
        const raw = unreadableValue(stored ? next.filter : written);
        if (raw) {
          next.filter = written = null;
          next.unreadableFilter = raw;
        }
      }
      const resets =
        current.unreadableFilter !== next.unreadableFilter ||
        !same(current.filter, next.filter) ||
        current.search !== next.search ||
        current.cls !== next.cls ||
        !same(current.groupIds, next.groupIds);
      if (resets) next.page = 1;

      // After a change of the page's own filter the address already says all of this: no second write for it.
      if (onOwnPage && !(pageHoldsFilter && same(current, next))) {
        const newHash = writeListHash(window.location.hash, { ...next, filter: written }, o);
        if (newHash !== window.location.hash) {
          replaceUrl(window.location.pathname + window.location.search + newHash);
        }
      }
      latestState.current = next;
      setState(next);
    },
    [prefix, tabs, pageHoldsFilter, inAddress, setState],
  );

  const filter = useStableFilter(state.filter);
  const shown = useMemo(() => (state.filter === filter ? state : { ...state, filter }), [state, filter]);
  const setFilter = useCallback<SetListFilter>((next, opts) => update({ filter: next, stored: opts?.stored }), [update]);
  return { state: shown, update, setFilter, adoptions: adoptions.current };
}
