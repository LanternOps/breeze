/**
 * Helpers for the concurrent-boot suites (#13656 W4f). A "process" here is a
 * raw connection of its own, so a lock it holds and a connection it loses are
 * real ones, not mocks.
 */
import postgres from 'postgres';

export const admin = postgres(process.env.DATABASE_URL ?? '', { max: 2, onnotice: () => {} });

/** How many backends hold (or wait for) the 64-bit advisory lock hashed from `keyText`. */
export async function lockCount(keyText: string, granted: boolean): Promise<number> {
  const [row] = await admin`
    WITH k AS (SELECT hashtextextended(${keyText}, 0) AS key)
    SELECT count(*)::int AS n FROM pg_locks l, k
     WHERE l.locktype = 'advisory' AND l.objsubid = 1 AND l.granted = ${granted}
       AND l.classid = ((k.key >> 32) & 4294967295)::oid
       AND l.objid = (k.key & 4294967295)::oid`;
  return row!.n as number;
}

/** Kill every backend that holds the 64-bit advisory lock hashed from `keyText`. */
export async function terminateHolders(keyText: string): Promise<void> {
  await admin`
    WITH k AS (SELECT hashtextextended(${keyText}, 0) AS key)
    SELECT pg_terminate_backend(l.pid) FROM pg_locks l, k
     WHERE l.locktype = 'advisory' AND l.objsubid = 1 AND l.granted
       AND l.classid = ((k.key >> 32) & 4294967295)::oid
       AND l.objid = (k.key & 4294967295)::oid`;
}

export async function until(what: string, check: () => Promise<boolean>, timeoutMs = 10_000): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

export interface OtherProcess {
  sql: postgres.ReservedSql;
  commit(): Promise<void>;
  rollback(): Promise<void>;
  /** Kill the backend mid-transaction, as a crashed process would leave it. */
  die(): Promise<void>;
}

/** Another API process with a transaction open as the system scope. */
export async function otherProcess(): Promise<OtherProcess> {
  const client = postgres(process.env.DATABASE_URL ?? '', { max: 1, onnotice: () => {} });
  const sql = await client.reserve();
  await sql`BEGIN`;
  await sql`SELECT set_config('breeze.scope', 'system', true)`;
  const [me] = await sql`SELECT pg_backend_pid() AS pid`;
  const finish = async (statement: 'COMMIT' | 'ROLLBACK') => {
    await sql.unsafe(statement);
    sql.release();
    await client.end({ timeout: 5 });
  };
  return {
    sql,
    commit: () => finish('COMMIT'),
    rollback: () => finish('ROLLBACK'),
    die: async () => {
      await admin`SELECT pg_terminate_backend(${me!.pid})`;
      await until('the dead backend to go', async () =>
        (await admin`SELECT 1 FROM pg_stat_activity WHERE pid = ${me!.pid}`).length === 0);
      await client.end({ timeout: 1 }).catch(() => {});
    },
  };
}

/** {@link otherProcess} holding the transaction advisory lock hashed from `keyText`. */
export async function otherProcessHolding(keyText: string): Promise<OtherProcess> {
  const other = await otherProcess();
  await other.sql`SELECT pg_advisory_xact_lock(hashtextextended(${keyText}, 0))`;
  return other;
}
