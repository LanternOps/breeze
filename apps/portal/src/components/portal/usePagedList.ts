import { useEffect, useRef, useState } from 'react';
import type { PaginatedResult } from '@/lib/api';
import { readerLeaves } from './readerLeaves';

/**
 * Paging for a list whose first page the server renders. The page stands in the
 * address as `#page=2` (the convention of NetworkAssetTable: list state lives in
 * the hash, never in the query), so a reload or the way back from a detail page
 * lands on the same rows.
 */

/**
 * Rows per page, for the server's first page and for every page after it. The most
 * the API gives at once: a sum over all rows is only shown when one page holds them.
 */
export const PAGE_SIZE = 100;

/**
 * Request config for pages read by the browser. The API lets browsers keep list
 * answers for 15 seconds and reuse them for 90 more, so an invoice paid a moment
 * ago would still be listed as owed. By the fetch standard a request that brings
 * its own If-None-Match goes past the browser cache; this value matches no answer.
 * With PUBLIC_API_URL set (local development) the API can stand on another origin,
 * and its CORS list does not allow this header: every page would fail, so it stays out.
 */
export const PAST_CACHE: { headers?: HeadersInit } = import.meta.env.PUBLIC_API_URL
  ? {}
  : { headers: { 'If-None-Match': '""' } };

/** The first page as a list component gets it from its Astro page. */
export interface FirstPage {
  /** The server's count of all rows; absent means the rows given are all there are. */
  total?: number;
  /** The transport error. Only its presence counts: its words are never shown. */
  error?: string | null;
}

interface PageState<T> {
  rows: T[];
  total: number;
  page: number;
  failed: boolean;
}

function readHashPage(): number {
  const page = Number(/^#page=(\d{1,6})$/.exec(window.location.hash)?.[1] ?? 1);
  return Math.max(1, page);
}

function writeHashPage(page: number) {
  const { pathname, search } = window.location;
  // Keep history.state: the view-transition router ignores "back" to an entry without it.
  window.history.replaceState(
    window.history.state,
    '',
    `${pathname}${search}${page > 1 ? `#page=${page}` : ''}`,
  );
}

/** 'missing' only when every page was read; 'failed' when one of them could not be. */
export type Search = 'running' | 'missing' | 'failed';

export type PagedList<T> = ReturnType<typeof usePagedList<T>>;

export function usePagedList<T>(
  label: string,
  initial: FirstPage & { rows: T[] },
  fetchPage: (page: number) => Promise<PaginatedResult<T>>,
) {
  const [state, setState] = useState<PageState<T>>({
    rows: initial.rows,
    total: initial.total ?? initial.rows.length,
    page: 1,
    failed: Boolean(initial.error),
  });
  const [busy, setBusy] = useState(false);
  const [search, setSearch] = useState<Search | null>(null);
  // Only the newest request may answer; leaving the page outdates all of them.
  const newest = useRef(0);
  const waiting = useRef(false);
  const region = useRef<HTMLDivElement>(null);
  const moveReader = useRef(false);

  function begin(): number {
    waiting.current = true;
    setBusy(true);
    setSearch(null);
    return ++newest.current;
  }
  function finish() {
    waiting.current = false;
    setBusy(false);
  }

  async function load(page: number): Promise<void> {
    const mine = begin();
    writeHashPage(page);
    const response = await fetchPage(page);
    if (mine !== newest.current) return;
    if (!response.data) {
      if (readerLeaves(response)) return;
      setState((s) => ({ ...s, page, failed: true }));
      finish();
      return;
    }
    const total = response.pagination?.total ?? response.data.length;
    const lastPage = Math.max(1, Math.ceil(total / PAGE_SIZE));
    // An old link, or rows gone since: show the last page there is.
    if (response.data.length === 0 && lastPage < page) return load(lastPage);
    // No rows where the server counts some: that is not an empty list.
    setState({ rows: response.data, total, page, failed: response.data.length === 0 && total > 0 });
    finish();
  }

  /** The reader asked for this page (or for another try): take them to its top. */
  function goTo(page: number) {
    if (waiting.current) return;
    moveReader.current = true;
    void load(page);
  }

  /** Reads page 1 again after a change. False when that failed; the list on screen then stays. */
  async function refresh(): Promise<boolean> {
    const mine = begin();
    const response = await fetchPage(1);
    if (mine !== newest.current) return true;
    if (readerLeaves(response)) return true;
    finish();
    if (!response.data) return false;
    writeHashPage(1);
    setState({
      rows: response.data,
      total: response.pagination?.total ?? response.data.length,
      page: 1,
      failed: false,
    });
    return true;
  }

  /** A row known to be the newest, for when the list could not be read again. */
  function prepend(row: T) {
    setState((s) =>
      s.failed || s.page > 1 ? s : { ...s, rows: [row, ...s.rows], total: s.total + 1 },
    );
  }

  /**
   * Looks for a row that is not on screen and shows its page. It starts at page 1, as rows
   * move between pages (devices by when they were last online). The list stays in use
   * meanwhile: asking for a page ends the search and its words, `search`.
   * Answers how it ended; null when the reader ended it.
   */
  async function find(match: (row: T) => boolean): Promise<'found' | 'missing' | 'failed' | null> {
    const mine = ++newest.current;
    setSearch('running');
    let total = state.total;
    for (let page = 1; (page - 1) * PAGE_SIZE < total; page += 1) {
      const response = await fetchPage(page);
      if (mine !== newest.current) return null;
      if (!response.data) {
        if (readerLeaves(response)) return null;
        setSearch('failed');
        return 'failed';
      }
      total = response.pagination?.total ?? total;
      if (response.data.some(match)) {
        setState({ rows: response.data, total, page, failed: false });
        setSearch(null);
        return 'found';
      }
    }
    setSearch('missing');
    return 'missing';
  }

  useEffect(() => {
    const page = readHashPage();
    if (page > 1) void load(page);
    return () => {
      newest.current += 1;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the address is read once, on arrival
  }, []);

  useEffect(() => {
    if (busy || !moveReader.current) return;
    moveReader.current = false;
    region.current?.focus({ preventScroll: true });
    region.current?.scrollIntoView?.({ block: 'start' });
  }, [busy]);

  const lastPage = Math.max(1, Math.ceil(state.total / PAGE_SIZE));
  const { rows, page, failed } = state;
  return {
    ...state,
    busy,
    search,
    /** Every row is on screen, so a sum or a sentence about all of them is true. */
    complete: !failed && page === 1 && rows.length >= state.total,
    refresh,
    prepend,
    find,
    retryProps: { busy, onRetry: () => goTo(page) },
    pagerProps: {
      page,
      lastPage,
      pageSize: PAGE_SIZE,
      rowCount: rows.length,
      totalLabel: String(state.total),
      failed,
      busy,
      onPage: goTo,
    },
    /** For the element around the list, its "could not load" part and its pager. */
    regionProps: {
      ref: region,
      role: 'group',
      tabIndex: -1,
      'aria-label': lastPage > 1 ? `${label}, page ${page} of ${lastPage}` : label,
      'aria-busy': busy,
      // scroll-mt: the top of the list does not stick to the window's edge.
      className: 'scroll-mt-4 outline-none',
    } as const,
  };
}

/**
 * False on the server and in the browser's first render, true from then on.
 * A relative time reads the clock, so it may only be drawn once the two no
 * longer have to agree (#5881).
 */
export function useMounted(): boolean {
  const [mounted, setMounted] = useState(false);
  useEffect(() => setMounted(true), []);
  return mounted;
}
