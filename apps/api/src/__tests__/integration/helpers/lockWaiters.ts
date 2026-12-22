import { sql } from 'drizzle-orm';
import { getTestDb } from '../setup';

/**
 * Resolves once some backend is waiting on a lock: an ungranted advisory lock
 * or, for a row lock, an ungranted transactionid/tuple lock. Lets a lock-order
 * test interleave two transactions without sleeping for a guessed time.
 */
export async function waitForLockWaiter(what: string): Promise<void> {
  for (let attempt = 0; attempt < 1600; attempt += 1) {
    const rows = await getTestDb().execute(sql`
      SELECT 1 FROM pg_catalog.pg_locks
      WHERE NOT granted AND locktype IN ('advisory', 'transactionid', 'tuple')
      LIMIT 1
    `);
    if (rows.length > 0) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`${what} never waited on a lock`);
}
