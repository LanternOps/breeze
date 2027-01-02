/** Room for the whole seconds of the `Date` header, and for a database whose clock differs a little. */
const SLACK_MS = 30_000;

/**
 * How far the clock of the server is ahead of the one of this computer, by the
 * `Date` of an answer: the computer of the person can be wrong by hours.
 */
export const serverAhead = (response: Response): number => {
  const server = Date.parse(response.headers?.get('date') ?? '');
  return Number.isNaN(server) ? 0 : server - Date.now();
};

/** `moment`, written by the server, is not before `pressedAt` (`Date.now()` at the press). */
export const notBefore = (moment: string | null | undefined, pressedAt: number, response: Response): boolean =>
  Date.parse(moment ?? '') >= pressedAt + serverAhead(response) - SLACK_MS;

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
 * For `useLostAnswer`: the row of a list that a request without an answer made,
 * or null. Names are not unique, so a row counts only when it was made since the
 * press. Throws when the list cannot be read.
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
    const body = (await response.json().catch(() => null)) as { data?: unknown; pagination?: { total?: unknown } } | null;
    if (!response.ok || !Array.isArray(body?.data)) throw new Error(`the list answered ${response.status}`);
    const rows = body.data as T[];
    const made = rows.find((row) => fits(row) && notBefore(row.createdAt, pressedAt, response));
    if (made) return made;
    const total = Number(body.pagination?.total);
    if (rows.length === 0 || !(page * LIMIT < total)) return null;
  }
  return null;
}
