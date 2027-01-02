import { assertRead, notBefore } from './outcomeCheck';

/**
 * The row was made by the person who is signed in: a colleague can make one of
 * the same name at the same moment. A row without `createdBy` says nothing.
 */
export const madeBy = (row: { createdBy?: string | null }, userId: string | undefined): boolean =>
  row.createdBy === undefined || userId === undefined || row.createdBy === userId;

const LIMIT = 100;
/** As in `fetchAllPages`: a wrong total never spins. */
const MAX_PAGES = 100;

/**
 * For a lost answer: the row of a list that a request without an answer made,
 * or null. Names are not unique, so a row counts only when it was made since the
 * press. Throws when the list cannot be read
 * (`assertRead`).
 */
export async function findMade<T extends { createdAt?: string | null }>({ pressedAt, read, fits, newestFirst = false }: {
  pressedAt: number;
  read: (page: number, limit: number) => Promise<Response>;
  fits: (row: T) => boolean;
  /** The list starts with the newest row: its first page is enough. */
  newestFirst?: boolean;
}): Promise<T | null> {
  for (let page = 1; page <= (newestFirst ? 1 : MAX_PAGES); page += 1) {
    const response = await read(page, LIMIT);
    assertRead(response);
    const body = (await response.json().catch(() => null)) as { data?: unknown; pagination?: { total?: unknown } } | null;
    if (!Array.isArray(body?.data)) throw new Error('the list answered without rows');
    const rows = body.data as T[];
    const made = rows.find((row) => fits(row) && notBefore(row.createdAt, pressedAt, response));
    if (made) return made;
    const total = Number(body.pagination?.total);
    if (rows.length === 0 || !(page * LIMIT < total)) return null;
  }
  return null;
}
