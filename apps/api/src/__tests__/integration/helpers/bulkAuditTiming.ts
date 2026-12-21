/**
 * #14729: timing harness for the bulk routes built on `runBulkItems`
 * (lib/bulkOps.ts), on real Postgres.
 *
 * `holdItemMidway` stops a bulk request partway: a BEFORE trigger on the
 * item's table makes the chosen (later) item wait on an advisory lock the
 * test holds, then raise an unexpected error. While that item waits, every
 * item before it has committed and its audit row must already be in
 * `audit_logs`: that is what a request that stops partway leaves behind.
 *
 * `failItemAtCommit` makes the chosen item fail at COMMIT (a deferred
 * constraint trigger), after the route's service has returned: a success
 * audit written before the commit would record a change that rolled back.
 *
 * Triggers are created with the privileged integration connection and
 * dropped in `finally`.
 */
import { randomInt, randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';

import { getTestDb } from '../setup';

function triggerName(): string {
  return `bulk_audit_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
}

async function dropTrigger(table: string, name: string): Promise<void> {
  await getTestDb().execute(sql.raw(`DROP TRIGGER IF EXISTS ${name} ON ${table}; DROP FUNCTION IF EXISTS ${name}();`));
}

/** Resolves once some backend is waiting on `lockKey` (pg_locks), or throws after `timeoutMs`. */
async function waitForAdvisoryWaiter(lockKey: number, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const rows = await getTestDb().execute(sql`
      SELECT 1 FROM pg_locks
       WHERE locktype = 'advisory' AND NOT granted AND objid = ${lockKey}::oid`) as unknown as unknown[];
    if (rows.length > 0) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`no backend waited on advisory lock ${lockKey} within ${timeoutMs} ms`);
}

/**
 * Runs `request` with the item `blockedId` of `table` held on an advisory
 * lock inside its own transaction (BEFORE `event` trigger). Once it waits,
 * `whileHeld` runs; then the lock is released, the item raises an unexpected
 * error (so it ends `failed`) and the request's response is returned.
 */
export async function holdItemMidway<T>(
  opts: { table: string; event: 'UPDATE' | 'DELETE'; blockedId: string },
  request: () => Promise<T>,
  whileHeld: () => Promise<void>,
): Promise<T> {
  const name = triggerName();
  const lockKey = randomInt(1, 2 ** 31 - 1);
  await getTestDb().execute(sql.raw(`
    CREATE FUNCTION ${name}() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF OLD.id = '${opts.blockedId}'::uuid THEN
        PERFORM pg_advisory_xact_lock(${lockKey});
        RAISE EXCEPTION 'simulated unexpected failure of a later bulk item';
      END IF;
      RETURN ${opts.event === 'DELETE' ? 'OLD' : 'NEW'};
    END $$;
    CREATE TRIGGER ${name} BEFORE ${opts.event} ON ${opts.table} FOR EACH ROW EXECUTE FUNCTION ${name}();
  `));

  let release!: () => void;
  const released = new Promise<void>((resolve) => { release = resolve; });
  let locked!: () => void;
  const lockTaken = new Promise<void>((resolve) => { locked = resolve; });
  const holder = getTestDb().transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(${lockKey})`);
    locked();
    await released;
  });

  let pending: Promise<T> | undefined;
  try {
    // A holder that fails before it takes the lock fails the test with its own error.
    const holderEndedFirst = holder.then(() => { throw new Error('the lock holder ended before taking the lock'); });
    holderEndedFirst.catch(() => undefined); // it settles after the release too; only the race reads it
    await Promise.race([lockTaken, holderEndedFirst]);
    pending = request();
    // A request that settles without ever reaching the held item fails here
    // with its own result rather than as a timeout.
    const requestEndedFirst = pending.then((value) => {
      throw new Error(`the request finished before the held item ran: ${JSON.stringify(value)}`);
    });
    requestEndedFirst.catch(() => undefined); // it settles after the release too; only the race reads it
    await Promise.race([waitForAdvisoryWaiter(lockKey), requestEndedFirst]);
    await whileHeld();
  } finally {
    release();
    // The trigger is dropped whatever the holder or the request did.
    try {
      await holder.catch((err) => { console.error('[bulkAuditTiming] lock holder failed:', err); });
      if (pending) await pending.catch(() => undefined);
    } finally {
      await dropTrigger(opts.table, name);
    }
  }
  return pending;
}

/** Runs `request` with the item `failingId` of `table` refused at COMMIT by a deferred constraint trigger on `event`. */
export async function failItemAtCommit<T>(
  opts: { table: string; event: 'UPDATE' | 'DELETE'; failingId: string },
  request: () => Promise<T>,
): Promise<T> {
  const name = triggerName();
  const row = opts.event === 'DELETE' ? 'OLD' : 'NEW';
  await getTestDb().execute(sql.raw(`
    CREATE FUNCTION ${name}() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF ${row}.id = '${opts.failingId}'::uuid THEN RAISE EXCEPTION 'simulated failure at commit'; END IF;
      RETURN ${row};
    END $$;
    CREATE CONSTRAINT TRIGGER ${name} AFTER ${opts.event} ON ${opts.table}
      DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION ${name}();
  `));
  try {
    return await request();
  } finally {
    await dropTrigger(opts.table, name);
  }
}
