import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { FilterConditionGroup } from '@breeze/shared';
import { writeHashKeys } from '../../../lib/hashParams';
import { replaceUrl } from '../../../lib/replaceUrl';
import { useHashState } from '../../../lib/useHashState';
import { encodeListFilter, linkableFilter, unreadableValue } from '../list/listFilterCodec';
import { parseListHash, type ListHashOptions } from '../list/useListHashState';
import { translateLegacyFilterKeys } from './legacyFilterKeys';
import { useStableFilter } from '../list/useStableFilter';
import type { FilterBarState, FilterSupports, SetListFilter } from './types';

const useIsomorphicLayoutEffect = typeof window === 'undefined' ? useEffect : useLayoutEffect;

type FilterHash = Pick<FilterBarState, 'filter' | 'search' | 'unreadable' | 'unreadableFilter'>;
const EMPTY: FilterHash = { filter: null, search: '', unreadable: false };

function read(hash: string, opts: ListHashOptions): FilterHash {
  const { filter, search, unreadableFilter } = parseListHash(hash, opts);
  return { filter, search, unreadable: unreadableFilter !== undefined, unreadableFilter };
}

export interface ListFilterHashOptions extends ListHashOptions {
  /** Whether the page can apply the whole filter; the same function the bar is given. */
  supports: FilterSupports;
}

export interface ListFilterHashState extends FilterBarState {
  /** False until the hash has been read. */
  ready: boolean;
  /** The filter cannot be read, or `supports` refuses it. */
  held: boolean;
  /** Another filter and search at once, in one write to the address: a press that shows exactly these rows. */
  replace(next: { filter: FilterConditionGroup | null; search: string }): void;
}

/**
 * The filter bar's state for a page whose list is not an `ObjectList`, or that
 * holds the filter for one (its `filterState`, with the same `hashPrefix`): the
 * same `filters` and `q` keys, so links survive a later move to one. It writes
 * no key of the page's own; a changed filter or search drops the list's `page`,
 * a place in other rows.
 *
 * Load nothing until `ready` (the hash is read after the first render), and
 * nothing while `held`: the page loads on `ready && !held`, and draws no rows,
 * bulk action, "all matching" or export meanwhile.
 */
export function useListFilterHash(opts: ListFilterHashOptions): ListFilterHashState {
  const optsRef = useRef<ListHashOptions>(opts);
  optsRef.current = opts;
  const [state, setState] = useHashState<FilterHash>(EMPTY, (hash) => read(hash, optsRef.current));
  const [ready, setReady] = useState(false);
  useIsomorphicLayoutEffect(() => setReady(true), []);

  // Old keys leave the URL each time the hash is adopted (on load, Back, an organization switch).
  // Not that of another page, which Back shows before this list is gone: its `status` is its own.
  const pageRef = useRef<string | null>(null);
  useIsomorphicLayoutEffect(() => {
    if (typeof window === 'undefined') return;
    pageRef.current ??= window.location.pathname;
    if (window.location.pathname !== pageRef.current) return;
    const next = translateLegacyFilterKeys(window.location.hash, optsRef.current);
    if (next !== window.location.hash) replaceUrl(window.location.pathname + window.location.search + next);
  }, [state]);

  const write = useCallback(
    (patch: { filter?: FilterConditionGroup | null; search?: string; stored?: boolean }) => {
      if (typeof window === 'undefined') return;
      const { hashPrefix, knownTabs = [] } = optsRef.current;
      const key = (name: string) => (hashPrefix ? `${hashPrefix}.${name}` : name);
      const owned: Record<string, string[] | null> = { [key('page')]: null };
      if ('filter' in patch) {
        const filter = patch.filter ?? null;
        const raw = (patch.stored && unreadableValue(filter)) || encodeListFilter(linkableFilter(filter));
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

  const setFilter = useCallback<SetListFilter>((filter, opts) => write({ filter, stored: opts?.stored }), [write]);
  const setSearch = useCallback((search: string) => write({ search }), [write]);
  const clearFilters = useCallback(() => write({ filter: null, search: '' }), [write]);
  const replace = useCallback<ListFilterHashState['replace']>(({ filter, search }) => write({ filter, search }), [write]);
  const filter = useStableFilter(state.filter);
  const held = state.unreadable || (filter !== null && !opts.supports(filter).ok);
  return { ...state, filter, held, ready, setFilter, setSearch, clearFilters, replace };
}
