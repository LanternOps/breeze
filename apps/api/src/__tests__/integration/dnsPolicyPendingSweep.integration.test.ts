/**
 * A saved change of a DNS policy reaches the provider also when its job is gone:
 * the regular sync takes every policy that is still `pending`.
 * Real Postgres and a real queue; the provider is synthetic and records each call.
 */
import './setup';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq, sql } from 'drizzle-orm';

const provider = vi.hoisted(() => ({ calls: [] as string[], during: null as null | (() => Promise<void>) }));
vi.mock('../../services/dnsProviders', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/dnsProviders')>()),
  createDnsProvider: () => ({
    addBlocklistDomain: async (domain: string) => { provider.calls.push(`+${domain}`); await provider.during?.(); },
    removeBlocklistDomain: async (domain: string) => { provider.calls.push(`-${domain}`); },
  }),
}));

import { dnsFilterIntegrations, dnsPolicies } from '../../db/schema';
import { __testOnly, getDnsSyncQueue, POLICY_CHANGE_TOO_OLD, processPolicySync, shutdownDnsSyncJob } from '../../jobs/dnsSyncJob';
import { encryptSecret } from '../../services/secretCrypto';
import { closeRedis } from '../../services/redis';
import { createOrganization, createPartner } from './db-utils';
import { getTestDb } from './setup';

const MINUTE = 60_000;
const ago = (ms: number) => new Date(Date.now() - ms);

async function seedPolicy(options: { changedAgoMs: number; active?: boolean; lastSynced?: Date | null; domains?: Array<[string, Date]> }) {
  const partner = await createPartner();
  const org = await createOrganization({ partnerId: partner.id });
  const [integration] = await getTestDb().insert(dnsFilterIntegrations).values({
    orgId: org.id, name: 'DNS filter', provider: 'pihole', apiKey: encryptSecret('key')!, isActive: options.active ?? true,
    lastSync: new Date(), config: {},
  } as never).returning();
  const [policy] = await getTestDb().insert(dnsPolicies).values({
    orgId: org.id, integrationId: integration!.id, name: 'Blocklist', type: 'blocklist', syncStatus: 'pending',
    domains: (options.domains ?? [['bad.example', ago(options.changedAgoMs)]]).map(([domain, addedAt]) => ({ domain, addedAt: addedAt.toISOString() })),
    lastSynced: options.lastSynced ?? null, updatedAt: ago(options.changedAgoMs),
  } as never).returning();
  return policy!.id;
}
const read = async (id: string) => (await getTestDb().select().from(dnsPolicies).where(eq(dnsPolicies.id, id)))[0]!;
/** The queued pushes, worked off the way the worker does. */
async function drain(): Promise<string[]> {
  const jobs = await getDnsSyncQueue().getJobs(['waiting', 'delayed', 'prioritized']);
  const ids: string[] = [];
  for (const job of jobs) {
    if (job.data.type !== 'sync-policy') continue;
    ids.push(job.data.policyId);
    await processPolicySync(job.data);
    await job.remove();
  }
  return ids;
}

beforeEach(async () => {
  provider.calls.length = 0;
  provider.during = null;
  await getDnsSyncQueue().obliterate({ force: true });
});
afterAll(async () => {
  await getDnsSyncQueue().obliterate({ force: true });
  await shutdownDnsSyncJob();
  await closeRedis();
});

