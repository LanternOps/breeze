// The patches list reads one page at a time: the server searches, filters,
// sorts and counts the whole catalog, or that of one ring.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { FilterConditionGroup, ListPageSize } from '@breeze/shared';
import { fetchWithAuth } from '../../stores/auth';
import type { FilterSupports, SetListFilter } from '../shared/filter/types';
import { useKnownTotal } from '../shared/list/useKnownTotal';
import { encodeListFilter, useListHashState, type ListHashState } from '../shared/list/useListHashState';
import { isCount, parsePagedAnswer, type PagedAnswer } from '../shared/list/usePagedRead';
import { readBody, useRead, type LoadError } from '../shared/states';
import type { Patch } from './PatchList';
import { normalizePatch } from './patchHelpers';
import { patchFilterForApi, patchListFilterSupports } from './patchListFilterQuery';
import { PATCHES_TABS, PATCH_LIST_HASH_PREFIX } from './patchesHash';

export const PATCH_PAGE_SIZES = [25, 50, 100, 200] as const satisfies readonly ListPageSize[];
export type PatchPageSize = (typeof PATCH_PAGE_SIZES)[number];
export const DEFAULT_PATCH_PAGE_SIZE: PatchPageSize = 25;
/** `PATCH_SEARCH_MAX_LENGTH` in the API. */
export const PATCH_SEARCH_MAX_LENGTH = 200;
/** `PATCH_FILTER_MAX_LENGTH` in the API: it refuses a longer one, however often it is asked. */
const PATCH_FILTER_MAX_LENGTH = 8_000;

/** The columns to sort by, in the words of both the address and the API. */
export const PATCH_SORT_KEYS = ['title', 'severity', 'source', 'os', 'releaseDate', 'approvalStatus'] as const;
export type PatchSortKey = (typeof PATCH_SORT_KEYS)[number];
const isSortKey = (key: string): key is PatchSortKey => (PATCH_SORT_KEYS as readonly string[]).includes(key);

/** `patches.class` of a list that also shows the patches no device needs. */
const ALL_PATCHES = 'all';

/** What the address says about the list (`patches.*`). */
export interface PatchListView {
  filter: FilterConditionGroup | null;
  search: string;
  /** The filter in the address when it cannot be read. */
  unreadableFilter: string | undefined;
  supports: FilterSupports;
  /** The filter cannot be applied: the list shows no rows, and never the rows of the rest of it. */
  held: boolean;
  /** Only patches that a device still needs, unless the address asks for all of them (`patches.class=all`). */
  neededOnly: boolean;
  setNeededOnly(on: boolean): void;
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
  const { search, sort } = state;
  const supports = useMemo(() => patchListFilterSupports(t), [t]);
  // One the API is too long for is as good as one that cannot be read.
  const { filter, unreadableFilter, asked } = useMemo(() => {
    const words = state.filter !== null && supports(state.filter).ok ? patchFilterForApi(state.filter) : null;
    const json = words === null ? null : JSON.stringify(words);
    return json !== null && json.length > PATCH_FILTER_MAX_LENGTH
      ? { filter: null, unreadableFilter: encodeListFilter(state.filter), asked: null }
      : { filter: state.filter, unreadableFilter: state.unreadableFilter, asked: json };
  }, [state.filter, state.unreadableFilter, supports]);
  const held = unreadableFilter !== undefined || (filter !== null && !supports(filter).ok);
  const neededOnly = state.cls !== ALL_PATCHES;
  const matches = useMemo(() => {
    const params = new URLSearchParams();
    if (neededOnly) params.set('needed', 'true');
    if (search.trim() !== '') params.set('search', search.trim().slice(0, PATCH_SEARCH_MAX_LENGTH));
    if (asked !== null) params.set('filter', asked);
    return params.toString();
  }, [search, asked, neededOnly]);
  const setNeededOnly = useCallback((on: boolean) => update({ cls: on ? null : ALL_PATCHES, page: 1 }), [update]);
  const resync = useCallback(() => update({}), [update]);
  return {
    filter,
    search,
    unreadableFilter,
    supports,
    held,
    neededOnly,
    setNeededOnly,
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

const decidedPatch = (patch: Patch, { ids, change }: PatchDecision): Patch => (ids.has(patch.id) ? { ...patch, ...change } : patch);

/**
 * What a selection keeps of a patch: what the bulk buttons act on and what
 * their questions say. The number of devices is known only of a patch that was
 * ticked in its row.
 */
export type TickedPatch = Pick<Patch, 'id' | 'title' | 'source' | 'version' | 'externalId' | 'approvalStatus' | 'approvedByRing' | 'deferUntil' | 'outstandingDeviceCount'>;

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
  /** Every patch that matches the search and the filter, or null when there are too many to select at once. */
  readMatching(signal: AbortSignal): Promise<TickedPatch[] | null>;
  /**
   * The patches of `ids` as they are now, whatever the search and the filter;
   * one that is gone is not among them. Null when the list is too long to tell.
   */
  readTicked(ids: readonly string[], signal: AbortSignal): Promise<ReadonlyMap<string, TickedPatch> | null>;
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

/** One read of `rows=selection`: the patches of a list all at once. Past the API's limit it holds the first of them. */
async function readSelection(url: string, signal: AbortSignal): Promise<{ patches: TickedPatch[]; truncated: boolean }> {
  const body = await readBody<{ data?: unknown; truncated?: unknown } | null>(await fetchWithAuth(url, { signal }));
  if (!Array.isArray(body?.data) || typeof body.truncated !== 'boolean') throw new Error('patches: malformed selection');
  const patches = body.data.map((row: Record<string, unknown>, index) => {
    const { id, title, source, version, externalId, approvalStatus, approvedByRing, deferUntil } = normalizePatch(row, index);
    return { id, title, source, version, externalId, approvalStatus, approvedByRing, deferUntil };
  });
  return { patches, truncated: body.truncated };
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
  const narrowed = matches ? `&${matches}` : '';
  const url = active && !held ? `${listUrl}&limit=${pageSize}&page=${page}${order}${narrowed}` : null;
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
  const decide = useCallback((decision: PatchDecision) => {
    const on = answerRef.current;
    setDecided((prev) => ({ on, scope: scopeRef.current, decisions: prev?.on === on ? [...prev.decisions, decision] : [decision] }));
    reload();
  }, [reload]);

  // In the order of the page: a selection that is cut off holds the rows a reader came by first.
  const selectionUrl = `${listUrl}&rows=selection${order}`;
  const readMatching = useCallback(async (signal: AbortSignal) => {
    const { patches: all, truncated } = await readSelection(`${selectionUrl}${narrowed}`, signal);
    return truncated ? null : all;
  }, [selectionUrl, narrowed]);
  const readTicked = useCallback(async (ids: readonly string[], signal: AbortSignal) => {
    const all = await readSelection(selectionUrl, signal);
    const now = new Map(all.patches.map((patch) => [patch.id, patch]));
    if (!all.truncated || ids.every((id) => now.has(id))) return now;
    // What is missing from an answer that is cut off can still be there: the
    // search and the filter it was ticked in leave fewer patches.
    if (!narrowed) return null;
    const matching = await readSelection(`${selectionUrl}${narrowed}`, signal);
    for (const patch of matching.patches) now.set(patch.id, patch);
    return !matching.truncated || ids.every((id) => now.has(id)) ? now : null;
  }, [selectionUrl, narrowed]);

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
    readMatching,
    readTicked,
  };
}
