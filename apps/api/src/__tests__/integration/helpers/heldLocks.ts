/**
 * Two real connections and no guessed sleep: what a lock-order test needs to
 * hold one path still while another one runs. A test file that uses these calls
 * `afterEach(endOpenPaths)`.
 */
import { expect } from 'vitest';
import { sql, type SQL } from 'drizzle-orm';
import { withSystemDbAccessContext } from '../../../db';
import { pgErrorCode } from '../../../utils/pgErrors';
import { getTestDb } from '../setup';
import { waitForLockWaiter } from './lockWaiters';

/** What a test has left open: the gates are opened first, then every path ends, whatever became of the test. */
const gates: Array<() => void> = [];
/** Paths a test started by itself go in here too. */
export const started: Promise<unknown>[] = [];
export async function endOpenPaths(): Promise<void> {
  for (const open of gates.splice(0)) open();
  await Promise.allSettled(started.splice(0));
}

export const rowOf = (id: string) => sql`SELECT id FROM deployment_results WHERE id = ${id}::uuid`;
export const commandOf = (id: string) => sql`SELECT id FROM device_commands WHERE id = ${id}::uuid`;

/**
 * The answer of `path`, which must end without waiting for a lock. On a wait it
 * throws at once; the path is then waited for at the end of the test, when every
 * lock has been given back.
 */
export async function endsWithoutWaiting<T>(path: () => Promise<T>): Promise<T> {
  const stop = new AbortController();
  const running = path();
  started.push(running);
  running.catch(() => undefined);
  const waits = waitForLockWaiter('the path', stop.signal).then(async () => {
    const waiting = await getTestDb().execute<{ query: string }>(sql`
      SELECT query FROM pg_catalog.pg_stat_activity WHERE cardinality(pg_blocking_pids(pid)) > 0`);
    throw new Error(`the path waits for a lock: ${waiting.map(({ query }) => query).join('; ')}`);
  });
  waits.catch(() => undefined);
  try {
    return await Promise.race([running, waits]);
  } finally {
    stop.abort();
  }
}

/** Starts `path` and returns when it waits for a lock. Throws when it ends before that. */
export async function startUntilItWaits<T>(path: () => Promise<T>): Promise<Promise<T>[]> {
  const stop = new AbortController();
  const running = path();
  started.push(running);
  const waits = waitForLockWaiter('the path', stop.signal);
  waits.catch(() => undefined);
  try {
    await Promise.race([waits, running.then(() => { throw new Error('the path ended without waiting for a lock'); })]);
    return [running];
  } finally {
    stop.abort();
  }
}

/** {@link endsWithoutWaiting} while this connection holds what `held` selects. */
export const endsWhileHeld = <T>(held: SQL, path: () => Promise<T>): Promise<T> =>
  getTestDb().transaction(async (tx) => {
    expect(await tx.execute(sql`${held} FOR UPDATE`)).toHaveLength(1);
    return endsWithoutWaiting(path);
  });

/** Runs `path` in a transaction that stays open, with all its locks, until `release` or the end of the test. */
export async function holdOpen<T>(path: () => Promise<T>): Promise<{ value: T; release: () => Promise<void> }> {
  let open!: () => void;
  const gate = new Promise<void>((resolve) => { open = resolve; });
  let done!: (value: T) => void;
  const reached = new Promise<T>((resolve) => { done = resolve; });
  const ended = withSystemDbAccessContext(async () => {
    done(await path());
    await gate;
  });
  const release = async () => { open(); await ended; };
  gates.push(open);
  started.push(ended);
  ended.catch(() => undefined);
  const value = await Promise.race([reached, ended.then((): never => { throw new Error('the transaction ended early'); })]);
  return { value, release };
}

/** The server process behind a connection. */
export async function backendPid(connection: { execute: (query: SQL) => PromiseLike<unknown> }): Promise<number> {
  const [row] = (await connection.execute(sql`SELECT pg_backend_pid() AS pid`)) as Array<{ pid: number }>;
  return row!.pid;
}

/** The sessions that wait for a lock behind the session `pid`, and for no other session's. */
export async function waitersFor(pid: number): Promise<number[]> {
  const rows = await getTestDb().execute<{ pid: number }>(sql`
    SELECT pid FROM pg_catalog.pg_stat_activity WHERE pg_blocking_pids(pid) = ARRAY[${pid}::int]`);
  return rows.map((row) => row.pid);
}

/** Returns once exactly one session waits for the session `pid`, with the pid of the one that waits. */
export async function onlyWaiterFor(pid: number): Promise<number> {
  await expect.poll(async () => (await waitersFor(pid)).length, { timeout: 5000, message: `sessions that wait for ${pid}` }).toBe(1);
  return (await waitersFor(pid))[0]!;
}

/** Whether another connection holds what `row` selects. */
export async function isHeld(row: SQL): Promise<boolean> {
  try {
    expect(await getTestDb().transaction((tx) => tx.execute(sql`${row} FOR UPDATE NOWAIT`))).toHaveLength(1);
    return false;
  } catch (err) {
    if (pgErrorCode(err) === '55P03') return true;
    throw err;
  }
}
