import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { FilterConditionGroup } from '@breeze/shared';
import { writeHashKeys } from '../../../lib/hashParams';
import { replaceUrl } from '../../../lib/replaceUrl';
import { useHashState } from '../../../lib/useHashState';
import { encodeListFilter, linkableFilter } from '../list/listFilterCodec';
import { parseListHash, type ListHashOptions } from '../list/useListHashState';
import { translateLegacyFilterKeys } from './legacyFilterKeys';
import type { FilterBarState } from './types';

const useIsomorphicLayoutEffect = typeof window === 'undefined' ? useEffect : useLayoutEffect;

type FilterHash = Pick<FilterBarState, 'filter' | 'search' | 'unreadable'>;
const EMPTY: FilterHash = { filter: null, search: '', unreadable: false };

function read(hash: string, opts: ListHashOptions): FilterHash {
  const { filter, search, unreadableFilter } = parseListHash(hash, opts);
  return { filter, search, unreadable: unreadableFilter !== undefined };
}

/**
 * The filter bar's state for a page whose list is not an `ObjectList`: the
 * same `filters` and `q` keys, so links survive a later move to one. It writes
 * no key of the page's own; a changed filter or search drops the list's `page`,
 * a place in other rows.
 *
 * Load nothing until `ready` (the hash is read after the first render), and
 * nothing while `unreadable`.
 */
export function useListFilterHash(opts?: ListHashOptions): FilterBarState & { ready: boolean } {
  const optsRef = useRef<ListHashOptions>(opts ?? {});
  optsRef.current = opts ?? {};
  const [state, setState] = useHashState<FilterHash>(EMPTY, (hash) => read(hash, optsRef.current));
  const [ready, setReady] = useState(false);
  useIsomorphicLayoutEffect(() => setReady(true), []);

  // Old keys leave the URL each time the hash is adopted (on load, Back, an organization switch).
  useIsomorphicLayoutEffect(() => {
    if (typeof window === 'undefined') return;
    const next = translateLegacyFilterKeys(window.location.hash, optsRef.current);
    if (next !== window.location.hash) replaceUrl(window.location.pathname + window.location.search + next);
  }, [state]);

  const write = useCallback(
    (patch: { filter?: FilterConditionGroup | null; search?: string }) => {
      if (typeof window === 'undefined') return;
      const { hashPrefix, knownTabs = [] } = optsRef.current;
      const key = (name: string) => (hashPrefix ? `${hashPrefix}.${name}` : name);
      const owned: Record<string, string[] | null> = { [key('page')]: null };
      if ('filter' in patch) {
        const raw = encodeListFilter(linkableFilter(patch.filter ?? null));
        owned[key('filters')] = raw ? [raw] : null;
      }
      if (patch.search !== undefined) owned[key('q')] = patch.search ? [patch.search] : null;
      // From the URL, not from state: changes in quick succession each keep the last.
      const next = writeHashKeys(translateLegacyFilterKeys(window.location.hash, optsRef.current), owned, knownTabs);
      if (next !== window.location.hash) replaceUrl(window.location.pathname + window.location.search + next);
      setState(read(next, optsRef.current));
    },
    [setState],
  );

  const setFilter = useCallback((filter: FilterConditionGroup | null) => write({ filter }), [write]);
  const setSearch = useCallback((search: string) => write({ search }), [write]);
  const clearFilters = useCallback(() => write({ filter: null, search: '' }), [write]);
  return { ...state, ready, setFilter, setSearch, clearFilters };
}
