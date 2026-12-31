import { getCurrentDbAccessContext, runOutsideDbContext, withDbTransactionIfHeld, withSystemDbAccessContext } from '../db';

/**
 * Reads under system scope, and takes a second pooled connection only when it
 * has to (#15416).
 *
 * In a held SYSTEM context `fn` runs on that transaction, in a savepoint, so a
 * caught failure leaves the caller's transaction usable. Any other held context
 * is left first, because its scope can hide the rows. A caller that holds such
 * a context together with locks must do this read before it opens it: a lock
 * wait on the second connection has no time limit, and Postgres cannot see
 * that the first one waits for it.
 */
export function readInSystemContext<T>(fn: () => Promise<T>): Promise<T> {
  if (getCurrentDbAccessContext()?.scope === 'system') return withDbTransactionIfHeld(fn);
  return runOutsideDbContext(() => withSystemDbAccessContext(fn));
}
