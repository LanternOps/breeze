import { sql } from 'drizzle-orm';
import { db, withSystemDbAccessContext } from './index';
import { lockTimeoutWasChanged, tightenLockTimeout } from './lockTimeout';
import { pgErrorCode } from '../utils/pgErrors';

/**
 * Run one boot seed in its own system transaction, one process at a time
 * (#13656 W4f).
 *
 * N API containers that start together each run the same one-off seeds. A seed
 * whose rows have a unique key uses ON CONFLICT. One that selects and then
 * inserts or updates runs here: the transaction takes a transaction-level
 * advisory lock before the seed's first statement.
 *
 *  - The lock is on the seed's own connection and ends with its commit,
 *    rollback or lost connection, so it can neither outlive the work nor end
 *    before it, also behind a transaction-mode pooler.
 *  - A waiter WAITS, and runs once the lock is granted. The seed's statements
 *    then see what the holder committed (READ COMMITTED takes a new snapshot
 *    per statement), so it adds only what is still missing.
 *  - Only another live transaction can hold the lock. One process alone never
 *    waits and never skips its seed.
 *  - If the holder is still seeding after the bound, this boot logs one line
 *    and goes on without the seed: another process is doing it.
 *
 * Errors from the seed itself propagate unchanged.
 *
 * Call it with no database context held. Inside one it would join that
 * transaction and hold the lock until it ends.
 */

/**
 * Longest a boot waits for a seed's lock at one time, and only while another
 * process holds it. The C2C backfill takes its lock once per batch.
 */
export const BOOT_SEED_LOCK_TIMEOUT_MS = 30_000;

export type BootSeedResult<T> = { ran: true; value: T } | { ran: false };

/** The text hashed to the 64-bit lock key, namespaced away from every other advisory lock. */
export function bootSeedLockKeyText(name: string): string {
  return `breeze:boot-seed:${name}`;
}

/** {@link takeXactLock} gave up: another live transaction still held the lock after `waitedMs`. */
export class LockWaitTimeoutError extends Error {
  constructor(readonly keyText: string, readonly waitedMs: number, options?: ErrorOptions) {
    super(`Advisory lock "${keyText}" was still held after ${waitedMs / 1000}s`, options);
    this.name = 'LockWaitTimeoutError';
  }
}

/**
 * Wait for the transaction-level advisory lock hashed from `keyText`, at most
 * `boundMs`, or a stricter `lock_timeout` the transaction already has. The bound
 * is for this lock only: later statements keep the row-lock waits they had.
 * Call it inside a transaction, which holds the lock until it ends.
 */
export async function takeXactLock(keyText: string, boundMs: number): Promise<void> {
  const priorMs = await tightenLockTimeout(db, boundMs);
  try {
    await db.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${keyText}, 0))`);
  } catch (err) {
    // 55P03 = lock_not_available, i.e. `lock_timeout` ended the wait.
    if (pgErrorCode(err) !== '55P03') throw err;
    const waitedMs = priorMs === null || lockTimeoutWasChanged(priorMs, boundMs) ? boundMs : priorMs;
    throw new LockWaitTimeoutError(keyText, waitedMs, { cause: err });
  }
  if (priorMs !== null) await db.execute(sql`SELECT set_config('lock_timeout', ${`${priorMs}ms`}, true)`);
}

export async function runBootSeed<T>(
  name: string,
  seed: () => Promise<T>,
  options: { lockTimeoutMs?: number; logger?: Pick<Console, 'warn'> } = {},
): Promise<BootSeedResult<T>> {
  const keyText = bootSeedLockKeyText(name);
  try {
    const value = await withSystemDbAccessContext(async () => {
      await takeXactLock(keyText, options.lockTimeoutMs ?? BOOT_SEED_LOCK_TIMEOUT_MS);
      return seed();
    });
    return { ran: true, value };
  } catch (err) {
    if (!(err instanceof LockWaitTimeoutError) || err.keyText !== keyText) throw err;
    (options.logger ?? console).warn(
      `[startup] Boot seed "${name}" is still running on another process after ${err.waitedMs / 1000}s; continuing without it`,
    );
    return { ran: false };
  }
}
