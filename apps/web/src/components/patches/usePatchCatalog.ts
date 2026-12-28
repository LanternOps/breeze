// The patches list reads one page at a time: the server searches, filters,
// sorts and counts the whole catalog, or that of one ring.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { FilterConditionGroup, ListPageSize } from '@breeze/shared';
import { fetchWithAuth } from '../../stores/auth';
import type { FilterSupports, SetListFilter } from '../shared/filter/types';
import { lastPage } from '../shared/list/ListPager';
import { useKnownTotal } from '../shared/list/useKnownTotal';
import { useListHashState, type ListHashState } from '../shared/list/useListHashState';
import { isCount, parsePagedAnswer, type PagedAnswer } from '../shared/list/usePagedRead';
import { readBody, useRead, type LoadError } from '../shared/states';
import type { Patch } from './PatchList';
import { normalizePatch } from './patchHelpers';
import { patchFilterForApi, patchListFilterSupports } from './patchListFilterQuery';
import { PATCHES_TABS, PATCH_LIST_HASH_PREFIX } from './patchesHash';

export const PATCH_PAGE_SIZES = [25, 50, 100, 200] as const satisfies readonly ListPageSize[];
export type PatchPageSize = (typeof PATCH_PAGE_SIZES)[number];
export const DEFAULT_PATCH_PAGE_SIZE: PatchPageSize = 25;
/** The most rows the API gives at once: "select all matching" reads in steps of it. */
const LARGEST_PAGE = 200;
/** `PATCH_SEARCH_MAX_LENGTH` in the API. */
export const PATCH_SEARCH_MAX_LENGTH = 200;

/** The columns to sort by, in the words of both the address and the API. */
export const PATCH_SORT_KEYS = ['title', 'severity', 'source', 'os', 'releaseDate', 'approvalStatus'] as const;
export type PatchSortKey = (typeof PATCH_SORT_KEYS)[number];
const isSortKey = (key: string): key is PatchSortKey => (PATCH_SORT_KEYS as readonly string[]).includes(key);

/** What the address says about the list (`patches.*`). */
export interface PatchListView {
  filter: FilterConditionGroup | null;
  search: string;
  /** The filter in the address when it cannot be read. */
  unreadableFilter: string | undefined;
  supports: FilterSupports;
  /** The filter cannot be applied: the list shows no rows, and never the rows of the rest of it. */
  held: boolean;
  sortKey: PatchSortKey | null;
  sortDir: 'asc' | 'desc';
  page: number;
  pageSize: PatchPageSize;
  /** Which rows are asked for, as the API takes it; the order and the page are not part of it. */
  matches: string;
  update(patch: Partial<ListHashState>): void;
  setFilter: SetListFilter;
  /** Takes the address as it is now, after the page wrote it. */
  resync(): void;
}

export function usePatchListView(): PatchListView {
  const { t } = useTranslation('patches');
  const { state, update, setFilter } = useListHashState({ hashPrefix: PATCH_LIST_HASH_PREFIX, knownTabs: PATCHES_TABS });
  const { filter, unreadableFilter, search, sort } = state;
  const supports = useMemo(() => patchListFilterSupports(t), [t]);
  const held = unreadableFilter !== undefined || (filter !== null && !supports(filter).ok);
  const matches = useMemo(() => {
    const params = new URLSearchParams();
    if (search.trim() !== '') params.set('search', search.trim().slice(0, PATCH_SEARCH_MAX_LENGTH));
    const asked = held ? null : patchFilterForApi(filter);
    if (asked) params.set('filter', JSON.stringify(asked));
    return params.toString();
  }, [search, filter, held]);
  const resync = useCallback(() => update({}), [update]);
  return {
    filter,
    search,
    unreadableFilter,
    supports,
    held,
    sortKey: sort && isSortKey(sort.key) ? sort.key : null,
    sortDir: sort?.dir ?? 'asc',
    page: state.page,
    pageSize: PATCH_PAGE_SIZES.find((size) => size === state.pageSize) ?? DEFAULT_PATCH_PAGE_SIZE,
    matches,
    update,
    setFilter,
    resync,
  };
}

/** What a decision made here changed on the patches it was made on. */
export interface PatchDecision {
  ids: ReadonlySet<string>;
  change: Partial<Pick<Patch, 'approvalStatus' | 'deferUntil' | 'approvedByRing'>>;
}

export const decidedPatch = (patch: Patch, { ids, change }: PatchDecision): Patch => (ids.has(patch.id) ? { ...patch, ...change } : patch);

interface CatalogAnswer {
  scope: string;
  matches: string;
  patches: Patch[];
  total: number;
  catalogTotal: number;
  counts: Record<string, number> | null;
}

export interface PatchCatalog {
  /** Which list this is: the ring, whether only its held patches, and the organization. */
  scope: string;
  /** The rows of the page; while another page of the same list is read, the rows before it. */
  patches: Patch[];
  /** How many match; null while that is not known. It stays while a page is read and after that failed. */
  total: number | null;
  /** How many there are without the search and the filter. */
  catalogTotal: number | null;
  /** How many rows choosing each source leaves beside the rest of the filter. */
  counts: Record<string, number> | null;
  /** Nothing to show yet. */
  loading: boolean;
  /** A read is under way; there can be rows on screen. */
  busy: boolean;
  /** The read under way is for the rows on screen themselves. */
  reloading: boolean;
  /** The rows are those of an earlier search or filter. */
  outdated: boolean;
  /** Why the page could not be read. Beside rows: they are from before. */
  error: LoadError | null;
  /** The last decision made in this list, for whoever holds rows of other pages. */
  decision: PatchDecision | null;
  reload(): void;
  /** Shows a decision at once and reads the page again. */
  decide(decision: PatchDecision): void;
  /** Every patch that matches, over all pages, with what was decided meanwhile. Throws when they cannot all be had. */
  readAllMatching(signal: AbortSignal): Promise<Patch[]>;
}

