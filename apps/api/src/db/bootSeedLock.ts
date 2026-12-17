import { sql } from 'drizzle-orm';
import { db, withSystemDbAccessContext } from './index';
import { tightenLockTimeout } from './lockTimeout';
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

/** Longest one seed may add to a boot, and only while another process holds its lock. */
export const BOOT_SEED_LOCK_TIMEOUT_MS = 30_000;

export type BootSeedResult<T> = { ran: true; value: T } | { ran: false };

/** The text hashed to the 64-bit lock key, namespaced away from every other advisory lock. */
export function bootSeedLockKeyText(name: string): string {
  return `breeze:boot-seed:${name}`;
}

export async function runBootSeed<T>(
  name: string,
  seed: () => Promise<T>,
  options: { lockTimeoutMs?: number; logger?: Pick<Console, 'warn'> } = {},
): Promise<BootSeedResult<T>> {
  const boundMs = options.lockTimeoutMs ?? BOOT_SEED_LOCK_TIMEOUT_MS;
  let waiting = false;
  try {
    const value = await withSystemDbAccessContext(async () => {
      const priorMs = await tightenLockTimeout(db, boundMs);
      waiting = true;
      await db.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${bootSeedLockKeyText(name)}, 0))`);
      waiting = false;
      // The bound is for this lock only: the seed keeps the row-lock waits it always had.
      if (priorMs !== null) await db.execute(sql`SELECT set_config('lock_timeout', ${`${priorMs}ms`}, true)`);
      return seed();
    });
    return { ran: true, value };
  } catch (err) {
    // 55P03 = lock_not_available, i.e. `lock_timeout` ended the wait above.
    if (!waiting || pgErrorCode(err) !== '55P03') throw err;
    (options.logger ?? console).warn(
      `[startup] Boot seed "${name}" is still running on another process after ${boundMs / 1000}s; continuing without it`,
    );
    return { ran: false };
  }
}
