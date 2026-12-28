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

/** Adds the records of a page that the list does not show yet, each where the server has it. */
function mergePage<T extends { id: string }>(rows: T[], page: T[], after: string | undefined): T[] {
  const out = [...rows];
  const known = new Set(rows.map((r) => r.id));
  // The server answers from the top when the cursor row is gone.
  const fromTop = after === undefined || page.some((r) => r.id === rows[0]?.id);
  let at = fromTop ? -1 : out.findIndex((r) => r.id === after);
  for (const r of page) {
    if (known.has(r.id)) at = Math.max(at, out.findIndex((o) => o.id === r.id));
    else out.splice(++at, 0, r);
  }
  return out;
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
  /** The cursor of the next page; undefined = the top of the list. */
  const nextRef = useRef<string | undefined>(undefined);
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
      nextRef.current = rowsRef.current.at(-1)?.id;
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
    if (rowsRef.current.length === 0) return;
    const mine = ++seq.current;
    setLoadingMore(true);
    setMoreError(false);
    try {
      // One page, as a rule. Records created or deleted since the list was read can
      // leave a gap above its end: then the pages are read again from the top until
      // one holds a record the list does not show. Shown rows are never taken away.
      for (let fromTop = nextRef.current === undefined, reads = 1; ; reads += 1) {
        const after = nextRef.current;
        const res = await request({ cursor: after, includeTotal: true });
        if (mine !== seq.current) return;
        if (res.status === 401) return latest.current.onUnauthorized();
        const body = res.ok ? (await res.json().catch(() => null)) as { data?: T[]; total?: number } | null : null;
        if (mine !== seq.current) return;
        if (!body?.data) { setMoreError(true); return; }
        const before = rowsRef.current.length;
        rowsRef.current = mergePage(rowsRef.current, body.data, after);
        const count = rowsRef.current.length;
        const atEnd = body.data.length < PAGE_SIZE;
        const recorded = body.total ?? 0;
        // From the end, a further read starts at the top.
        nextRef.current = atEnd ? undefined : body.data.at(-1)!.id;
        setRows(rowsRef.current);
        setTotal(body.total === undefined ? null : Math.max(recorded, count));
        // Fewer records than at the start: some shown rows are gone, so as many rows as
        // there are records does not mean all were reached. A full page says: ask again.
        const tail = !atEnd && recorded < topTotal.current;
        setTailOpen(tail);
        if (count > before || (count >= recorded && !tail)) return;
        // More reads than the rest of the list and one full pass take: stop, Load more stays.
        if (reads > 2 * (recorded / PAGE_SIZE + 1)) return;
        if (atEnd) {
          // Every page was read and holds only shown records: this is all there is.
          if (fromTop) { setTotal(count); return; }
          fromTop = true;
        }
      }
    } catch {
      if (mine === seq.current) setMoreError(true);
    } finally {
      if (mine === seq.current) setLoadingMore(false);
    }
  }, [request]);

  return {
    rows, total, loading, error, forbidden, loadingMore, moreError,
    hasMore: total !== null && (rows.length < total || tailOpen),
    reload, loadMore,
  };
}
