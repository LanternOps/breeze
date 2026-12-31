import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useReadEntity } from "./entityReads";

/** The most rows a picker reads of one list. A list that is cut here says so. */
export const PICKER_ROW_LIMIT = 2000;
/** What every list route gives in one answer. */
const PAGE_SIZE = 100;

export type PickerReadError = { status?: number };

type Rows = {
  url: string | null;
  /** In the order they were first seen: a row that is shown never moves. */
  rows: any[];
  /** The ids that this round has read. */
  seen: Set<string>;
  /** 2: the list moved while it was read, and is read once more from the start. */
  round: 1 | 2;
  /** How many pages round 2 reads by itself: as many as were read before it. */
  pagesAgain: number;
  /** The list moved in round 2 as well. */
  moved: boolean;
  /** How many rows the server sent in this round, repeats included: where the next page starts. */
  received: number;
  /** How many the server has; null when it did not say. */
  total: number | null;
  pages: number;
  /** An answer without rows: there is nothing after it, whatever the total says. */
  ended: boolean;
  reading: boolean;
  error: PickerReadError | null;
  /** Counts the answers, failures included. */
  answers: number;
};

const unread = (url: string | null): Rows => ({
  url, rows: [], seen: new Set(), round: 1, pagesAgain: 0, moved: false, received: 0, total: null, pages: 0,
  ended: false, reading: url !== null, error: null, answers: 0,
});

export function withParams(url: string, params: Record<string, string>): string {
  const [path, query] = url.split("?");
  const all = new URLSearchParams(query);
  for (const [key, value] of Object.entries(params)) all.set(key, value);
  return `${path}?${all}`;
}

const hasMore = (list: Rows) =>
  list.pages > 0 && !list.ended && list.total !== null && list.received < list.total;

/** Adds one page. A row that is there already keeps its place and takes the newer values. */
function mergeRows(rows: any[], page: any[]): any[] {
  const sent = new Map(page.map((row) => [row.id, row]));
  const known = new Set(rows.map((row) => row.id));
  return [...rows.map((row) => sent.get(row.id) ?? row), ...[...sent.values()].filter((row) => !known.has(row.id))];
}

function withPage(from: Rows, sent: any[], total: number | null): Rows {
  // Another total, or a row that comes twice: rows were added, deleted or
  // changed between two pages, so one of them may have slipped past unread.
  const moved = from.pages > 0 && (total !== from.total || sent.some((row) => from.seen.has(row.id)));
  const answer: Rows = {
    ...from,
    rows: mergeRows(from.rows, sent),
    seen: new Set([...from.seen, ...sent.map((row) => row.id)]),
    moved: from.moved || (moved && from.round === 2),
    received: from.received + sent.length,
    total,
    pages: from.pages + 1,
    ended: sent.length === 0,
    reading: false,
    error: null,
    answers: from.answers + 1,
  };
  if (!moved || from.round === 2) return answer;
  return { ...answer, round: 2, pagesAgain: answer.pages, seen: new Set(), received: 0, pages: 0, ended: false };
}

/**
 * The rows of one list route, page after page. The first request is `url` as
 * given; the next pages are read by `readMore`, or all of them, up to
 * `PICKER_ROW_LIMIT`, while `all` is set. A null url reads nothing. While
 * `paused`, no further page is read by itself. An answer for an earlier url is
 * dropped, and a page that fails keeps the rows before it.
 */
export function usePickerRows(
  url: string | null,
  { all, paused = false, pageBy }: { all: boolean; paused?: boolean; pageBy: "page" | "offset" },
) {
  const readEntity = useReadEntity();
  const [state, setState] = useState<Rows>(() => unread(url));
  // Raised at every read and every change of the url: only the last read may answer.
  const run = useRef(0);

  const read = useCallback(
    async (from: Rows) => {
      if (from.url === null) return;
      const mine = ++run.current;
      setState({ ...from, reading: true, error: null });
      const next =
        from.pages === 0
          ? from.url
          : withParams(
              from.url,
              pageBy === "page"
                ? { page: String(from.pages + 1) }
                : { limit: String(Math.min(PAGE_SIZE, PICKER_ROW_LIMIT - from.received)), offset: String(from.received) },
            );
      let answer: Rows;
      let status: number | undefined;
      try {
        // The answers that were kept are of the list before it moved.
        const res = await readEntity(next, { again: from.round === 2 });
        status = res.status;
        if (!res.ok) throw new Error(`HTTP ${status}`);
        const sent = Array.isArray(res.body?.data) ? res.body.data : res.body;
        if (!Array.isArray(sent)) throw new Error(`${next} did not answer with a list`);
        const total = res.body?.pagination?.total;
        answer = withPage(from, sent, typeof total === "number" ? total : null);
      } catch (err) {
        console.error("[usePickerRows] a list could not be read:", next, err);
        answer = {
          ...from,
          reading: false,
          error: status !== undefined && status >= 400 ? { status } : {},
          answers: from.answers + 1,
        };
      }
      if (mine === run.current) setState(answer);
    },
    [readEntity, pageBy],
  );

  useEffect(() => {
    if (url === null) setState(unread(null));
    else void read(unread(url));
    return () => {
      run.current += 1;
    };
  }, [url, read]);

  // Until the effect has run, the rows are still those of the earlier url.
  const list = state.url === url ? state : unread(url);
  const more = hasMore(list);
  const restarted = list.round === 2 && list.pages === 0;
  const wanted = all || (list.round === 2 && list.pages < list.pagesAgain);
  const readsOn = !paused && !list.error && (restarted || (more && wanted && list.received < PICKER_ROW_LIMIT));

  useEffect(() => {
    if (readsOn && !list.reading) void read(list);
  }, [readsOn, list, read]);

  // Rows of round 1 that round 2 did not find, once it has read everything.
  const { round, pages, moved, rows, seen } = list;
  const gone = useMemo(
    () => new Set<string>(round === 2 && pages > 0 && !more && !moved ? rows.filter((row) => !seen.has(row.id)).map((row) => row.id) : []),
    [round, pages, more, moved, rows, seen],
  );
  // Round 2 can stop before the end: a row that it has not met yet may be deleted, and is not counted.
  const held = round === 2 && pages > 0 ? seen.size : rows.length;

  return {
    rows,
    /** Rows that were deleted while the list was read. They keep their place, but cannot be chosen. */
    gone,
    /** How many of the rows the server still has, as far as it was read. */
    held,
    /** How many rows the server sent in answer to this url. */
    received: list.received,
    total: list.total,
    error: list.error,
    /** Nothing is known yet: the first answer is still to come. */
    loading: rows.length === 0 && pages === 0 && list.reading,
    /** A request is open, or the next one is about to start. */
    reading: list.reading || readsOn,
    /** Pages are being read without anybody asking for each. */
    readsOn,
    /** Another page can be read. */
    more,
    /** The list moved in both rounds: nobody can say that it is complete. */
    moved,
    /** Rows of the server are missing here, or may be. */
    partial: moved || more || (list.total !== null && held < list.total),
    /** Counts the answers, failures included. */
    answers: list.answers,
    /** Reads the next page, or the one that failed. */
    readMore: () => {
      if (!list.reading) void read(list);
    },
  };
}