describe('policies that are still pending', () => {
  it('are sent by the regular sync, once, and only what the provider has not seen', async () => {
    const id = await seedPolicy({
      changedAgoMs: 5 * MINUTE, lastSynced: ago(60 * MINUTE),
      domains: [['old.example', ago(120 * MINUTE)], ['new.example', ago(5 * MINUTE)]],
    });
    await __testOnly.processSyncAll();
    await __testOnly.processSyncAll();
    expect(await drain()).toEqual([id]);
    expect(provider.calls).toEqual(['+new.example']);
    expect(await read(id)).toMatchObject({ syncStatus: 'synced', syncError: null });

    await __testOnly.processSyncAll();
    expect(await drain()).toEqual([]);
  });

  it('are left to their own job for the first two minutes', async () => {
    await seedPolicy({ changedAgoMs: MINUTE });
    await __testOnly.processSyncAll();
    expect(await drain()).toEqual([]);
  });

  it('are not sent after more than a day: the policy says so', async () => {
    const id = await seedPolicy({ changedAgoMs: 25 * 60 * MINUTE });
    await __testOnly.processSyncAll();
    expect(await drain()).toEqual([]);
    expect(provider.calls).toEqual([]);
    expect(await read(id)).toMatchObject({ syncStatus: 'error', syncError: POLICY_CHANGE_TOO_OLD });
  });

  it('are not sent after more than a day, however many there are', async () => {
    const id = await seedPolicy({ changedAgoMs: 48 * 60 * MINUTE });
    await getTestDb().execute(sql`
      INSERT INTO dns_policies (org_id, integration_id, name, type, domains, sync_status, updated_at)
      SELECT org_id, integration_id, 'copy ' || n, type, domains, 'pending', updated_at + n * interval '1 second'
        FROM dns_policies, generate_series(1, 600) AS n WHERE id = ${id}`);
    await __testOnly.processSyncAll();
    expect(await drain()).toEqual([]);
    await __testOnly.processSyncAll();
    expect(await getTestDb().$count(dnsPolicies, eq(dnsPolicies.syncStatus, 'error'))).toBe(601);
  });

  it('become synced, whatever their age, when the provider has everything already', async () => {
    const old = await seedPolicy({
      changedAgoMs: 40 * 24 * 60 * MINUTE, lastSynced: ago(41 * 24 * 60 * MINUTE), domains: [['old.example', ago(60 * 24 * 60 * MINUTE)]],
    });
    const empty = await seedPolicy({ changedAgoMs: 40 * 24 * 60 * MINUTE, domains: [] });
    const recent = await seedPolicy({ changedAgoMs: 5 * MINUTE, lastSynced: ago(60 * MINUTE), domains: [['old.example', ago(120 * MINUTE)]] });
    const removal = await seedPolicy({ changedAgoMs: 25 * 60 * MINUTE, lastSynced: ago(26 * 60 * MINUTE), domains: [] });
    await getTestDb().update(dnsPolicies).set({ pendingRemovals: [{ domain: 'gone.example', removedAt: ago(25 * 60 * MINUTE).toISOString() }] } as never)
      .where(eq(dnsPolicies.id, removal));
    await __testOnly.processSyncAll();
    await drain();
    expect(provider.calls).toEqual([]);
    for (const id of [old, empty, recent]) expect(await read(id)).toMatchObject({ syncStatus: 'synced', syncError: null });
    expect(await read(removal)).toMatchObject({ syncStatus: 'error', syncError: POLICY_CHANGE_TOO_OLD });
  });

  it('stay as they are while the connection is switched off', async () => {
    const [recent, old] = [await seedPolicy({ changedAgoMs: 5 * MINUTE, active: false }), await seedPolicy({ changedAgoMs: 48 * 60 * MINUTE, active: false })];
    await __testOnly.processSyncAll();
    expect(await drain()).toEqual([]);
    for (const id of [recent, old]) expect(await read(id)).toMatchObject({ syncStatus: 'pending', syncError: null });
  });

  /** An edit whose time was taken just before the run began, and that commits during it. */
  const saveSecondDomain = async (id: string) => {
    provider.during = null;
    const policy = await read(id);
    await getTestDb().update(dnsPolicies).set({
      domains: [...policy.domains, { domain: 'second.example', addedAt: ago(1_000).toISOString() }],
      syncStatus: 'pending', updatedAt: ago(1_000),
    }).where(eq(dnsPolicies.id, id));
  };

  it('a change that is saved while an older one fails stays pending, not in error', async () => {
    const id = await seedPolicy({ changedAgoMs: 5 * MINUTE });
    provider.during = async () => {
      await saveSecondDomain(id);
      throw new Error('provider is away');
    };
    await expect(processPolicySync({ type: 'sync-policy', policyId: id, operations: { add: ['bad.example'] } })).rejects.toThrow();
    expect(await read(id)).toMatchObject({ syncStatus: 'pending', syncError: null });
    // Without an edit the failure is shown.
    provider.during = async () => { throw new Error('provider is away'); };
    await expect(processPolicySync({ type: 'sync-policy', policyId: id, operations: { add: [] } })).rejects.toThrow();
    expect(await read(id)).toMatchObject({ syncStatus: 'error' });
  });

  it('a change that is saved while an older one is being sent stays pending and is sent next', async () => {
    const id = await seedPolicy({ changedAgoMs: 5 * MINUTE });
    provider.during = () => saveSecondDomain(id);
    await processPolicySync({ type: 'sync-policy', policyId: id, operations: { add: ['bad.example'] } });
    expect(await read(id)).toMatchObject({ syncStatus: 'pending' });

    await getTestDb().update(dnsPolicies).set({ updatedAt: ago(3 * MINUTE) }).where(eq(dnsPolicies.id, id));
    await __testOnly.processSyncAll();
    expect(await drain()).toEqual([id]);
    // The first domain goes a second time, which the provider does not mind.
    expect(provider.calls).toEqual(['+bad.example', '+bad.example', '+second.example']);
    expect(await read(id)).toMatchObject({ syncStatus: 'synced' });
  });
});

it('the push runs twice: the provider hears of the change once', async () => {
  const id = await seedPolicy({ changedAgoMs: 5 * MINUTE });
  await processPolicySync({ type: 'sync-policy', policyId: id, operations: { add: [] } });
  await processPolicySync({ type: 'sync-policy', policyId: id, operations: { add: [] } });
  expect(provider.calls).toEqual(['+bad.example']);
});
