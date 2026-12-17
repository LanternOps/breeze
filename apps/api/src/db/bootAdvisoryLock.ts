import postgres from 'postgres';
import { resolveRequestDatabaseConfig } from './requestDatabaseConfig';

/**
 * Run one boot seed on at most one API process at a time (#13656 W4f).
 *
 * N API containers that start together each run the same one-off seeds. A seed
 * with a unique key uses ON CONFLICT; a seed without one (a select-then-insert)
 * runs under this lock instead. A process that does not get the lock skips that
 * seed and logs once. The process that holds it does the work, and the next
 * boot repairs anything it did not finish, exactly as a crashed single boot is
 * repaired today.
 *
 * The lock is a SESSION advisory lock (`pg_try_advisory_lock`) on its own
 * connection, opened for this call only: lock, run, unlock, close.
 *  - It never uses the request pool, so a held lock cannot starve requests and
 *    a saturated pool cannot starve the lock.
 *  - It is never taken inside a pooled transaction, so the request pool's
 *    transaction context cannot release it early.
 *  - A crash, a kill or a dropped connection releases it with the connection,
 *    so a dead holder never wedges later boots.
 *  - It is non-blocking. A process that does not get it moves on at once; there
 *    is no wait to bound.
 *
 * It connects with `DATABASE_URL`, the direct (administrative) URL the
 * migration runner also uses, and falls back to the request URL only when that
 * is unset. A session lock needs a direct connection: behind a transaction-mode
 * pooler two processes could both "get" the lock on one server connection, and
 * the lock could outlive the client. The pid the lock was taken on is compared
 * with the pid at release, and a mismatch is logged.
 *
 * When the lock cannot be asked for (the side connection fails twice), the
 * seed is SKIPPED with an error-level line, never run unlocked: the failure is
 * most likely N processes opening connections at once, and an unlocked run
 * would then insert duplicates that the next boot does not repair, whereas a
 * skipped seed is repaired by the next boot.
 *
 * Call it outside any database context: the lock is released when `work`
 * returns, which is before an enclosing transaction would commit.
 */

export type BootLockResult<T> =
  | { ran: true; value: T; locked: true }
  | { ran: false; reason: 'held' | 'unavailable' };

export interface BootLockOptions {
  logger?: Pick<Console, 'log' | 'warn' | 'error'>;
  /** Seconds to wait for the side connection. Default 10. */
  connectTimeoutSeconds?: number;
  /** Test seam: open the side connection. Production uses the request URL. */
  openClient?: () => postgres.Sql;
}

/** Namespaced so a seed name cannot collide with another advisory-lock user. */
const KEY_NAMESPACE = 'breeze:boot-seed:';

/** The text hashed to the 64-bit lock key. Exported for the test. */
export function bootLockKeyText(name: string): string {
  return `${KEY_NAMESPACE}${name}`;
}

/** Application name of the side connection, visible in pg_stat_activity. */
export const BOOT_LOCK_APPLICATION_NAME = 'breeze-boot-lock';

function defaultOpenClient(connectTimeoutSeconds: number, onclose: () => void): postgres.Sql {
  const url = process.env.DATABASE_URL?.trim() || resolveRequestDatabaseConfig().url;
  return postgres(url, {
    onclose,
    max: 1,
    connect_timeout: connectTimeoutSeconds,
    // The session lock lives and dies with this connection: never recycle it
    // or let it idle out while the seed runs.
    idle_timeout: 0,
    max_lifetime: 0,
    connection: { application_name: BOOT_LOCK_APPLICATION_NAME },
    onnotice: () => {},
  });
}

export async function withBootAdvisoryLock<T>(
  name: string,
  work: () => Promise<T>,
  options: BootLockOptions = {},
): Promise<BootLockResult<T>> {
  const logger = options.logger ?? console;
  const keyText = bootLockKeyText(name);

  // Two tries: the side connection is the one thing N booting processes all
  // open at the same moment.
  let side: postgres.Sql | undefined;
  let lockPid: number | null = null;
  let acquired = false;
  let working = false;
  let lastError: unknown;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      side = options.openClient
        ? options.openClient()
        : defaultOpenClient(options.connectTimeoutSeconds ?? 10, () => {
          if (working) logger.warn(`[startup] Boot lock "${name}" connection closed while its work was running; the lock is lost`);
        });
      const rows = await side`select pg_try_advisory_lock(hashtextextended(${keyText}, 0)) as locked, pg_backend_pid() as pid`;
      acquired = rows[0]?.locked === true;
      lockPid = Number(rows[0]?.pid ?? NaN);
      lastError = undefined;
      break;
    } catch (err) {
      lastError = err;
      await closeQuietly(side);
      side = undefined;
    }
  }

  if (lastError !== undefined) {
    logger.error(
      `[startup] Boot lock "${name}" could not be asked for (${lastError instanceof Error ? lastError.message : String(lastError)}); skipping, the next boot repairs it`,
    );
    return { ran: false, reason: 'unavailable' };
  }

  if (!acquired) {
    logger.log(`[startup] Boot lock "${name}" is held by another process; skipping`);
    await closeQuietly(side);
    return { ran: false, reason: 'held' };
  }

  working = true;
  try {
    const value = await work();
    return { ran: true, value, locked: true };
  } finally {
    working = false;
    try {
      const rows = await side!`select pg_backend_pid() as pid, pg_advisory_unlock(hashtextextended(${keyText}, 0)) as released`;
      if (rows[0]?.released !== true || Number(rows[0]?.pid) !== lockPid) {
        logger.warn(
          `[startup] Boot lock "${name}" was not on the session that took it at release (a pooler, or the connection dropped and reconnected)`,
        );
      }
    } catch {
      // Closing the connection below releases the lock anyway.
    }
    await closeQuietly(side);
  }
}

async function closeQuietly(side: postgres.Sql | undefined): Promise<void> {
  if (!side) return;
  try {
    await side.end({ timeout: 5 });
  } catch {
    // Nothing useful to do; the connection is gone either way.
  }
}
