import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { checkListFilterBounds, MAX_LIST_FILTER_CONDITIONS } from '@breeze/shared';
import type { DeviceListQuery, DeviceOption, FilterConditionGroup } from '@breeze/shared';
import { combinePresetFilter, loadDevicePage } from '@/lib/deviceList/deviceListClient';
import type { DeviceRow } from '@/lib/deviceList/types';
import { i18n } from '@/lib/i18n';
import { getAmbientOrgId } from '../stores/auth';
import { withRequestLimit } from './requestLimit';
import type { UseDeviceOptionsResult } from './useDeviceOptions';

const PAGE_SIZE = 200;
const DEBOUNCE_MS = 250;
/** Times the pages are read from the first for a list that keeps moving, before the user is asked to retry. */
const FULL_READS = 2;

export type UseFilteredDeviceOptionsInput = {
  /** A complete condition group (`firstIncompleteRuleEntry` is null), or null for no filtered read. */
  filter: FilterConditionGroup | null;
  search?: string;
  status?: string;
  siteId?: string;
  osTypes: readonly string[];
  orgId?: string;
};

type Loaded = {
  /** The request these rows answer. */
  key: string;
  query: DeviceListQuery;
  options: DeviceOption[];
  total: number;
  error: Error | null;
};

type Pages = Pick<Loaded, 'query' | 'options' | 'total'>;

const toOption = (row: DeviceRow): DeviceOption => ({
  id: row.id,
  orgId: row.orgId,
  hostname: row.hostname,
  displayName: row.displayName,
  osType: row.os ?? '',
  status: row.status,
  maintenanceUntil: row.maintenanceUntil ?? null,
  siteId: row.siteId,
  siteName: row.siteName,
});

/**
 * The list reads a connected device in maintenance as Maintenance, not Online.
 * A picker that asks for Online means the devices that can be reached now, and
 * its unfiltered read (`/devices/options`) offers these, so they stay.
 */
const statusCondition = (status: string) => (status === 'online'
  ? { field: 'status', operator: 'in' as const, value: ['online', 'maintenance'] }
  : { field: 'status', operator: 'equals' as const, value: status });

const toError = (error: unknown): Error => (error instanceof Error ? error : new Error(String(error)));

async function readPage(query: DeviceListQuery, before: Pages | null, signal: AbortSignal): Promise<Pages> {
  const page = await withRequestLimit(signal, (limited) => loadDevicePage(query, limited));
  const byId = new Map((before?.options ?? []).map((option) => [option.id, option]));
  for (const row of page.rows) byId.set(row.id, toOption(row));
  return { query, options: [...byId.values()], total: page.total ?? Number.NaN };
}

const isLastPage = ({ query, total }: Pages): boolean => query.page * query.pageSize >= total;

/** Every row up to the page read is there: a list that moved between two page reads repeats or skips one. */
const isWhole = (pages: Pages, before: Pages | null): boolean =>
  (before === null || before.total === pages.total)
  && pages.options.length === (isLastPage(pages) ? pages.total : pages.query.page * pages.query.pageSize);

/** The next page; when the list moved since the last one, every page again from the first. */
async function readNextPage(before: Pages, signal: AbortSignal): Promise<Pages> {
  const lastPage = before.query.page + 1;
  const next = await readPage({ ...before.query, page: lastPage }, before, signal);
  if (isWhole(next, before)) return next;
  return readFromFirst(before.query, lastPage, signal);
}

/** Pages 1 to `lastPage`, read again when the list moved meanwhile (a page's rows and its total are separate reads too). */
async function readFromFirst(query: DeviceListQuery, lastPage: number, signal: AbortSignal): Promise<Pages> {
  for (let i = 0; i < FULL_READS; i++) {
    const pages = await tryReadPages(query, lastPage, signal);
    if (pages) return pages;
  }
  throw new Error(i18n.t('scripts:scriptExecutionModal.advancedFilter.listChanged'));
}

/** Null when the list moved between two reads. */
async function tryReadPages(query: DeviceListQuery, lastPage: number, signal: AbortSignal): Promise<Pages | null> {
  let pages = await readPage({ ...query, page: 1 }, null, signal);
  if (!isWhole(pages, null)) return null;
  while (pages.query.page < lastPage && !isLastPage(pages)) {
    const next = await readPage({ ...query, page: pages.query.page + 1 }, pages, signal);
    if (!isWhole(next, pages)) return null;
    pages = next;
  }
  return pages;
}

