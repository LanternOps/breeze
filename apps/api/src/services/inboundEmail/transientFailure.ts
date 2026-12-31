import { isRetryableWhileDeferred } from '../../db/deferUntilWritable';
import { DbAccessContextPrologueTimeoutError, DbPoolAcquireTimeoutError } from '../../db/prologueDeadline';
import { isTransientLockError, pgErrorCode } from '../../utils/pgErrors';

/**
 * True for an error about the database and not about the message: a lost, refused or
 * read-only connection, a server that is stopping or out of resources, a lost lock
 * race, a lock or statement timeout, or no free connection in time (ticket creation
 * opens a second one). Trying again can succeed.
 */
export function isTransientInboundFailure(err: unknown): boolean {
  if (isRetryableWhileDeferred(err) || isTransientLockError(err)) return true;
  // Raised before a statement runs, so they carry no SQLSTATE.
  if (err instanceof DbPoolAcquireTimeoutError || err instanceof DbAccessContextPrologueTimeoutError) return true;
  const code = pgErrorCode(err);
  // 57014 statement timeout, 25P03 idle-in-transaction timeout, 53 resources, 58 I/O.
  return code !== undefined && (code === '57014' || code === '25P03' || /^(53|58)/.test(code));
}
