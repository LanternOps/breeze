/**
 * #15435: the remediation job holds its policy FOR SHARE and then locks the
 * device. Org merge moves both, so it takes the losing org's software policies
 * before the devices.
 */
import './setup';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { db, withSystemDbAccessContext } from '../../db';
import { devices, softwarePolicies } from '../../db/schema';
import { executeOrgMerge } from '../../services/orgMerge';
import { createDevice, createOrganization, createPartner, createSite, createUser } from './db-utils';
import { waitForLockWaiter } from './helpers/lockWaiters';

const runDb = it.runIf(!!process.env.DATABASE_URL);
const priorDrain = process.env.ORG_MERGE_FENCE_DRAIN_MS;
beforeAll(() => { process.env.ORG_MERGE_FENCE_DRAIN_MS = '0'; });
afterAll(() => {
  if (priorDrain === undefined) delete process.env.ORG_MERGE_FENCE_DRAIN_MS;
  else process.env.ORG_MERGE_FENCE_DRAIN_MS = priorDrain;
});

runDb('a merge and a remediation job of a losing policy never deadlock', async () => {
  const partner = await createPartner();
  const loser = await createOrganization({ partnerId: partner.id });
  const survivor = await createOrganization({ partnerId: partner.id });
  const actor = await createUser({ partnerId: partner.id, email: `merge-software-${randomUUID()}@example.com` });
  const site = await createSite({ orgId: loser.id });
  const device = await createDevice({ orgId: loser.id, siteId: site.id });
  const [policy] = await withSystemDbAccessContext(() => db.insert(softwarePolicies).values({
    orgId: loser.id, name: 'Merged list', mode: 'blocklist', rules: { software: [] },
  }).returning({ id: softwarePolicies.id }));

  // processRemediateDevice's own first two locks, with the merge in between.
  let policyHeld!: () => void;
  const held = new Promise<void>((resolve) => { policyHeld = resolve; });
  const job = withSystemDbAccessContext(async () => {
    await db.select({ id: softwarePolicies.id }).from(softwarePolicies).where(eq(softwarePolicies.id, policy!.id)).for('share');
    policyHeld();
    await waitForLockWaiter('the merge');
    await db.select({ id: devices.id }).from(devices).where(eq(devices.id, device.id)).for('update');
  });
  await held;
  const merge = executeOrgMerge({
    loserOrgId: loser.id, survivorOrgId: survivor.id, partnerId: partner.id,
    performedBy: actor.id, performedByEmail: actor.email,
  });
  const [ran, merged] = await Promise.allSettled([job, merge]);
  const reason = (r: PromiseSettledResult<unknown>) => String((r as PromiseRejectedResult).reason?.cause ?? (r as PromiseRejectedResult).reason);
  expect(ran.status, reason(ran)).toBe('fulfilled');
  expect(merged.status, reason(merged)).toBe('fulfilled');
  const [moved] = await withSystemDbAccessContext(() => db.select().from(softwarePolicies).where(eq(softwarePolicies.id, policy!.id)));
  expect(moved!.orgId).toBe(survivor.id);
}, 90_000);
