/**
 * A scan that has no value for a name, manufacturer or model keeps the stored
 * one, as long as the address still belongs to the same device (#15530).
 */
import '../__tests__/integration/setup';
import { describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { getTestDb } from '../__tests__/integration/setup';
import { createTopologyTenant, orgContext } from '../__tests__/integration/topology-fixtures';
import { withDbAccessContext } from '../db';
import { discoveredAssets, discoveryJobs, discoveryProfiles } from '../db/schema';
import { processResults } from './discoveryWorker';

const IP = '192.0.2.30';
// Locally administered: no vendor is known for them.
const MAC = '02:00:00:00:03:0a';
const OTHER_MAC = '02:00:00:00:03:0b';
const STORED = { hostname: 'front-desk', manufacturer: 'Acme', model: 'P100' };
const NONE = { hostname: null, manufacturer: null, model: null };

type Tenant = Awaited<ReturnType<typeof createTopologyTenant>>;

async function seed(t: Tenant, values: { macAddress?: string | null; source?: 'scan' | 'manual' } = {}) {
  await getTestDb().insert(discoveredAssets).values({
    orgId: t.orgId, siteId: t.siteId, ipAddress: IP, macAddress: MAC, source: 'scan', ...STORED, ...values,
  } as typeof discoveredAssets.$inferInsert);
}

async function scan(t: Tenant, host: { mac?: string; hostname?: string; manufacturer?: string; model?: string }) {
  const scope = { orgId: t.orgId, siteId: t.siteId };
  const [profile] = await getTestDb().insert(discoveryProfiles).values({ ...scope, name: 'identity scan' }).returning();
  const [job] = await getTestDb().insert(discoveryJobs).values({ ...scope, profileId: profile!.id }).returning();
  await withDbAccessContext(orgContext(t.orgId), () => processResults({
    type: 'process-results', jobId: job!.id, profileId: profile!.id, ...scope,
    hosts: [{ ip: IP, assetType: 'unknown', methods: ['arp'], ...host }],
    hostsScanned: 1, hostsDiscovered: 1,
  }));
  const [asset] = await getTestDb().select().from(discoveredAssets).where(eq(discoveredAssets.orgId, t.orgId));
  expect(asset!.lastJobId).toBe(job!.id);
  return asset!;
}

describe('a scan without a value for name, manufacturer and model', () => {
  it('keeps the stored ones for the same device', async () => {
    const t = await createTopologyTenant();
    await seed(t);
    expect(await scan(t, { mac: MAC })).toMatchObject(STORED);
  });

  it('knows the same MAC in another spelling', async () => {
    const t = await createTopologyTenant();
    await seed(t, { macAddress: MAC.toUpperCase().replace(/:/g, '-') });
    expect(await scan(t, { mac: MAC })).toMatchObject(STORED);
  });

  it('keeps them when the scan sees no MAC, as behind a router', async () => {
    const t = await createTopologyTenant();
    await seed(t, { macAddress: null });
    expect(await scan(t, {})).toMatchObject(STORED);
  });

  it('drops them when another device has the address', async () => {
    const t = await createTopologyTenant();
    await seed(t);
    expect(await scan(t, { mac: OTHER_MAC })).toMatchObject({ ...NONE, macAddress: OTHER_MAC });
  });

  it('drops them for another device also after a scan without a MAC in between', async () => {
    const t = await createTopologyTenant();
    await seed(t);
    expect(await scan(t, {})).toMatchObject(STORED);
    expect(await scan(t, { mac: OTHER_MAC })).toMatchObject(NONE);
  });

  it('never touches an asset that was added by hand', async () => {
    const t = await createTopologyTenant();
    await seed(t, { source: 'manual' });
    expect(await scan(t, { mac: OTHER_MAC, hostname: 'scan-name' })).toMatchObject(STORED);
  });
});

describe('a scan with a value', () => {
  it('replaces it, and keeps what the scan does not say', async () => {
    const t = await createTopologyTenant();
    await seed(t);
    expect(await scan(t, { mac: MAC, hostname: 'reception' })).toMatchObject({ ...STORED, hostname: 'reception' });
  });

  it('writes the new name of another device, and nothing of the old one', async () => {
    const t = await createTopologyTenant();
    await seed(t);
    expect(await scan(t, { mac: OTHER_MAC, hostname: 'printer-2' })).toMatchObject({ ...NONE, hostname: 'printer-2' });
  });
});
