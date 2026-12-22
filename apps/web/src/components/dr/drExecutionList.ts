/** Executions read so far, newest first, and where the older ones go on. */
export type ExecutionList<T extends { id: string }> = {
  rows: T[];
  hasMore: boolean;
  nextCursor: string | null;
};

export const EXECUTION_PAGE_SIZE = 100;
/** The most rows the list answers at once. */
const EXECUTION_MAX_LIMIT = 500;

/** A refresh covers every row on screen, so that none of them goes stale. */
export const refreshLimit = (loaded: number): number =>
  Math.min(EXECUTION_MAX_LIMIT, Math.max(EXECUTION_PAGE_SIZE, loaded));

/**
 * Puts a fresh read of the newest executions in front of the older ones that
 * were loaded before. Where the two do not meet, the fresh read stands alone:
 * a list with a hole in it would look complete.
 */
export function mergeRefreshed<T extends { id: string }>(held: ExecutionList<T> | null, fresh: ExecutionList<T>): ExecutionList<T> {
  const last = fresh.rows.at(-1);
  if (!held || !last || !fresh.hasMore) return fresh;
  const meetsAt = held.rows.findIndex((row) => row.id === last.id);
  const older = meetsAt === -1 ? [] : held.rows.slice(meetsAt + 1);
  if (older.length === 0) return fresh;
  return { rows: [...fresh.rows, ...older], hasMore: held.hasMore, nextCursor: held.nextCursor };
}

/** Adds the page read at `cursor`, unless the list has moved on since it was asked for. */
export function appendExecutions<T extends { id: string }>(
  held: ExecutionList<T>,
  cursor: string,
  older: ExecutionList<T>,
): ExecutionList<T> {
  if (held.nextCursor !== cursor) return held;
  return { ...older, rows: [...held.rows, ...older.rows] };
}
