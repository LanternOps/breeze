/**
 * How far the clock of the server is ahead of the one of this computer, in
 * milliseconds, by the `Date` of an answer. Null where the page may not read that
 * header. Asked as soon as the headers are there: the time of the body is no part of it.
 */
export const serverAhead = (response: Response): number | null => {
  const server = Date.parse(response.headers?.get('date') ?? '');
  return Number.isNaN(server) ? null : server - Date.now();
};

/** A measurement that is smaller by less than this says nothing new: whole seconds, and the way here. */
const WAY_MS = 5_000;
/** An answer that came within this time cannot be that old by its way. */
const FAST_MS = 2_000;
/** Two measurements that differ by no more than this agree: `Date` has whole seconds. */
const AGREE_MS = 1_000;

/** What is known of the difference. `doubted`: a much smaller one from a slow answer, until a second agrees. */
export interface ServerAhead { ahead: number | null; doubted: number | null }

/**
 * `Date` is old by the way here, so a measurement is never too large, only too
 * small: the larger one counts. A much smaller one means a slow answer, or that
 * the clock here was set anew. A fast answer tells the two apart, and so do two
 * slow ones in a row that say the same. `tookMs`: from the request to its headers.
 */
export const betterAhead = (known: ServerAhead, measured: number | null, tookMs: number): ServerAhead => {
  if (measured === null) return known;
  if (known.ahead === null || measured > known.ahead) return { ahead: measured, doubted: null };
  if (measured > known.ahead - WAY_MS) return { ahead: known.ahead, doubted: null };
  const agrees = known.doubted !== null && Math.abs(measured - known.doubted) <= AGREE_MS;
  return tookMs < FAST_MS || agrees ? { ahead: measured, doubted: null } : { ahead: known.ahead, doubted: measured };
};
