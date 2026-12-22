/**
 * #12444: a flow write takes its row and then the partner-export locks (the
 * flows export triggers). Org merge holds the export locks for its whole walk,
 * so it takes the losing org's flow rows before them.
 */
import './setup';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { db, withSystemDbAccessContext } from '../../db';
import { flows } from '../../db/schema';
import { executeOrgMerge } from '../../services/orgMerge';
import { createOrganization, createPartner, createUser } from './db-utils';
import { seedEnabledFlow } from './helpers/flowSeed';
import { waitForLockWaiter } from './helpers/lockWaiters';

const runDb = it.runIf(!!process.env.DATABASE_URL);
const priorDrain = process.env.ORG_MERGE_FENCE_DRAIN_MS;
beforeAll(() => { process.env.ORG_MERGE_FENCE_DRAIN_MS = '0'; });
afterAll(() => {
  if (priorDrain === undefined) delete process.env.ORG_MERGE_FENCE_DRAIN_MS;
  else process.env.ORG_MERGE_FENCE_DRAIN_MS = priorDrain;
});

describe('org merge and flow writers (real Postgres, #12444)', () => {
  runDb('a merge and a concurrent status change of a losing flow never deadlock', async () => {
    const partner = await createPartner();
    const loser = await createOrganization({ partnerId: partner.id });
    const survivor = await createOrganization({ partnerId: partner.id });
    const actor = await createUser({ partnerId: partner.id, email: `merge-lock-${randomUUID()}@example.com` });
    const { flowId } = await seedEnabledFlow({
      partnerId: partner.id, orgId: loser.id, delegatorUserId: actor.id, pins: [],
      definition: { version: 1, name: 'Merged flow', trigger: { type: 'manual' }, inputs: [], steps: [{ id: 'a', tool: 'wait', input: { minutes: 1 } }] },
    });

    // The runner's pause: the row first, then (through the trigger) the export locks.
    let rowHeld!: () => void;
    const held = new Promise<void>((resolve) => { rowHeld = resolve; });
    const pause = withSystemDbAccessContext(async () => {
      await db.select({ id: flows.id }).from(flows).where(eq(flows.id, flowId)).for('update');
      rowHeld();
      await waitForLockWaiter('the merge');
      await db.update(flows).set({ status: 'paused', pausedReason: 'drift' }).where(eq(flows.id, flowId));
    });
    await held;
    const merge = executeOrgMerge({
      loserOrgId: loser.id, survivorOrgId: survivor.id, partnerId: partner.id,
      performedBy: actor.id, performedByEmail: actor.email,
    });
    const [paused, merged] = await Promise.allSettled([pause, merge]);
    expect(paused, String((paused as PromiseRejectedResult).reason?.cause ?? (paused as PromiseRejectedResult).reason)).toMatchObject({ status: 'fulfilled' });
    expect(merged.status, String((merged as PromiseRejectedResult).reason?.cause ?? (merged as PromiseRejectedResult).reason)).toBe('fulfilled');
    const [flow] = await withSystemDbAccessContext(() => db.select().from(flows).where(eq(flows.id, flowId)));
    expect(flow!.orgId).toBe(survivor.id);
  }, 90_000);
});
