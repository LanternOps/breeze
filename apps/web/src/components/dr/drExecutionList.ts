type Row = { id: string; createdAt: string };

/** Executions read so far, newest first, and where the older ones go on. */
export type ExecutionList<T extends Row> = {
  rows: T[];
  hasMore: boolean;
  nextCursor: string | null;
};

export const EXECUTION_PAGE_SIZE = 100;
/** The most rows the list answers at once. */
const EXECUTION_MAX_LIMIT = 500;

/** A refresh covers the rows on screen, as far as the server answers at once. */
export const refreshLimit = (loaded: number): number =>
  Math.min(EXECUTION_MAX_LIMIT, Math.max(EXECUTION_PAGE_SIZE, loaded));

/**
 * Puts a fresh read of the newest executions in front of the older ones that
 * were loaded before. Where a full page does not meet them, the fresh read
 * stands alone: a list with a hole in it would look complete. Where they do
 * meet, a list that was read to its end stays so, unless the fresh read ends
 * where the list does and knows of more: a row that came in behind it.
 * An `automatic` refresh that only stopped searching there does not know that,
 * and leaves the end as it is.
 *
 * A page shorter than its `limit` with more to come ended at the bound of the
 * server's search, not at a row. It says nothing about the rows behind its
 * last one, so those stay, and so does the place the list had reached.
 */
export function mergeRefreshed<T extends Row>(
  held: ExecutionList<T> | null,
  fresh: ExecutionList<T>,
  limit: number,
  automatic = false,
): ExecutionList<T> {
  if (!held || !fresh.hasMore) return fresh;
  const last = fresh.rows.at(-1);
  let older: T[];
  if (fresh.rows.length < limit) {
    const known = new Set(fresh.rows.map((row) => row.id));
    older = held.rows.filter((row) => !known.has(row.id) && (!last || Date.parse(row.createdAt) <= Date.parse(last.createdAt)));
  } else {
    const meetsAt = held.rows.findIndex((row) => row.id === last?.id);
    if (meetsAt === -1) return fresh;
    // Also where they end at the same row: the server words one place differently
    // each time, and a page under way was asked for with the held words.
    older = held.rows.slice(meetsAt + 1);
  }
  if (older.length === 0 && !held.nextCursor && !(automatic && fresh.rows.length < limit)) return fresh;
  return { rows: [...fresh.rows, ...older], hasMore: held.hasMore, nextCursor: held.nextCursor };
}

/**
 * Takes over rows that were read one by one because a refresh did not return
 * them: as they are now, or taken out (null). With a row taken out the older
 * part is known to have moved, so the list goes on from `freshCursor`, where the
 * refresh ended, and not from behind that part.
 */
export function settleRows<T extends Row>(
  held: ExecutionList<T>,
  read: ReadonlyMap<string, T | null>,
  freshCursor: string | null,
): ExecutionList<T> {
  const rows = held.rows.flatMap((row) => {
    const now = read.get(row.id);
    return now === null ? [] : [now ?? row];
  });
  if (rows.length === held.rows.length) return { ...held, rows };
  return { rows, hasMore: freshCursor !== null, nextCursor: freshCursor };
}

/**
 * Adds the page read at `cursor`, unless the list has moved on since it was
 * asked for. The page may reach back over rows held already: those are taken
 * over as they are now, and all stay in the order of their time.
 */
export function appendExecutions<T extends Row>(
  held: ExecutionList<T>,
  cursor: string,
  older: ExecutionList<T>,
): ExecutionList<T> {
  if (held.nextCursor !== cursor) return held;
  const read = new Map(older.rows.map((row) => [row.id, row]));
  const known = new Set(held.rows.map((row) => row.id));
  const rows = [
    ...held.rows.map((row) => read.get(row.id) ?? row),
    ...older.rows.filter((row) => !known.has(row.id)),
  ].sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
  return { ...older, rows };
}
