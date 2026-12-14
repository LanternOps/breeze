/**
 * Real-Postgres coverage for `dns_policies.pending_removals`, the server's
 * record of domains a policy dropped. The edit paths write it and the policy
 * sync clears exactly what it read; both are single SQL expressions over the
 * stored value, which the mocked unit suites cannot evaluate.
 */
import './setup';

import { describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';

import { db, runOutsideDbContext, withSystemDbAccessContext } from '../../db';
import { dnsFilterIntegrations, dnsPolicies } from '../../db/schema';
import {
  parsePendingRemovals,
  pendingRemovalsAfterEdit,
  pendingRemovalsAfterSync,
} from '../../services/dnsPolicyPendingRemovals';
import { createOrganization, createPartner } from './db-utils';

function asSystem<T>(fn: () => Promise<T>): Promise<T> {
  return runOutsideDbContext(() => withSystemDbAccessContext(fn));
}

async function seedPolicy() {
  const partner = await createPartner();
  const org = await createOrganization({ partnerId: partner.id });
  return asSystem(async () => {
    const [integration] = await db.insert(dnsFilterIntegrations).values({
      orgId: org.id, provider: 'pihole', name: 'pihole', config: {},
    }).returning();
    const [policy] = await db.insert(dnsPolicies).values({
      orgId: org.id, integrationId: integration!.id, name: 'p', type: 'blocklist',
    }).returning();
    return policy!.id;
  });
}

async function edit(policyId: string, removed: string[], added: string[], now: Date) {
  await asSystem(() => db.update(dnsPolicies)
    .set({ pendingRemovals: pendingRemovalsAfterEdit({ removed, added, now }) })
    .where(eq(dnsPolicies.id, policyId)));
}

async function readRecord(policyId: string) {
  const [row] = await asSystem(() => db.select({ pendingRemovals: dnsPolicies.pendingRemovals })
    .from(dnsPolicies).where(eq(dnsPolicies.id, policyId)));
  return row!.pendingRemovals;
}

const T1 = new Date('2027-01-01T00:00:00.000Z');
const T2 = new Date('2027-01-02T00:00:00.000Z');

describe('dns_policies.pending_removals', () => {
  it('a new policy starts with an empty record', async () => {
    const policyId = await seedPolicy();
    expect(await readRecord(policyId)).toEqual([]);
  });

  it('an edit records each dropped domain once, and a re-added domain leaves the record', async () => {
    const policyId = await seedPolicy();
    await edit(policyId, ['a.example', 'b.example', 'a.example'], [], T1);
    expect(await readRecord(policyId)).toEqual([
      { domain: 'a.example', removedAt: T1.toISOString() },
      { domain: 'b.example', removedAt: T1.toISOString() },
    ]);

    await edit(policyId, [], ['a.example'], T2);
    expect(await readRecord(policyId)).toEqual([{ domain: 'b.example', removedAt: T1.toISOString() }]);
  });

  it('a sync clears only the entries it read; an entry recorded while it ran stays', async () => {
    const policyId = await seedPolicy();
    await edit(policyId, ['a.example', 'b.example'], [], T1);
    const read = parsePendingRemovals(await readRecord(policyId));

    // While the sync talks to the provider: b is dropped again (fresh
    // timestamp) and c is dropped for the first time.
    await edit(policyId, ['b.example', 'c.example'], [], T2);

    await asSystem(() => db.update(dnsPolicies)
      .set({ pendingRemovals: pendingRemovalsAfterSync(read) })
      .where(eq(dnsPolicies.id, policyId)));

    expect(await readRecord(policyId)).toEqual([
      { domain: 'b.example', removedAt: T2.toISOString() },
      { domain: 'c.example', removedAt: T2.toISOString() },
    ]);
  });

  it('the column refuses a non-array value', async () => {
    const policyId = await seedPolicy();
    await expect(asSystem(() => db.update(dnsPolicies)
      .set({ pendingRemovals: {} as never })
      .where(eq(dnsPolicies.id, policyId)))).rejects.toThrow();
  });
});