type Body = PagedAnswer<Record<string, unknown>> & { counts?: unknown; pagination: { total: number; catalogTotal?: unknown } };

async function readPage(url: string, signal: AbortSignal): Promise<Omit<CatalogAnswer, 'scope' | 'matches'>> {
  const body = parsePagedAnswer<Body>(await readBody<unknown>(await fetchWithAuth(url, { signal })));
  if (!body) throw new Error('patches: malformed response');
  const { total, catalogTotal } = body.pagination;
  return {
    patches: body.data.map((row, index) => normalizePatch(row, index)),
    total,
    catalogTotal: isCount(catalogTotal) ? catalogTotal : total,
    counts: body.counts && typeof body.counts === 'object' ? (body.counts as Record<string, number>) : null,
  };
}

/**
 * One page of the list at `listUrl` (it carries `view=catalog`), as `view` asks
 * for it. `scope` names the list: nothing of another one is ever shown, nor its
 * late answer. The rows stay while another page, search or order of the same
 * list is read, and under a failure of the same page.
 */
export function usePatchCatalog({ listUrl, scope, view, active }: {
  listUrl: string;
  scope: string;
  view: PatchListView;
  /** False on another tab: nothing is read. */
  active: boolean;
}): PatchCatalog {
  const { matches, held, sortKey, sortDir, page, pageSize } = view;
  const order = sortKey ? `&sortBy=${sortKey}&sortDir=${sortDir}` : '';
  const pageUrl = useCallback(
    (limit: number, number: number) => `${listUrl}&limit=${limit}&page=${number}${order}${matches ? `&${matches}` : ''}`,
    [listUrl, order, matches],
  );

  const url = active && !held ? pageUrl(pageSize, page) : null;
  const read = useRead<CatalogAnswer>(
    url === null ? null : JSON.stringify([scope, url]),
    async (_key, signal) => ({ scope, matches, ...(await readPage(url!, signal)) }),
    { keepOnFailure: (answer) => answer.patches.length > 0 },
  );

  // As `usePagedRead`: the rows before stay while the next page of the same list is read.
  const kept = useRef<CatalogAnswer | null>(null);
  useEffect(() => {
    if (read.data !== null) kept.current = read.data;
    else if (read.error) kept.current = null;
  }, [read.data, read.error]);
  const before = read.error === null && !held && kept.current?.scope === scope ? kept.current : null;
  const answer = read.data ?? before;

  // A decision is shown on the answer it was made on, and is gone with the next one: that was read after it.
  const [decided, setDecided] = useState<{ on: CatalogAnswer | null; scope: string; decisions: PatchDecision[] } | null>(null);
  const answerRef = useRef(answer);
  answerRef.current = answer;
  const scopeRef = useRef(scope);
  scopeRef.current = scope;
  const decisions = decided !== null && decided.on === answer ? decided.decisions : null;
  const patches = useMemo(
    () => (answer?.patches ?? []).map((patch) => (decisions ?? []).reduce(decidedPatch, patch)),
    [answer, decisions],
  );

  const outdated = answer !== null && answer.matches !== matches;
  const total = useKnownTotal(JSON.stringify([scope, matches]), answer && !outdated ? answer.total : null);

  const { reload } = read;
  // Every decision made here, for a reading of all pages that began before it.
  const made = useRef<PatchDecision[]>([]);
  const decide = useCallback((decision: PatchDecision) => {
    made.current.push(decision);
    const on = answerRef.current;
    setDecided((prev) => ({ on, scope: scopeRef.current, decisions: prev?.on === on ? [...prev.decisions, decision] : [decision] }));
    reload();
  }, [reload]);

  const readAllMatching = useCallback(async (signal: AbortSignal) => {
    const madeBefore = made.current.length;
    // A catalog that changes under the reading can give a row on two pages, and
    // leave another one out: then it is read once more, and never taken short.
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      const all = new Map<string, Patch>();
      let total = 0;
      for (let number = 1, last = 1; number <= last; number += 1) {
        const step = await readPage(pageUrl(LARGEST_PAGE, number), signal);
        for (const patch of step.patches) all.set(patch.id, patch);
        total = step.total;
        last = step.patches.length === 0 ? number : lastPage(total, LARGEST_PAGE);
      }
      if (all.size >= total) return [...all.values()].map((patch) => made.current.slice(madeBefore).reduce(decidedPatch, patch));
    }
    throw new Error('patches: the list changed while it was read');
  }, [pageUrl]);

  return {
    scope,
    patches,
    total: held ? null : total,
    catalogTotal: answer?.catalogTotal ?? null,
    counts: outdated ? null : answer?.counts ?? null,
    loading: url !== null && answer === null && read.error === null,
    busy: read.loading,
    reloading: read.loading && read.data !== null,
    outdated,
    error: read.error,
    decision: decided?.scope === scope ? decided.decisions.at(-1) ?? null : null,
    reload,
    decide,
    readAllMatching,
  };
}
