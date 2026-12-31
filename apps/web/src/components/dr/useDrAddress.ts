import { useCallback, useEffect, useRef } from 'react';
import { parseHashGrammar, writeHashKeys } from '@/lib/hashParams';
import { replaceUrl } from '@/lib/replaceUrl';
import { readChoice, readId, readText } from '@/lib/useHashParams';
import { useHashState } from '@/lib/useHashState';
import { EXECUTION_STATUSES, PLAN_STATUSES } from './drLabels';

export type DrTab = 'plans' | 'executions';
export const TABS: readonly DrTab[] = ['plans', 'executions'];
const SEARCH_MAX = 200;
/** Of the keys the lists write beside those of the page: order, page and page size. */
export const PLANS_HASH_PREFIX = 'plans';
export const EXECUTIONS_HASH_PREFIX = 'runs';

/**
 * `#executions/<id>&plan=<id>&status=<status>`, or `#q=<text>&status=<status>` on
 * the plans, where `#plan=<id>` shows that one plan.
 */
export type DrAddress = {
  tab: DrTab;
  /** The execution that is open. */
  execution: string | null;
  search: string;
  status: string;
  planId: string;
  /** Another number when the address brought another filter: a link, Back. Not when one is chosen in the page. */
  arrival: number;
};

const filtersOf = ({ tab, search, status, planId }: DrAddress): string => JSON.stringify([tab, search, status, planId]);

export function parseAddress(hash: string): DrAddress {
  const { tab, selection, params } = parseHashGrammar(hash, TABS);
  const onExecutions = tab === 'executions';
  return {
    tab: onExecutions ? 'executions' : 'plans',
    // It goes into a request path, so only what can be an id.
    execution: onExecutions && selection && /^[\w-]+$/.test(selection) ? selection : null,
    search: onExecutions ? '' : readText(params, 'q', SEARCH_MAX) ?? '',
    status: readChoice<string>(params, 'status', onExecutions ? EXECUTION_STATUSES : PLAN_STATUSES) ?? '',
    planId: readId(params, 'plan') ?? '',
    arrival: 0,
  };
}

/** The address of one plan in the list of plans. By id: a name can be part of another one. */
export const planHash = (planId: string): string => `#plan=${encodeURIComponent(planId)}`;

const filterOf = (hash: string): string => {
  const at = hash.indexOf('&');
  return at === -1 ? '' : hash.slice(at);
};

/**
 * The tab, the open execution and the filters of the page, all in the address.
 * Null until the address was read, so that a list is asked for once, with the
 * filters it was opened with. Tab and execution are steps for Back; a filter is not.
 */
export function useDrAddress() {
  const shown = useRef<DrAddress | null>(null);
  const arrive = useCallback((hash: string): DrAddress => {
    const next = parseAddress(hash);
    const before = shown.current;
    const arrival = before ? before.arrival + (filtersOf(before) === filtersOf(next) ? 0 : 1) : 0;
    return { ...next, arrival };
  }, []);
  const [address, setAddress] = useHashState<DrAddress | null>(null, arrive);
  shown.current = address;

  // An answer that comes after the page was left must not write the next page's address.
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  const step = useCallback((hash: string) => {
    if (!mounted.current) return;
    window.location.hash = hash;
    setAddress(arrive(hash));
  }, [arrive, setAddress]);

  const openTab = useCallback((tab: DrTab) => step(tab === 'plans' ? '' : tab), [step]);
  const openPlanExecutions = useCallback((planId: string) => step(`executions&plan=${planId}`), [step]);
  /** Keeps the filters of the list behind it; `fresh` drops them, for a run that they may leave out. */
  const openExecution = useCallback((id: string | null, options: { fresh?: boolean } = {}) =>
    step(`executions${id ? `/${id}` : ''}${options.fresh ? '' : filterOf(window.location.hash)}`), [step]);

  const setFilter = useCallback((patch: { q?: string; status?: string; plan?: string }) => {
    const owned: Record<string, string[] | null> = Object.fromEntries(Object.entries(patch).map(([key, value]) => [key, value ? [value] : null]));
    // Other rows start at the first page, also while no list is there to see to it.
    for (const prefix of [PLANS_HASH_PREFIX, EXECUTIONS_HASH_PREFIX]) owned[`${prefix}.page`] = null;
    const { pathname, search, hash } = window.location;
    replaceUrl(`${pathname}${search}${writeHashKeys(hash, owned, TABS)}`);
    setAddress((before) => ({ ...parseAddress(window.location.hash), arrival: before?.arrival ?? 0 }));
  }, [setAddress]);

  return { address, openTab, openPlanExecutions, openExecution, setFilter };
}

/** Leaves only the tab: an execution, a plan or a search is of the organization that was left. */
export function forgetOrganizationInAddress(): void {
  const { pathname, search, hash } = window.location;
  const { tab } = parseHashGrammar(hash, TABS);
  replaceUrl(`${pathname}${search}${tab === 'executions' ? '#executions' : ''}`);
}
