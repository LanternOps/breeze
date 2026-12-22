// The list's transient state (filter, groups, search, sort, page, size, class)
// lives in window.location.hash so a view is linkable and survives reloads.
import { useCallback, useEffect, useLayoutEffect, useRef } from 'react';
import { LIST_PAGE_SIZES, type FilterConditionGroup, type ListPageSize } from '@breeze/shared';
import { parseHashGrammar, writeHashKeys } from '../../../lib/hashParams';
import { replaceUrl } from '../../../lib/replaceUrl';
import { useHashState } from '../../../lib/useHashState';
import { translateLegacyFilterKeys, type LegacyFilterKeys } from '../filter/legacyFilterKeys';
import { decodeListFilter, encodeListFilter, linkableFilter } from './listFilterCodec';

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
}

const MAX_PAGE_SIZE = 200;
const useIsomorphicLayoutEffect = typeof window === 'undefined' ? useEffect : useLayoutEffect;

function keyName(name: string, opts?: ListHashOptions): string {
  return opts?.hashPrefix ? `${opts.hashPrefix}.${name}` : name;
}

export function parseListHash(hash: string, opts?: ListHashOptions): ListHashState {
  const { params } = parseHashGrammar(translateLegacyFilterKeys(hash, opts), opts?.knownTabs ?? []);
  const get = (name: string): string | null => {
    const v = params[keyName(name, opts)];
    return v && v.length > 0 ? v.join(',') : null;
  };

  const filterRaw = get('filters') ?? '';
  const filter = decodeListFilter(filterRaw);
  const unreadable = filterRaw !== '' && filter === null;

  const groupRaw = params[keyName('group', opts)];
  const groupIds = groupRaw ? [...groupRaw] : [];

  const search = get('q') ?? '';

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

export function writeListHash(
  currentHash: string,
  state: ListHashState,
  opts?: ListHashOptions,
): string {
  const filterRaw = encodeListFilter(linkableFilter(state.filter)) || state.unreadableFilter;
  const owned: Record<string, string[] | null> = {
    [keyName('filters', opts)]: filterRaw ? [filterRaw] : null,
    [keyName('group', opts)]: state.groupIds.length > 0 ? state.groupIds : null,
    [keyName('q', opts)]: state.search !== '' ? [state.search] : null,
    [keyName('sort', opts)]: state.sort ? [`${state.sort.key}.${state.sort.dir}`] : null,
    [keyName('page', opts)]: state.page > 1 ? [String(state.page)] : null,
    [keyName('size', opts)]: state.pageSize !== null ? [String(state.pageSize)] : null,
    [keyName('class', opts)]: state.cls ? [state.cls] : null,
  };
  return writeHashKeys(translateLegacyFilterKeys(currentHash, opts), owned, opts?.knownTabs ?? []);
}

const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

export function useListHashState(opts?: ListHashOptions): {
  state: ListHashState;
  update(patch: Partial<ListHashState>): void;
} {
  const [state, setState] = useHashState<ListHashState>(EMPTY_LIST_HASH_STATE, (hash) =>
    parseListHash(hash, opts),
  );
  const prefix = opts?.hashPrefix;
  const tabs = opts?.knownTabs;
  const legacyRef = useRef(opts?.legacyKeys);
  legacyRef.current = opts?.legacyKeys;

  // A link with old keys is rewritten in place each time the hash is adopted
  // (on load, Back, an organization switch), so a copied link has one form.
  useIsomorphicLayoutEffect(() => {
    if (typeof window === 'undefined' || !legacyRef.current) return;
    const hash = window.location.hash;
    const next = translateLegacyFilterKeys(hash, { hashPrefix: prefix, knownTabs: tabs, legacyKeys: legacyRef.current });
    if (next !== hash) replaceUrl(window.location.pathname + window.location.search + next);
  }, [state, prefix, tabs]);

  const update = useCallback(
    (patch: Partial<ListHashState>) => {
      if (typeof window === 'undefined') return;
      const o: ListHashOptions = { hashPrefix: prefix, knownTabs: tabs, legacyKeys: legacyRef.current };
      // The URL is the source of truth, so rapid successive updates never go stale.
      const current = parseListHash(window.location.hash, o);
      const next: ListHashState = { ...current, ...patch };
      // Clearing or editing the filter is what lets an unreadable one go.
      if ('filter' in patch) delete next.unreadableFilter;
      const resets =
        current.unreadableFilter !== next.unreadableFilter ||
        !same(current.filter, next.filter) ||
        current.search !== next.search ||
        current.cls !== next.cls ||
        !same(current.groupIds, next.groupIds);
      if (resets) next.page = 1;

      const newHash = writeListHash(window.location.hash, next, o);
      if (newHash !== window.location.hash) {
        replaceUrl(window.location.pathname + window.location.search + newHash);
      }
      setState(next);
    },
    [prefix, tabs, setState],
  );

  return { state, update };
}
