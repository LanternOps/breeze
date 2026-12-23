import { asList } from './asList';
import { fetchAllPages, LIST_MAX_PAGES } from './fetchAllPages';

export interface WholeListRead<T> {
  rows: T[];
  /** What the server counted; the number of rows when it did not say. */
  total: number;
  /**
   * `complete`: every row is in `rows`. `limit`: the walk stopped at `maxPages`.
   * `changed`: the list changed under both walks, so a row can be missing.
   */
  end: 'complete' | 'limit' | 'changed';
}

const totalOf = (body: unknown): number | undefined => {
  const total = (body as { pagination?: { total?: unknown } } | null)?.pagination?.total;
  return typeof total === 'number' ? total : undefined;
};

/**
 * `fetchAllPages` for a page that must know whether it has everything. Pages
 * are cut by position, so a row that moves, comes or goes between two of them
 * pushes another one past the reader. That shows as a changed total or as a row
 * that arrives twice; the walk then starts once more. When rows only changed
 * places, what one walk missed the other usually has; else the answer says so.
 *
 * Throws what `fetchPage` throws, and on an answer that is no list. Null when
 * `wanted` said no on the way.
 */
export async function readWholeList<T>(
  fetchPage: (page: number, limit: number) => Promise<unknown>,
  options: {
    id: (row: T) => string;
    maxPages?: number;
    aliasKeys?: string[];
    /** The rows so far, after each page of the first walk. */
    onPage?: (rows: T[], total: number | undefined) => void;
    /** False once nobody waits for the answer any more. */
    wanted?: () => boolean;
  },
): Promise<WholeListRead<T> | null> {
  const { id, maxPages = LIST_MAX_PAGES, aliasKeys = [], onPage, wanted = () => true } = options;
  let last: WholeListRead<T> | null = null;
  const seen = new Map<string, T>();
  const allTotals = new Set<number>();
  for (const again of [false, true]) {
    const rows = new Map<string, T>();
    const totals = new Set<number>();
    let cut = false;
    const walked = await fetchAllPages<T>(async (page, limit) => {
      const body = await fetchPage(page, limit);
      if (!wanted()) return null;
      const total = totalOf(body);
      if (total !== undefined) totals.add(total);
      for (const row of asList<T>(body, ...aliasKeys)) rows.set(id(row), row);
      // A second walk would show fewer rows than are on screen.
      if (!again) onPage?.([...rows.values()], total);
      return body;
    }, { maxPages, aliasKeys, strictShape: true, onTruncated: () => { cut = true; } });
    if (walked === null || !wanted()) return null;
    const total = [...totals].pop() ?? rows.size;
    last = { rows: [...rows.values()], total, end: cut ? 'limit' : 'changed' };
    // At the limit nothing is claimed about the rest, so nothing is read twice.
    if (cut) return last;
    if (totals.size <= 1 && rows.size === total) return { ...last, end: 'complete' };
    // The rows of this walk first, then those that only the walk before had.
    for (const [key, row] of seen) if (!rows.has(key)) rows.set(key, row);
    for (const [key, row] of rows) seen.set(key, row);
    for (const value of totals) allTotals.add(value);
    if (allTotals.size === 1 && rows.size === total) return { rows: [...rows.values()], total, end: 'complete' };
  }
  return last;
}
