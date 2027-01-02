import { useCallback, useEffect, useMemo, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import type { FilterConditionGroup, ListPageSize } from '@breeze/shared';
import { parseHashGrammar, writeHashKeys } from '../../../lib/hashParams';
import { pushUrl, replaceUrl } from '../../../lib/replaceUrl';
import { useHashState } from '../../../lib/useHashState';
import { useOrgStore } from '../../../stores/orgStore';
import type { FilterBarState, FilterSupports } from '../../shared/filter/types';
import { useListFilterHash } from '../../shared/filter/useListFilterHash';
import { useRead, type Read } from '../../shared/states';
import { pageFrom, useAddressKeys } from '../useAddressKeys';
import { useListPaging } from '../useListPaging';
import { EDR_TABS, edrFilterSupports, edrRequest, type EdrRequest, type EdrTab } from './edrFilter';

export interface EdrPage<Row> {
  rows: Row[];
  total: number;
}

export type EdrListRequest = EdrRequest & { search?: string; limit: number; offset: number };

export interface OpenFinding<Row> {
  /** The finding, or null while it is looked for and when it is not there. */
  row: Row | null;
  /** False once the finding left the rows: what is shown is what it was, and nothing acts on it. */
  current: boolean;
  /** The search through the other pages of the list, or the failure of the list itself. */
  lookup: Read<{ row: Row | null }>;
}

export interface EdrList<Row, Page extends EdrPage<Row>> {
  bar: FilterBarState;
  supports: FilterSupports;
  byOrganization: boolean;
  /** The filter of the address cannot be read or sent: nothing is loaded. */
  held: boolean;
  filtered: boolean;
  read: Read<Page>;
  rows: Row[];
  /** What the server counted for this filter; null until it has answered. */
  total: number | null;
  /** The filter, search and organization, without the page. */
  listKey: string;
  page: number;
  goToPage(page: number): void;
  pageSize: ListPageSize;
  setPageSize(size: ListPageSize): void;
  reload(): void;
  openRow(id: string): void;
  closeRow(): void;
  open: OpenFinding<Row> | null;
}

const KEYS = ['page', 'size'] as const;
/** The sizes a page can have; every route of the tabs takes them. */
export const EDR_PAGE_SIZES: readonly ListPageSize[] = [25, 50, 100];
const KNOWN = { size: EDR_PAGE_SIZES.map(String) };
const organizationOf = (filter: FilterConditionGroup | null) => edrRequest(filter).orgId;
/** On the history entry that opening a finding added: the finding. */
const OPENED_MARK = 'edrFindingOpened';
const openIn = (hash: string): string => parseHashGrammar(hash, EDR_TABS).params.open?.[0] ?? '';
const addressWithOpen = (id: string | null): string =>
  `${window.location.pathname}${window.location.search}${writeHashKeys(window.location.hash, { open: id ? [id] : null }, EDR_TABS)}`;
const NOTHING: never[] = [];
/** How far a finding of a link is looked for: the pages of this size that are read, one after the other. */
const LOOKUP_PAGE = 200;
const LOOKUP_PAGES = 5;

/**
 * The open finding, in the address. Back closes it, and closing it takes back
 * the entry that opening added, so the next Back leaves the page.
 */
function useOpenId(): [string, (id: string) => void, () => void, () => void] {
  const [openId, setOpenId] = useHashState<string>('', openIn);
  // The step back comes later than the close: a second close may not step again.
  const steppingBack = useRef(false);
  useEffect(() => {
    const arrived = () => { steppingBack.current = false; };
    window.addEventListener('hashchange', arrived);
    return () => window.removeEventListener('hashchange', arrived);
  }, []);
  const open = useCallback((id: string) => {
    setOpenId(id);
    pushUrl(addressWithOpen(id), { [OPENED_MARK]: id });
  }, [setOpenId]);
  const close = useCallback(() => {
    setOpenId('');
    if (steppingBack.current) return;
    const opened = (window.history.state as Record<string, unknown> | null)?.[OPENED_MARK];
    if (opened && opened === openIn(window.location.hash)) {
      steppingBack.current = true;
      window.history.back();
      return;
    }
    replaceUrl(addressWithOpen(null));
  }, [setOpenId]);
  /** Takes it out of the address, without a step back: the list it belonged to is gone. */
  const forget = useCallback(() => {
    setOpenId('');
    replaceUrl(addressWithOpen(null));
  }, [setOpenId]);
  return [openId, open, close, forget];
}

/**
 * One tab of the EDR page: its filter, search, page and open finding in the
 * address, `#<tab>&filters=…&q=…&page=…&size=…&open=…`, and the rows they ask for.
 */
export function useEdrList<Row extends { id: string }, Page extends EdrPage<Row>>({ tab, defaultPageSize, load }: {
  tab: EdrTab;
  defaultPageSize: ListPageSize;
  load(request: EdrListRequest): Promise<Page>;
}): EdrList<Row, Page> {
  const { t } = useTranslation(['security', 'common']);
  const viewOrgId = useOrgStore((s) => s.currentOrgId);
  const supports = useMemo(() => edrFilterSupports(t, tab, viewOrgId), [t, tab, viewOrgId]);
  const state = useListFilterHash({ knownTabs: EDR_TABS, supports });
  const { filter, search, held, ready, setFilter, setSearch, clearFilters } = state;
  const [keys, setKeys] = useAddressKeys(KEYS, KNOWN);
  const [openId, openRow, closeRow, forgetOpen] = useOpenId();
  const pageSize = keys.size ? Number(keys.size) as ListPageSize : defaultPageSize;
  const page = pageFrom(keys.page);
  const goToPage = useCallback((next: number) => setKeys({ page: next === 1 ? '' : String(next) }), [setKeys]);
  // Another filter starts at page 1, and the page goes first, so that the rows are asked for once.
  const bar = useMemo<FilterBarState>(() => ({
    ...state,
    setFilter: (next, ...rest) => {
      setKeys({ page: '' });
      // An open finding is one of its organization's, and goes with it.
      if (organizationOf(next) !== organizationOf(filter)) forgetOpen();
      setFilter(next, ...rest);
    },
    setSearch: (next) => { setKeys({ page: '' }); setSearch(next); },
    clearFilters: () => {
      setKeys({ page: '' });
      if (held || organizationOf(filter)) forgetOpen();
      clearFilters();
    },
  }), [state, filter, held, setKeys, setFilter, setSearch, clearFilters, forgetOpen]);

  const text = search.trim();
  const request = held ? null : { ...edrRequest(filter), search: text || undefined };
  const listKey = JSON.stringify([tab, viewOrgId, request]);
  // Another page or filter starts empty, for these are not its rows; the same one, read again, keeps them.
  const answer = useRead<Page>(
    ready && request ? JSON.stringify([listKey, page, pageSize]) : null,
    () => load({ ...request!, limit: pageSize, offset: (page - 1) * pageSize }),
  );
  const { read, known } = useListPaging(answer, {
    listKey: `${listKey}/${pageSize}`,
    page,
    goToPage,
    rowsOf: (data: Page) => data.rows.length,
    pagesOf: (data: Page) => Math.ceil(data.total / pageSize),
  });
  const rows = read.data?.rows ?? NOTHING;

  const isOpen = (row: Row) => row.id === openId;
  const inRows = openId ? rows.find(isOpen) : undefined;
  const lookup = useRead<{ row: Row | null }>(
    openId && request && read.data && !inRows ? JSON.stringify([listKey, openId]) : null,
    async (_key, signal) => {
      // A link can search for a name that the finding no longer has: then once more without it.
      for (const search of request!.search ? [request!.search, undefined] : [undefined]) {
        for (let n = 0; n < LOOKUP_PAGES && !signal.aborted; n += 1) {
          const found = await load({ ...request!, search, limit: LOOKUP_PAGE, offset: n * LOOKUP_PAGE });
          const row = found.rows.find(isOpen);
          if (row) return { row };
          if ((n + 1) * LOOKUP_PAGE >= found.total) break;
        }
      }
      return { row: null };
    },
    // Up to ten pages one after the other.
    { timeoutMs: 60_000 },
  );
  const present = inRows ?? lookup.data?.row ?? null;
  // What is open stays open while the list is read again, also when the finding left it.
  const seen = useRef<{ key: string; row: Row } | null>(null);
  const seenKey = JSON.stringify([viewOrgId, openId]);
  if (present) seen.current = { key: seenKey, row: present };
  const kept = seen.current?.key === seenKey ? seen.current.row : null;

  // Without the list nothing is looked up: its failure is then what the open finding has to say.
  const listFailed: Read<{ row: Row | null }> | null = read.error && { data: null, error: read.error, loading: read.loading, loadedAt: null, reload: read.reload };

  const { reload: reloadList } = read;
  const { reload: reloadLookup } = lookup;
  return {
    bar,
    supports,
    byOrganization: viewOrgId === null,
    held,
    filtered: filter !== null || text !== '',
    read,
    rows,
    total: known?.total ?? null,
    listKey,
    page,
    goToPage,
    pageSize,
    setPageSize: useCallback((size: ListPageSize) => setKeys({ page: '', size: size === defaultPageSize ? '' : String(size) }), [setKeys, defaultPageSize]),
    reload: useCallback(() => { reloadList(); reloadLookup(); }, [reloadList, reloadLookup]),
    openRow,
    closeRow,
    open: openId ? { row: present ?? kept, current: present !== null, lookup: listFailed ?? lookup } : null,
  };
}