/**
 * The devices a condition group matches, together with search, status, site
 * and operating system, read page by page from `POST /devices/query` and
 * shaped as `useDeviceOptions` returns them; `page.total` is the size of the
 * whole matching set. Null while there is no filter to apply.
 *
 * Rows are tied to the request they answer, so from the render in which any
 * input changes the result is `loading` or `stale` until the new answer is in.
 */
export function useFilteredDeviceOptions(input: UseFilteredDeviceOptionsInput): UseDeviceOptionsResult | null {
  const { filter, status, siteId, osTypes, orgId } = input;
  const search = input.search?.trim() ?? '';
  const [attempt, setAttempt] = useState(0);
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const controllerRef = useRef<AbortController | null>(null);
  const loadingMore = useRef(false);

  const key = filter ? JSON.stringify([filter, search, status, siteId, osTypes, orgId, attempt]) : null;

  useEffect(() => {
    loadingMore.current = false;
    if (key === null || !filter) {
      setLoaded(null);
      return;
    }
    const controller = new AbortController();
    controllerRef.current = controller;
    const read = async () => {
      // The search reads the two names the picker shows, as `/devices/options` does.
      const narrowing: FilterConditionGroup = {
        operator: 'AND',
        conditions: [
          { field: 'osType', operator: 'in', value: [...osTypes] },
          ...(status ? [statusCondition(status)] : []),
          ...(search
            ? [{
              operator: 'OR' as const,
              conditions: (['hostname', 'displayName'] as const).map((field) => ({ field, operator: 'contains' as const, value: search })),
            }]
            : []),
        ],
      };
      const narrowingCount = narrowing.conditions.reduce((n, node) => n + ('conditions' in node ? node.conditions.length : 1), 0);
      // The organization `fetchWithAuth` would put on the unfiltered read.
      const scopeOrgId = orgId ?? getAmbientOrgId();
      const query: DeviceListQuery = {
        scope: { ...(scopeOrgId ? { orgIds: [scopeOrgId] } : {}), ...(siteId ? { siteIds: [siteId] } : {}) },
        class: 'agent',
        filter: combinePresetFilter(narrowing, filter),
        page: 1,
        pageSize: PAGE_SIZE,
      };
      try {
        const issue = checkListFilterBounds(query.filter);
        if (issue?.kind === 'conditions') {
          throw new Error(i18n.t('scripts:scriptExecutionModal.advancedFilter.tooManyConditions', {
            left: MAX_LIST_FILTER_CONDITIONS - narrowingCount,
            max: MAX_LIST_FILTER_CONDITIONS,
          }));
        }
        if (issue) throw new Error(i18n.t('scripts:scriptExecutionModal.advancedFilter.tooLarge'));
        const pages = await readFromFirst(query, 1, controller.signal);
        if (!controller.signal.aborted) setLoaded({ key, ...pages, error: null });
      } catch (error) {
        if (!controller.signal.aborted) setLoaded({ key, query, options: [], total: 0, error: toError(error) });
      }
    };
    const timer = window.setTimeout(() => void read(), DEBOUNCE_MS);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
    // `key` holds every input of the read, so it is the only dependency.
  }, [key]);

  const loadMore = useCallback(async () => {
    const controller = controllerRef.current;
    if (!loaded || loaded.key !== key || loaded.error || isLastPage(loaded) || !controller || loadingMore.current) return;
    loadingMore.current = true;
    try {
      const pages = await readNextPage(loaded, controller.signal);
      if (!controller.signal.aborted) setLoaded({ key: loaded.key, ...pages, error: null });
    } catch (error) {
      if (!controller.signal.aborted) setLoaded({ ...loaded, error: toError(error) });
    } finally {
      if (!controller.signal.aborted) loadingMore.current = false;
    }
  }, [key, loaded]);

  const retry = useCallback(() => setAttempt((n) => n + 1), []);

  return useMemo(() => {
    if (key === null) return null;
    const current = loaded?.key === key ? loaded : null;
    const state = !loaded ? 'loading'
      : !current ? 'stale'
        : current.error ? 'error'
          : current.options.length > 0 ? 'ready' : 'empty';
    return {
      options: loaded?.options ?? [],
      page: current && !current.error
        ? {
          nextCursor: null,
          returned: current.options.length,
          total: current.total,
          hasMore: !isLastPage(current),
          observedAt: '',
        }
        : null,
      state,
      error: current?.error ?? null,
      canSubmit: state === 'ready' || state === 'empty',
      loadMore,
      retry,
    };
  }, [key, loaded, loadMore, retry]);
}
