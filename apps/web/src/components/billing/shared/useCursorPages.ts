import { useCallback, useMemo, useRef } from 'react';
import { readBody } from '../../shared/states';
import type { Page } from '../../shared/list';

/** The most rows the billing endpoints give in one answer. */
const MAX_LIMIT = 100;

/** What a list asks for: its filter, search and order, and one page of that. */
export interface PagedQuery<P> {
  params: P;
  page: number;
  pageSize: number;
}

/** One request to a billing endpoint. */
export type CursorRequest<P> = P & { limit: number; cursor?: string; includeTotal: true };

/** What was read of one list so far. */
interface Trail {
  key: string;
  total: number | null;
  /** Number of rows before a place, to the id of the last of them: the cursor to read on from there. */
  marks: Map<number, string>;
  places: Map<string, number>;
}

const abortIf = (signal: AbortSignal) => {
  if (signal.aborted) throw new DOMException('The page is no longer wanted', 'AbortError');
};

/**
 * Numbered pages over GET /invoices, /quotes and /contracts, which only read
 * on from a row (`cursor`). The places already read are remembered, so the next
 * page is one request; a jump reads forward to the page, 100 rows at a time.
 * Pages are those of the list as it is now: when the count changed, or rows come
 * again that were further up (the server starts over when the cursor row is
 * gone), or the list ends before its count (the cursor row went down the
 * order), the places are forgotten and the page is read from the top.
 *
 * `scope` names whose rows these are; a change forgets everything.
 */
export function useCursorPages<Row extends { id: string }, P extends object>(
  read: (request: CursorRequest<P>, signal: AbortSignal) => Promise<Response>,
  scope: string,
) {
  const readRef = useRef(read);
  readRef.current = read;
  const trailRef = useRef<Trail | null>(null);
  const changes = useRef(0);
  const known = useRef({ scope, rows: new Map<string, Row>() });
  if (known.current.scope !== scope) known.current = { scope, rows: new Map() };

  const load = useCallback(async ({ params, page, pageSize }: PagedQuery<P>, signal: AbortSignal): Promise<Page<Row>> => {
    const key = JSON.stringify([scope, params]);
    const startOver = (): Trail => (trailRef.current = { key, total: null, marks: new Map(), places: new Map() });
    if (trailRef.current?.key !== key) startOver();

    const readFrom = async (start: number, trusting: boolean): Promise<Page<Row> | 'moved'> => {
      const trail = trailRef.current?.key === key ? trailRef.current : startOver();
      const rows: Row[] = [];
      let at = Math.max(0, ...[...trail.marks.keys()].filter((mark) => mark <= start));
      const resumed = at > 0;
      for (;;) {
        const limit = Math.min(MAX_LIMIT, (at < start ? start : start + pageSize) - at);
        const cursor = trail.marks.get(at);
        const res = await readRef.current({ ...params, limit, ...(cursor ? { cursor } : {}), includeTotal: true }, signal);
        abortIf(signal);
        const body = await readBody<{ data?: Row[]; total?: number } | null>(res);
        abortIf(signal);
        if (!Array.isArray(body?.data)) throw new Error('billing list: the answer has no list');
        const total = body.total ?? null;
        if (at > 0 && !trusting && (total !== trail.total || body.data.some((row) => (trail.places.get(row.id) ?? at) < at))) return 'moved';
        if (at === 0 && total !== trail.total) {
          trail.marks.clear();
          trail.places.clear();
        }
        trail.total = total;
        body.data.forEach((row, i) => {
          trail.places.set(row.id, at + i);
          if (known.current.scope === scope) known.current.rows.set(row.id, row);
        });
        if (at >= start) rows.push(...body.data);
        at += body.data.length;
        const last = body.data.at(-1)?.id;
        if (last !== undefined && trail.marks.get(at) !== last) {
          // What lay further down was read on from another row.
          for (const mark of trail.marks.keys()) if (mark > at) trail.marks.delete(mark);
          trail.marks.set(at, last);
        }
        const ended = body.data.length < limit;
        if (ended && resumed && !trusting && total !== null && at < total) return 'moved';
        // Every row was read: their number is the count, and the last page is where a page past it goes.
        if (ended && rows.length === 0 && at > 0) return readFrom(Math.floor((at - 1) / pageSize) * pageSize, trusting);
        if (ended) return { rows, total: at };
        if (rows.length >= pageSize) return { rows, total: total === null ? null : Math.max(total, at) };
      }
    };

    const start = (page - 1) * pageSize;
    for (let attempt = 1; ; attempt += 1) {
      const before = changes.current;
      // A list that changes all the time is shown as it came the third time.
      const answer = await readFrom(start, attempt > 2);
      // A change made here meanwhile: what was read may be from before it.
      if (answer !== 'moved' && (before === changes.current || attempt > 2)) return answer;
      startOver();
    }
  }, [scope]);

  /** After a change made here: the rows may be in another order. */
  const forget = useCallback(() => {
    trailRef.current = null;
    changes.current += 1;
  }, []);
  /** The rows among `ids` that were read, on whatever page, as last seen. */
  const rowsOf = useCallback((ids: readonly string[]): Row[] => ids.flatMap((id) => known.current.rows.get(id) ?? []), []);

  return useMemo(() => ({ load, forget, rowsOf }), [load, forget, rowsOf]);
}
