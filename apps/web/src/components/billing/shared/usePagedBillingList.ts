import { useCallback, useEffect, useRef, useState } from 'react';
import type { BillingListParams } from '../../../lib/api/billingList';

const SEARCH_DEBOUNCE_MS = 300;
/** The server's page size. */
const PAGE_SIZE = 50;
/** The longest search the server takes. */
export const SEARCH_MAX_LENGTH = 200;

/** The search text once typing pauses. Clearing the box takes effect at once. */
export function useDebouncedSearch(text: string): string {
  const trimmed = text.trim();
  const [settled, setSettled] = useState(trimmed);
  useEffect(() => {
    const timer = setTimeout(() => setSettled(trimmed), trimmed ? SEARCH_DEBOUNCE_MS : 0);
    return () => clearTimeout(timer);
  }, [trimmed]);
  return trimmed ? settled : '';
}

export interface PagedBillingList<T> {
  rows: T[];
  /** Records the filters match on the server; null when the server did not say. */
  total: number | null;
  /** The list is being read from the top. `rows` still holds the previous answer. */
  loading: boolean;
  /** Reading from the top failed. */
  error: string | undefined;
  forbidden: boolean;
  hasMore: boolean;
  loadingMore: boolean;
  /** Reading a further page failed; the rows already shown stay. */
  moreError: boolean;
  reload: () => void;
  loadMore: () => void;
}

interface Options {
  /** Reads one page. A new function (new filters, search or sort) reads the list from the top. */
  request: (page: Pick<BillingListParams, 'cursor' | 'includeTotal'>) => Promise<Response>;
  loadError: string;
  onUnauthorized: () => void;
  /** Other rows take the place of the shown ones (not: a page is added). Runs in
   *  the same update, so a selection is never left on rows that are gone. */
  onReplaced: () => void;
}

/**
 * The rows behind the invoice, quote and contract lists: the first page, further
 * pages by cursor, and the number of records there are in all.
 */
export function usePagedBillingList<T extends { id: string }>({ request, loadError, onUnauthorized, onReplaced }: Options): PagedBillingList<T> {
  const [rows, setRows] = useState<T[]>([]);
  const [total, setTotal] = useState<number | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string>();
  const [forbidden, setForbidden] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [moreError, setMoreError] = useState(false);
  // Records vanished while paging, so counting rows no longer tells where the end is.
  const [tailOpen, setTailOpen] = useState(false);
  const topTotal = useRef(0);
  // Latest-request-wins. A deep-linked load (`#status=paid`) reads twice — once
  // with the SSR-safe default filters, then again once useHashState adopts the
  // hash (#2421) — and the first answer can arrive last. A new read from the top
  // also retires a "load more" that is still under way.
  const seq = useRef(0);
  const rowsRef = useRef<T[]>([]);
  // Messages and handlers may change identity (language); only `request` reloads.
  const latest = useRef({ loadError, onUnauthorized, onReplaced });
  latest.current = { loadError, onUnauthorized, onReplaced };

  const reload = useCallback(async () => {
    const mine = ++seq.current;
    setLoading(true);
    setError(undefined);
    setForbidden(false);
    setLoadingMore(false);
    setMoreError(false);
    try {
      const res = await request({ includeTotal: true });
      if (mine !== seq.current) return;
      if (res.status === 401) return latest.current.onUnauthorized();
      if (res.status === 403) { setForbidden(true); return; }
      const body = res.ok ? (await res.json().catch(() => null)) as { data?: T[]; total?: number } | null : null;
      if (mine !== seq.current) return;
      if (!body) throw new Error(latest.current.loadError);
      rowsRef.current = body.data ?? [];
      setRows(rowsRef.current);
      setTotal(body.total ?? null);
      topTotal.current = body.total ?? 0;
      setTailOpen(false);
      latest.current.onReplaced();
    } catch (err) {
      if (mine === seq.current) setError(err instanceof Error ? err.message : latest.current.loadError);
    } finally {
      if (mine === seq.current) setLoading(false);
    }
  }, [request]);

  useEffect(() => {
    void reload();
    // Retire the answer of a list that is gone.
    return () => { seq.current += 1; };
  }, [reload]);

  const loadMore = useCallback(async () => {
    const cursor = rowsRef.current.at(-1)?.id;
    if (!cursor) return;
    const mine = ++seq.current;
    setLoadingMore(true);
    setMoreError(false);
    try {
      const res = await request({ cursor, includeTotal: true });
      if (mine !== seq.current) return;
      if (res.status === 401) return latest.current.onUnauthorized();
      const body = res.ok ? (await res.json().catch(() => null)) as { data?: T[]; total?: number } | null : null;
      if (mine !== seq.current) return;
      if (!body?.data) { setMoreError(true); return; }
      const known = new Set(rowsRef.current.map((r) => r.id));
      const added = body.data.filter((r) => !known.has(r.id));
      // The end, although a shown row is gone by now.
      if (body.data.length === 0 && rowsRef.current.length >= (body.total ?? 0)) { setTailOpen(false); return; }
      // Records changed under the list (the last row was deleted, or a new one
      // landed above it). Nothing further can be reached from here: start over.
      if (added.length === 0) { void reload(); return; }
      rowsRef.current = [...rowsRef.current, ...added];
      setRows(rowsRef.current);
      setTotal(body.total === undefined ? null : Math.max(body.total, rowsRef.current.length));
      // Fewer records than at the start: some shown rows are gone, so as many rows as
      // there are records does not mean all were reached. A full page says: ask again.
      setTailOpen(body.data.length >= PAGE_SIZE && (body.total ?? 0) < topTotal.current);
    } catch {
      if (mine === seq.current) setMoreError(true);
    } finally {
      if (mine === seq.current) setLoadingMore(false);
    }
  }, [request, reload]);

  return {
    rows, total, loading, error, forbidden, loadingMore, moreError,
    hasMore: total !== null && (rows.length < total || tailOpen),
    reload, loadMore,
  };
}
