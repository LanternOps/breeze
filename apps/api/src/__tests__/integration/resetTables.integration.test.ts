import './setup';
import { sql } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { auditLogs, partners } from '../../db/schema';
import { createOrganization, createPartner } from './db-utils';
import { cleanupDatabase, getTestDb, getTestRedis, resetBetweenTests } from './setup';

const expected = process.env.BREEZE_TEST_RESET === 'truncate' ? 'truncate' : 'delete';

describe('integration reset between tests', () => {
  it('clears tenant and audit data and Redis, keeps reference data and restores normal triggers', async () => {
    const db = getTestDb();
    const redis = getTestRedis();
    const currencies = () => db.execute(sql`SELECT code FROM public.supported_currencies ORDER BY code`);
    const before = await currencies();
    expect(before.length).toBeGreaterThan(0);
    for (let i = 0; i < 2; i++) {
      const partner = await createPartner();
      const org = await createOrganization({ partnerId: partner.id });
      await db.insert(auditLogs).values({
        orgId: org.id, actorType: 'system', actorId: partner.id, action: 'reset.test',
        resourceType: 'organization', resourceId: org.id, result: 'success',
      });
    }
    await redis.set('reset:sample', 'present');
    expect(await resetBetweenTests()).toBe(expected);
    expect(await redis.get('reset:sample')).toBeNull();
    expect(await currencies()).toEqual(before);
    const [state] = await db.execute(sql`
      SELECT (SELECT count(*)::int FROM partners) AS partners,
             (SELECT count(*)::int FROM organizations) AS orgs,
             (SELECT count(*)::int FROM audit_logs) AS audit,
             current_setting('session_replication_role') AS role,
             current_setting('row_security') AS rls`);
    expect(state).toEqual({ partners: 0, orgs: 0, audit: 0, role: 'origin', rls: 'on' });
  });

  it('rediscovers FK and partition changes, including rows with no matching root and no statistics', async () => {
    const db = getTestDb();
    await db.execute(sql`CREATE TABLE public.reset_fixture (
      n integer GENERATED ALWAYS AS IDENTITY, owner_id uuid REFERENCES public.partners(id)
    ) PARTITION BY RANGE (n)`);
    try {
      await db.execute(sql`CREATE TABLE public.reset_leaf PARTITION OF public.reset_fixture DEFAULT`);
      await db.execute(sql`ALTER TABLE public.reset_leaf ENABLE ROW LEVEL SECURITY`);
      await db.execute(sql`ALTER TABLE public.reset_leaf FORCE ROW LEVEL SECURITY`);
      // New FK child, so the plan captured before this test is obsolete.
      expect(await resetBetweenTests()).toBe('truncate');
      await db.execute(sql`INSERT INTO public.reset_fixture DEFAULT VALUES`);
      expect(await resetBetweenTests()).toBe(expected);
      expect(await db.execute(sql`SELECT n FROM public.reset_fixture`)).toHaveLength(0);
      // TRUNCATE does not restart sequences. Neither may the row reset.
      const [next] = await db.execute(sql`INSERT INTO public.reset_fixture DEFAULT VALUES RETURNING n`);
      expect(next!.n).toBe(2);
      await db.execute(sql`ALTER TABLE public.reset_fixture DETACH PARTITION public.reset_leaf`);
      await db.execute(sql`DROP TABLE public.reset_leaf`);
      expect(await resetBetweenTests()).toBe('truncate');
    } finally {
      await db.execute(sql`DROP TABLE IF EXISTS public.reset_leaf`);
      await db.execute(sql`DROP TABLE public.reset_fixture`);
      await cleanupDatabase();
    }
  });

  it('truncates large heaps instead of accumulating dead rows', async () => {
    const db = getTestDb();
    await db.execute(sql`CREATE TABLE public.reset_bulk (owner_id uuid REFERENCES public.partners(id), payload text)`);
    try {
      await db.execute(sql`ALTER TABLE public.reset_bulk ALTER COLUMN payload SET STORAGE PLAIN`);
      await cleanupDatabase();
      await db.execute(sql`INSERT INTO public.reset_bulk(payload) SELECT repeat('x', 4000) FROM generate_series(1, 4500)`);
      expect(await resetBetweenTests()).toBe('truncate');
      const [heap] = await db.execute(sql`SELECT pg_relation_size('public.reset_bulk')::int AS bytes`);
      expect(heap!.bytes).toBe(0);
    } finally {
      await db.execute(sql`DROP TABLE public.reset_bulk`);
      await cleanupDatabase();
    }
  });

  it('preserves rows when a table no longer belongs to the cascade', async () => {
    const db = getTestDb();
    await db.execute(sql`CREATE TABLE public.reset_former_child (
      marker integer, owner_id uuid CONSTRAINT reset_parent_fk REFERENCES public.partners(id)
    )`);
    try {
      await cleanupDatabase();
      // Same name and OID, but a stale plan would now erase unrelated data.
      await db.execute(sql`ALTER TABLE public.reset_former_child DROP CONSTRAINT reset_parent_fk`);
      await db.execute(sql`INSERT INTO public.reset_former_child(marker) VALUES (42)`);
      expect(await resetBetweenTests()).toBe('truncate');
      const [row] = await db.execute(sql`SELECT marker FROM public.reset_former_child`);
      expect(row?.marker).toBe(42);
    } finally {
      await db.execute(sql`DROP TABLE public.reset_former_child`);
    }
  });

  it.each(['rows', 'restored root'])('sees a concurrent commit while waiting for locks (%s)', async change => {
    const db = getTestDb();
    let reset: ReturnType<typeof resetBetweenTests> | undefined;
    if (change === 'restored root') {
      await db.execute(sql`ALTER TABLE public.exchange_rates RENAME TO reset_saved_rates`);
    }
    try {
      if (change === 'restored root') await cleanupDatabase();
      await db.transaction(async writer => {
        await writer.insert(partners).values({ name: 'Pending', slug: 'pending-reset', type: 'msp', plan: 'pro' });
        if (change === 'restored root') {
          // The other connection cannot see this root until the writer commits.
          await writer.execute(sql`ALTER TABLE public.reset_saved_rates RENAME TO exchange_rates`);
          await writer.execute(sql`INSERT INTO public.exchange_rates(rate_date, base_code, quote_code, rate, source)
            VALUES (current_date, 'USD', 'EUR', 1, 'manual')`);
        }
        reset = resetBetweenTests();
        // Check an actual lock wait instead of guessing when cleanup has started.
        // The finally block awaits the reset after this transaction ends.
        void reset.catch(() => {});
        await expect.poll(async () => {
          const [row] = await writer.execute(sql`
            SELECT EXISTS (
              SELECT 1 FROM pg_locks WHERE relation = 'public.partners'::regclass
                AND NOT granted AND pg_backend_pid() = ANY(pg_blocking_pids(pid))
            ) AS waiting`);
          return row?.waiting;
        }, { timeout: 5000 }).toBe(true);
      });
    } finally {
      try {
        if (reset) expect(await reset).toBe(change === 'restored root' ? 'truncate' : expected);
      } finally {
        if (change === 'restored root') {
          await db.execute(sql`ALTER TABLE IF EXISTS public.reset_saved_rates RENAME TO exchange_rates`);
        }
      }
    }
    expect(await db.select().from(partners)).toHaveLength(0);
    expect(await db.execute(sql`SELECT 1 FROM public.exchange_rates`)).toHaveLength(0);
  });

  it('uses native truncate for an always-enabled delete trigger and respects a truncate blocker', async () => {
    const db = getTestDb();
    await db.execute(sql`CREATE FUNCTION public.reset_block() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'unexpected reset operation'; END $$`);
    try {
      await db.execute(sql`CREATE TRIGGER reset_block BEFORE DELETE ON partners
        FOR EACH ROW EXECUTE FUNCTION public.reset_block()`);
      await createPartner();
      // A regular delete hook must never run during cleanup, just as for TRUNCATE.
      expect(await resetBetweenTests()).toBe(expected);
      await db.execute(sql`ALTER TABLE partners ENABLE ALWAYS TRIGGER reset_block`);
      await createPartner();
      expect(await resetBetweenTests()).toBe('truncate');
      await db.execute(sql`DROP TRIGGER reset_block ON partners`);
      await db.execute(sql`CREATE TRIGGER reset_block BEFORE TRUNCATE ON partners
        FOR EACH STATEMENT EXECUTE FUNCTION public.reset_block()`);
      await createPartner();
      await expect(resetBetweenTests()).rejects.toThrow(/database was not reset/);
      expect(await db.execute(sql`SELECT id FROM partners`)).toHaveLength(1);
    } finally {
      await db.execute(sql`DROP TRIGGER IF EXISTS reset_block ON partners`);
      await db.execute(sql`DROP FUNCTION public.reset_block()`);
      await cleanupDatabase();
    }
  });
});
