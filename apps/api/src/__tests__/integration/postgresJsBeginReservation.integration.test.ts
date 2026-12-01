/**
 * #8143 — BEGIN must reserve its connection. postgres.js 3.4.9 reserved it
 * through an `onexecute` hook at the end of a short-circuiting `&&` chain, so a
 * BEGIN pipelined behind another query at the pipeline limit (or hit by write
 * backpressure) never reserved. The connection then returned to the pool INSIDE
 * the server's transaction and later bare statements shared one leaked
 * transaction: with max: 1, `begin()` rejected with a TypeError; with max > 1,
 * with UNSAFE_TRANSACTION. The tests force the condition with max_pipeline: 1.
 *
 * Upstream issues closed by postgres.js 4.0 (guarded here):
 * - https://github.com/porsager/postgres/issues/1189
 * - https://github.com/porsager/postgres/issues/1208
 * - https://github.com/porsager/postgres/issues/1223
 * - https://github.com/porsager/postgres/issues/1248
 * - https://github.com/porsager/postgres/issues/1250
 * - https://github.com/porsager/postgres/issues/1358
 * Breeze history: #3225, #4279, #8143.
 */
import postgres from 'postgres';
import { describe, expect, it } from 'vitest';

const APP_URL = process.env.DATABASE_URL_APP;
const describeIf = APP_URL ? describe : describe.skip;

describeIf('postgres.js: BEGIN pipelined behind a busy query', () => {
  it('reserves its connection, so no transaction leaks back to the pool', async () => {
    // `max_pipeline` is a real runtime option missing from the typings.
    const sql = postgres(APP_URL!, { max: 1, max_pipeline: 1 } as postgres.Options<{}>);
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    try {
      await sql`select 1`;
      const bare = sql`select pg_sleep(0.2), 1 as x`;
      bare.then(() => {}, () => {});
      // Let the bare query reach the only connection first.
      await new Promise((resolve) => setImmediate(resolve));
      const tx = sql.begin(async (t) => (await t`select 2 as y`)[0]!.y as number);

      const [bareResult, txResult] = await Promise.allSettled([bare, tx]);
      expect(bareResult.status).toBe('fulfilled');
      expect(txResult).toEqual({ status: 'fulfilled', value: 2 });

      // Two bare statements must be two transactions. A leaked BEGIN freezes now().
      const first = await sql`select now()::text as n`;
      await new Promise((resolve) => setTimeout(resolve, 50));
      const second = await sql`select now()::text as n`;
      expect(first[0]!.n).not.toBe(second[0]!.n);

      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
      await sql.end({ timeout: 1 });
    }
  });

  it('max > 1 (the UNSAFE_TRANSACTION path): BEGIN queued behind two busy connections still reserves', async () => {
    const sql = postgres(APP_URL!, { max: 2, max_pipeline: 1 } as postgres.Options<{}>);
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    try {
      // Open both connections first. While they are still connecting, a queued
      // BEGIN is handed to a fresh socket with an empty pipeline and never
      // reaches the short-circuit.
      await Promise.all([sql`select pg_sleep(0.05)`, sql`select pg_sleep(0.05)`]);
      // Both connections busy, each at its pipeline limit, so BEGIN is queued
      // and then pipelined onto whichever connection frees up first.
      const busy = [sql`select pg_sleep(0.2), 1 as x`, sql`select pg_sleep(0.2), 1 as x`];
      for (const q of busy) q.then(() => {}, () => {});
      await new Promise((resolve) => setImmediate(resolve));
      const tx = sql.begin(async (t) => (await t`select 2 as y`)[0]!.y as number);

      const settled = await Promise.allSettled([...busy, tx]);
      expect(settled.slice(0, 2).map((r) => r.status)).toEqual(['fulfilled', 'fulfilled']);
      expect(settled[2]).toEqual({ status: 'fulfilled', value: 2 });

      // Two bare statements must be two transactions. A leaked BEGIN freezes
      // now() and txid on whichever connection carries it, so sample both
      // pool connections (concurrent pair), twice, >= 50 ms apart.
      const sample = () => Promise.all([0, 1].map(() =>
        sql<Array<{ n: string; txid: string }>>`select now()::text as n, txid_current()::text as txid, pg_sleep(0.02)`));
      const first = await sample();
      await new Promise((resolve) => setTimeout(resolve, 50));
      const second = await sample();
      const rows = [...first, ...second].map((r) => r[0]!);
      expect(new Set(rows.map((r) => r.txid)).size).toBe(rows.length);
      // now() across the 50 ms gap only: two concurrent statements on different
      // backends can legitimately share a microsecond.
      const earlier = new Set(first.map((r) => r[0]!.n));
      for (const r of second) expect(earlier.has(r[0]!.n)).toBe(false);

      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
      await sql.end({ timeout: 1 });
    }
  });
});

/**
 * #8143 — the reconnect after a backend dies INSIDE `sql.begin()` (what the
 * wedged-backend reclaimer does). `begin()` issues its ROLLBACK on a connection
 * whose socket is already gone; the next query must reconnect promptly, neither
 * hanging until connect_timeout nor inheriting the dead backend's FATAL 57P01.
 */
describeIf('postgres.js: backend terminated inside a transaction', () => {
  it('reconnects promptly, and the next query neither hangs nor inherits the dead backend\'s 57P01', async () => {
    const sql = postgres(APP_URL!, { max: 1, connect_timeout: 10 });
    const admin = postgres(APP_URL!, { max: 1 });
    const uncaught: unknown[] = [];
    const saved = process.listeners('uncaughtException');
    process.removeAllListeners('uncaughtException');
    process.on('uncaughtException', (err) => uncaught.push(err));
    try {
      await sql`select 1`;
      const tx = sql.begin(async (t) => {
        const pid = (await t<Array<{ pid: number }>>`select pg_backend_pid() as pid`)[0]!.pid;
        const sleeping = t`select pg_sleep(5)`;
        // Let the sleep reach the backend, then kill it from outside.
        await new Promise((resolve) => setTimeout(resolve, 200));
        await admin`select pg_terminate_backend(${pid})`;
        await sleeping; // rejects; the error propagates, so begin() issues ROLLBACK
      });
      await expect(tx).rejects.toBeDefined();
      // Give the ROLLBACK its turn.
      await new Promise((resolve) => setTimeout(resolve, 50));

      const startedAt = Date.now();
      const next = await Promise.race([
        sql`select 7 as x`.then(
          (rows) => ({ ok: true as const, x: rows[0]!.x as number }),
          (err: { code?: string; message?: string }) => ({ ok: false as const, code: err.code, message: err.message }),
        ),
        new Promise<{ ok: false; code: string }>((resolve) =>
          setTimeout(() => resolve({ ok: false, code: 'HUNG_PAST_3S' }), 3_000)),
      ]);
      // A hang reports HUNG_PAST_3S; an inherited error reports code 57P01.
      expect(next).toEqual({ ok: true, x: 7 });
      expect(Date.now() - startedAt).toBeLessThan(3_000);
      expect(uncaught).toEqual([]);
    } finally {
      process.removeAllListeners('uncaughtException');
      for (const listener of saved) process.on('uncaughtException', listener);
      await sql.end({ timeout: 1 });
      await admin.end({ timeout: 1 });
    }
  });
});
