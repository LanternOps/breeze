/**
 * #13656 W4f — the boot seed lock against a real Postgres: it lives exactly as
 * long as the seed's own transaction, a waiter waits, and one process alone is
 * never refused.
 */
import './setup';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { sql } from 'drizzle-orm';
import { db, withSystemDbAccessContext } from '../../db';
import { BOOT_SEED_LOCK_TIMEOUT_MS, bootSeedLockKeyText, runBootSeed } from '../../db/bootSeedLock';
import { admin, lockCount, otherProcessHolding, until } from './bootSeedHarness';

afterAll(async () => { await admin.end({ timeout: 5 }); });

const logger = () => ({ warn: vi.fn() });
const setting = async () => (await db.execute<{ v: string }>(sql`SELECT current_setting('lock_timeout') AS v`))[0]!.v;

describe('runBootSeed (real Postgres)', () => {
  it('holds the lock on the seed\'s own transaction and frees it at commit and at rollback', async () => {
    const key = bootSeedLockKeyText('t-life');
    let onSeedBackend = 0;
    const ran = await runBootSeed('t-life', async () => {
      const rows = await db.execute(sql`
        SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND granted AND pid = pg_backend_pid()
           AND objid = (hashtextextended(${key}, 0) & 4294967295)::oid`);
      onSeedBackend = rows.length;
      return 'done';
    });
    expect(ran).toEqual({ ran: true, value: 'done' });
    expect(onSeedBackend).toBe(1);
    expect(await lockCount(key, true)).toBe(0);
    await expect(runBootSeed('t-life', async () => { throw new Error('seed failed'); })).rejects.toThrow('seed failed');
    expect(await lockCount(key, true)).toBe(0);
  });

  it('waits for a live holder, then runs', async () => {
    const key = bootSeedLockKeyText('t-wait');
    const holder = await otherProcessHolding(key);
    const log = logger();
    const work = vi.fn(async () => 'after');
    const boot = runBootSeed('t-wait', work, { logger: log });
    try {
      await until('the boot to wait', async () => (await lockCount(key, false)) === 1, 5_000);
      expect(work).not.toHaveBeenCalled();
    } finally { await holder.rollback(); }
    expect(await boot).toEqual({ ran: true, value: 'after' });
    expect(log.warn).not.toHaveBeenCalled();
  });

  it('a holder that dies mid-seed does not keep the lock', async () => {
    const holder = await otherProcessHolding(bootSeedLockKeyText('t-die'));
    const boot = runBootSeed('t-die', async () => 'taken over');
    await holder.die();
    expect(await boot).toEqual({ ran: true, value: 'taken over' });
  });

  it('gives up after the bound while another process is still seeding: one log line, no throw, no work', async () => {
    const holder = await otherProcessHolding(bootSeedLockKeyText('t-bound'));
    const log = logger();
    const work = vi.fn(async () => 'no');
    const startedAt = Date.now();
    try {
      expect(await runBootSeed('t-bound', work, { lockTimeoutMs: 300, logger: log })).toEqual({ ran: false });
    } finally { await holder.rollback(); }
    expect(Date.now() - startedAt).toBeLessThan(5_000);
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(300);
    expect(work).not.toHaveBeenCalled();
    expect(log.warn).toHaveBeenCalledTimes(1);
    expect(await runBootSeed('t-bound', async () => 'later')).toEqual({ ran: true, value: 'later' });
  });

  it('reports the limit that ended the wait when an inherited one is stricter than the bound', async () => {
    const holder = await otherProcessHolding(bootSeedLockKeyText('t-inherited'));
    const log = logger();
    try {
      // The failed wait aborts this transaction, so the context itself rejects at its end.
      await withSystemDbAccessContext(async () => {
        await db.execute(sql`SELECT set_config('lock_timeout', '200ms', true)`);
        expect(await runBootSeed('t-inherited', async () => 'no', { logger: log })).toEqual({ ran: false });
      }).catch(() => {});
    } finally { await holder.rollback(); }
    expect(log.warn.mock.calls).toEqual([[expect.stringContaining('after 0.2s')]]);
  });

  it('the bound covers the wait for the lock only, not the seed', async () => {
    expect(BOOT_SEED_LOCK_TIMEOUT_MS).toBe(30_000);
    expect(await runBootSeed('t-scope', setting)).toEqual({ ran: true, value: '0' });
  });

  it('a lock timeout inside the seed is the seed\'s failure, not a skip', async () => {
    const other = await otherProcessHolding('t-inner-row');
    try {
      await expect(runBootSeed('t-inner', async () => {
        await db.execute(sql`SELECT set_config('lock_timeout', '100ms', true)`);
        await db.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended('t-inner-row', 0))`);
      })).rejects.toThrow();
    } finally { await other.rollback(); }
  });

  it('different seeds do not wait for each other', async () => {
    const holder = await otherProcessHolding(bootSeedLockKeyText('t-a'));
    try {
      expect(await runBootSeed('t-b', async () => 1, { lockTimeoutMs: 300 })).toEqual({ ran: true, value: 1 });
    } finally { await holder.rollback(); }
  });
});
