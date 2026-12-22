/**
 * #12444: the flows export migration waits at most 5 s for each table, and
 * takes `organizations` only after the flow tables. While another transaction
 * holds `flows`, organization writes go on and the file fails as a whole.
 */
import './setup';
import { describe, expect, it } from 'vitest';
import { sql } from 'drizzle-orm';
import { createOrganization, createPartner } from './db-utils';
import { replayMigration } from './replayMigration';
import { getTestDb } from './setup';

const FILE = '2027-02-28-180000-partner-export-flows.sql';
const runDb = it.runIf(!!process.env.DATABASE_URL);

async function waitForFlowsWaiter(): Promise<void> {
  for (let attempt = 0; attempt < 400; attempt += 1) {
    const rows = await getTestDb().execute(sql`
      SELECT 1 FROM pg_catalog.pg_locks WHERE NOT granted AND relation = 'public.flows'::regclass LIMIT 1`);
    if (rows.length > 0) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('the migration never waited on flows');
}

describe('flows export migration locks (real Postgres, #12444)', () => {
  runDb('a held flows table fails the file after its limit and never blocks organization writes', async () => {
    const partner = await createPartner();
    const org = await createOrganization({ partnerId: partner.id });
    let release!: () => void;
    const released = new Promise<void>((resolve) => { release = resolve; });
    let locked!: () => void;
    const held = new Promise<void>((resolve) => { locked = resolve; });
    const holder = getTestDb().transaction(async (tx) => {
      await tx.execute(sql`LOCK TABLE public.flows IN ROW EXCLUSIVE MODE`);
      locked();
      await released;
    });
    await held;
    // A bound on the test only: without the file's own limit the replay would wait for the holder.
    const giveUp = setTimeout(() => release(), 12_000);
    const replay = replayMigration(FILE).then(() => null, (err: unknown) => err as { cause?: { code?: string }; code?: string });
    let write: PromiseSettledResult<unknown>;
    try {
      await waitForFlowsWaiter();
      [write] = await Promise.allSettled([getTestDb().transaction(async (tx) => {
        await tx.execute(sql`SET LOCAL lock_timeout = '1s'`);
        await tx.execute(sql`UPDATE public.organizations SET name = 'Written meanwhile' WHERE id = ${org.id}::uuid`);
      })]) as [PromiseSettledResult<unknown>];
      const failure = await replay;
      expect(failure?.cause?.code ?? failure?.code).toBe('55P03');
    } finally {
      clearTimeout(giveUp);
      release();
      await holder;
    }
    expect(write.status).toBe('fulfilled');
    // Rolled back whole; the next start applies it.
    await replayMigration(FILE);
  }, 40_000);
});
