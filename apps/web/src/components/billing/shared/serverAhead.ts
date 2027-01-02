/**
 * How far the clock of the server is ahead of the one of this computer, in
 * milliseconds, by the `Date` of an answer. Null where the page may not read that header.
 */
export const serverAhead = (response: Response): number | null => {
  const server = Date.parse(response.headers?.get('date') ?? '');
  return Number.isNaN(server) ? null : server - Date.now();
};

/** An answer that took longer than this on its way says less than the one before it. */
const WAY_MS = 5_000;

/**
 * The better of two measurements of the same difference. `Date` has whole seconds
 * and is old by the way here, so a measurement is never too large, only too
 * small: the larger one counts, unless the clock here was set anew.
 */
export const betterAhead = (known: number | null, measured: number | null): number | null =>
  measured === null || (known !== null && measured <= known && measured > known - WAY_MS) ? known : measured;
