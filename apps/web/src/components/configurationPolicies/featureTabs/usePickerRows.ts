import { useCallback, useEffect, useRef, useState } from "react";
import { useReadEntity } from "./entityReads";

/** The most rows a picker reads of one list. A list that is cut here says so. */
export const PICKER_ROW_LIMIT = 2000;
/** What every list route gives in one answer. */
const PAGE_SIZE = 100;

export type PickerReadError = { status?: number };

type Rows = {
  url: string | null;
  /** As the server sent them, without the ones a shifted page repeats. */
  rows: any[];
  /** How many rows the server sent, repeats included: where the next page starts. */
  received: number;
  /** How many the server has; null when it did not say. */
  total: number | null;
  pages: number;
  /** An answer without rows: there is nothing after it, whatever the total says. */
  ended: boolean;
  reading: boolean;
  error: PickerReadError | null;
};

const unread = (url: string | null): Rows => ({
  url, rows: [], received: 0, total: null, pages: 0, ended: false, reading: url !== null, error: null,
});

export function withParams(url: string, params: Record<string, string>): string {
  const [path, query] = url.split("?");
  const all = new URLSearchParams(query);
  for (const [key, value] of Object.entries(params)) all.set(key, value);
  return `${path}?${all}`;
}

const hasMore = (list: Rows) =>
  list.pages > 0 && !list.ended && list.total !== null && list.received < list.total;

/**
 * The rows of one list route, page after page. The first request is `url` as
 * given; the next pages are read by `readMore`, or all of them, up to
 * `PICKER_ROW_LIMIT`, while `all` is set. A null url reads nothing. An answer
 * for an earlier url is dropped, and a page that fails keeps the rows before it.
 */
export function usePickerRows(url: string | null, { all, pageBy }: { all: boolean; pageBy: "page" | "offset" }) {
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
        const res = await readEntity(next);
        status = res.status;
        if (!res.ok) throw new Error(`HTTP ${status}`);
        const sent = Array.isArray(res.body?.data) ? res.body.data : res.body;
        if (!Array.isArray(sent)) throw new Error(`${next} did not answer with a list`);
        const known = new Set(from.rows.map((row) => row.id));
        const total = res.body?.pagination?.total;
        answer = {
          ...from,
          rows: [...from.rows, ...sent.filter((row: any) => !known.has(row.id))],
          received: from.received + sent.length,
          total: typeof total === "number" ? total : null,
          pages: from.pages + 1,
          ended: sent.length === 0,
          reading: false,
          error: null,
        };
      } catch (err) {
        console.error("[usePickerRows] a list could not be read:", next, err);
        answer = { ...from, reading: false, error: status !== undefined && status >= 400 ? { status } : {} };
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
  const readsOn = all && more && !list.error && list.received < PICKER_ROW_LIMIT;

  useEffect(() => {
    if (readsOn && !list.reading) void read(list);
  }, [readsOn, list, read]);

  return {
    rows: list.rows,
    total: list.total,
    error: list.error,
    /** Nothing is known yet: the first answer is still to come. */
    loading: list.pages === 0 && list.reading,
    /** A request is open, or the next one is about to start. */
    reading: list.reading || readsOn,
    /** Another page can be read. */
    more,
    /**
     * Rows of the server are missing here. Also true at the end of the list when
     * it moved between two pages, so that one row came twice and another not at all.
     */
    partial: list.pages > 0 && list.total !== null && list.rows.length < list.total,
    /** Reads the next page, or the one that failed. */
    readMore: () => {
      if (!list.reading) void read(list);
    },
  };
}
