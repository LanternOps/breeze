/**
 * A list that is read page by page and grows with "Load more": rows are kept
 * once each (they can shift between pages while paging), and `total` is the
 * server's own count, null when it sent none.
 */
export interface PagedRows<T> {
  rows: T[];
  total: number | null;
}

export const NO_ROWS: PagedRows<never> = { rows: [], total: null };

export function mergePage<T extends { id: string }>(before: readonly T[], body: unknown): PagedRows<T> {
  const page = (body ?? {}) as { data?: T[]; pagination?: { total?: unknown } };
  const byId = new Map(before.map((row) => [row.id, row]));
  for (const row of page.data ?? []) byId.set(row.id, row);
  const total = page.pagination?.total;
  return { rows: [...byId.values()], total: typeof total === 'number' ? total : null };
}

/** Whether the server has rows the list does not show. */
export const isCut = (list: PagedRows<unknown>): boolean => list.total !== null && list.rows.length < list.total;
