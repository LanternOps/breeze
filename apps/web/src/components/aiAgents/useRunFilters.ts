import { useCallback, useEffect, useLayoutEffect, useMemo, useRef } from 'react';
import type { TFunction } from 'i18next';
import type { FilterConditionGroup } from '@breeze/shared';
import { keepHashAcrossOrgSwitch } from '@/lib/orgSwitch';
import { replaceUrl } from '@/lib/replaceUrl';
import { useHashState } from '@/lib/useHashState';
import { useOrgStore } from '../../stores/orgStore';
import { translateLegacyFilterKeys } from '../shared/filter/legacyFilterKeys';
import type { FilterBarState, FilterSupports } from '../shared/filter/types';
import { useListFilterHash } from '../shared/filter/useListFilterHash';
import { encodeListFilter } from '../shared/list/listFilterCodec';
import { parseListHash } from '../shared/list/useListHashState';
import { writeHashKeys } from '../../lib/hashParams';
import { useOrganizationFilter } from './OrganizationFilter';
import {
  addRunFilterParams, countedFromHash, foldAgentParam, isRunFilterId, runFilterSupports, runFilterValue, RUNS_LEGACY_KEYS, withoutCounted,
  withoutRunFilter, type CountedRuns,
} from './runFilterQuery';

const useIsomorphicLayoutEffect = typeof window === 'undefined' ? useEffect : useLayoutEffect;
const RUNS_HASH = { legacyKeys: RUNS_LEGACY_KEYS };

export interface RunFilters {
  /** The state of the filter bar. */
  bar: FilterBarState;
  supports: FilterSupports;
  /** False until the address has been read. */
  ready: boolean;
  /** The address names a filter that cannot be asked for: nothing is read and no row shown. */
  held: boolean;
  counted: CountedRuns | null;
  removeCounted: () => void;
  agentId: string;
  /** Lets one condition go, and keeps the rest. */
  remove: (field: string) => void;
  /** The organization of the address, whatever the header shows. */
  askedOrg: string;
  /** The organization the list is filtered to: none while the header selects one. */
  orgFilter: string;
  /** Anything that leaves runs out. */
  active: boolean;
  /** Anything but the organization does. */
  narrowed: boolean;
  /** Adds the filter to a request made at `now`. */
  addTo: (params: URLSearchParams, now: number) => void;
}

/** What the runs page is filtered by. All of it is in the address. */
export function useRunFilters(t: TFunction<'settings'>): RunFilters {
  // Before the hooks below read the address: `?agentId=` would come back on a reload.
  useIsomorphicLayoutEffect(() => {
    const search = new URLSearchParams(window.location.search);
    if (!search.has('agentId')) return;
    const hash = foldAgentParam(search.get('agentId'), window.location.hash);
    search.delete('agentId');
    const query = search.toString();
    replaceUrl(`${window.location.pathname}${query ? `?${query}` : ''}${hash}`);
  }, []);

  const supports = useMemo(() => runFilterSupports(t), [t]);
  const { filter, setFilter, clearFilters, unreadable, unreadableFilter, held, ready } = useListFilterHash({ ...RUNS_HASH, supports });
  const [countedState, setCountedState] = useHashState<CountedRuns | 'unreadable' | null>(null, countedFromHash);
  const countedUnreadable = countedState === 'unreadable';
  // The same object while it says the same.
  const countedRef = useRef<CountedRuns | null>(null);
  const read = countedState === 'unreadable' ? null : countedState;
  if (JSON.stringify(read) !== JSON.stringify(countedRef.current)) countedRef.current = read;
  const counted = countedRef.current;

  const removeCounted = useCallback(() => {
    const next = withoutCounted(window.location.hash);
    if (next !== window.location.hash) replaceUrl(window.location.pathname + window.location.search + next);
    setCountedState(null);
  }, [setCountedState]);

  const orgId = runFilterValue(filter, 'orgId');
  // One that is no id is no organization to speak of: the bar shows it as the filter that cannot be applied.
  const askedOrg = isRunFilterId(orgId) ? orgId : '';
  const orgFilter = useOrganizationFilter(askedOrg);
  // While the header selects the organization, the one of the address is no filter of the
  // list: `LinkOrganizationNotice` speaks of it, and an edit of the rest keeps it.
  const keptOrg = askedOrg && !orgFilter ? askedOrg : '';
  const shown = useMemo(() => (keptOrg ? withoutRunFilter(filter, 'orgId') : filter), [filter, keptOrg]);

  const bar = useMemo<FilterBarState>(() => ({
    filter: shown,
    setFilter: (next, opts) => {
      if (countedUnreadable) removeCounted();
      const org = { field: 'orgId', operator: 'equals' as const, value: keptOrg };
      const whole: FilterConditionGroup | null = keptOrg ? { operator: 'AND', conditions: [org, ...(next?.conditions ?? [])] } : next;
      setFilter(whole, opts);
    },
    // The list has no search.
    search: '',
    setSearch: () => {},
    clearFilters: () => {
      removeCounted();
      clearFilters();
    },
    unreadable: unreadable || countedUnreadable,
    unreadableFilter,
  }), [shown, keptOrg, setFilter, clearFilters, removeCounted, unreadable, unreadableFilter, countedUnreadable]);

  const remove = useCallback((field: string) => setFilter(withoutRunFilter(filter, field)), [filter, setFilter]);

  // A switch to the organization of the link is a step into that link: the rest of it stays.
  useEffect(() => keepHashAcrossOrgSwitch(() => {
    const hash = translateLegacyFilterKeys(window.location.hash, RUNS_HASH);
    const { filter: held } = parseListHash(hash, RUNS_HASH);
    const orgId = runFilterValue(held, 'orgId');
    if (!orgId || orgId !== useOrgStore.getState().currentOrgId) return null;
    const rest = encodeListFilter(withoutRunFilter(held, 'orgId'));
    return writeHashKeys(hash, { filters: rest ? [rest] : null }, []);
  }), []);

  const addTo = useCallback((params: URLSearchParams, now: number) => {
    addRunFilterParams(params, filter, now);
    if (orgFilter) params.set('orgId', orgFilter);
    if (!counted) return;
    params.set('counted', counted.counter);
    params.set('fromDay', counted.from);
    params.set('toDay', counted.to);
  }, [filter, orgFilter, counted]);

  const narrowed = withoutRunFilter(filter, 'orgId') !== null || counted !== null;
  return {
    bar, supports, ready, held: held || countedUnreadable, counted, removeCounted,
    agentId: runFilterValue(filter, 'agentId'), remove, askedOrg, orgFilter,
    active: narrowed || orgFilter !== '', narrowed, addTo,
  };
}
