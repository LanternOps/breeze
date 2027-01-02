/**
 * GET /network/assets (#15699) through the real auth middleware, permission resolver and request db context: one page
 * of network assets with its total. The orders and the search have their own suite, `networkAssetOrder`.
 */
import './setup';
import { beforeEach, describe, expect, it } from 'vitest';
import { eq, inArray, sql } from 'drizzle-orm';
import { networkAssetListQuerySchema, snmpCollectionState } from '@breeze/shared';
import { withSystemDbAccessContext } from '../../db';
import {
  devices,
  discoveredAssets,
  discoveryJobs,
  discoveryProfiles,
  networkMonitors,
  snmpDevices,
} from '../../db/schema';
import { runNetworkAssetList } from '../../services/networkAssetList/run';
import { ASSET_SNMP_ALIAS, collectionStateSql } from '../../services/networkAssetList/assetBase';
import { createDevice, createSite, type IntegrationTestClient } from './db-utils';
import { allPages, ask, callersFixture, describeNetworkAssetCallers, listOf } from './networkAssetListFixtures';
import { getTestDb } from './setup';

let ipSeq = 0;
type AssetValues = Partial<typeof discoveredAssets.$inferInsert>;

async function seedAsset(orgId: string, siteId: string, values: AssetValues = {}): Promise<string> {
  ipSeq += 1;
  const [asset] = await getTestDb().insert(discoveredAssets).values({
    orgId, siteId, ipAddress: `10.50.${Math.floor(ipSeq / 250)}.${(ipSeq % 250) + 1}`, ...values,
  }).returning({ id: discoveredAssets.id });
  return asset!.id;
}

const seedSnmp = async (orgId: string, assetId: string, values: Partial<typeof snmpDevices.$inferInsert> = {}) => {
  const [row] = await getTestDb().insert(snmpDevices).values({
    orgId, assetId, name: 'enrollment', ipAddress: '10.50.0.1', snmpVersion: 'v2c', ...values,
  }).returning({ id: snmpDevices.id });
  return row!.id;
};

const seedCheck = (orgId: string, siteId: string, assetId: string, values: Partial<typeof networkMonitors.$inferInsert> = {}) =>
  getTestDb().insert(networkMonitors).values({
    orgId, siteId, assetId, name: 'check', monitorType: 'icmp_ping', target: '10.50.0.1', ...values,
  });

describeNetworkAssetCallers('no search, default order', {});
describeNetworkAssetCallers('sorted by name', { sortBy: 'name', sortDir: 'asc' });

describe('GET /network/assets', () => {
  let client: IntegrationTestClient;
  let orgId: string;
  let siteId: string;
  let f: Awaited<ReturnType<typeof callersFixture>>;
  beforeEach(async () => {
    f = await callersFixture({ scope: 'partner' });
    client = f.client;
    orgId = f.a.id;
    // A site of its own: the fixture's assets stay out of the way.
    siteId = (await createSite({ orgId, name: 'Lab' })).id;
  });
  const one = async (id: string) => {
    const { data, total } = await listOf(client, { siteId });
    expect(total).toBe(data.length);
    return data.filter((row) => row.id === id);
  };

  it('names the organization and the site of each row', async () => {
    const { data } = await listOf(client);
    expect(new Set(data.map((row) => `${row.orgName}/${row.siteName}/${row.name.slice(0, 2)}`)))
      .toEqual(new Set([`A/${f.a1.name}/A1`, 'A/A2/A2', 'B/B1/B1', 'B/B2/B2']));
    expect(data.every((row) => row.orgId === (row.orgName === 'A' ? f.a.id : f.b.id))).toBe(true);
  });

  it('holds the scope by its own condition, where row security shows everything', async () => {
    const query = networkAssetListQuerySchema.parse({ monitored: 'true' });
    for (const id of [f.a1.id, f.a2.id, f.b1.id, f.c1.id]) {
      const [asset] = await getTestDb().select().from(discoveredAssets).where(eq(discoveredAssets.siteId, id)).limit(1);
      await seedSnmp(asset!.orgId, asset!.id);
    }
    const answer = await withSystemDbAccessContext(() => runNetworkAssetList({
      scope: {
        orgCondition: (column) => inArray(column, [f.a.id, f.b.id]), orgId: null, siteId: null, allowedSiteIds: [f.a1.id, f.b1.id],
      },
      query,
    }));
    expect(answer.data.map((row) => row.siteName).sort()).toEqual([f.a1.name, 'B1'].sort());
    expect(answer.total).toBe(2);
  });

  it.each([
    ['lastSeen', 'asc'], ['lastSeen', 'desc'], ['name', 'asc'], ['name', 'desc'],
  ])('%s %s: every row once over all pages, ties by id', async (sortBy, sortDir) => {
    const seen = new Date('2026-12-01T10:00:00Z');
    const ids: string[] = [];
    for (let i = 0; i < 23; i++) ids.push(await seedAsset(orgId, siteId, { label: 'Same', lastSeenAt: seen }));
    const { rows, total } = await allPages(client, { siteId, sortBy, sortDir });
    expect(total).toBe(23);
    const expected = ids.sort();
    expect(rows.map((row) => row.id)).toEqual(sortDir === 'asc' ? expected : expected.reverse());
  });

  it('orders by last seen, an asset never seen by its first sighting', async () => {
    const at = (day: number) => new Date(Date.UTC(2026, 11, day));
    await seedAsset(orgId, siteId, { label: 'old', firstSeenAt: at(1), lastSeenAt: at(2) });
    await seedAsset(orgId, siteId, { label: 'never', firstSeenAt: at(5), lastSeenAt: null });
    await seedAsset(orgId, siteId, { label: 'new', firstSeenAt: at(1), lastSeenAt: at(9) });
    const { data } = await listOf(client, { siteId });
    expect(data.map((row) => row.name)).toEqual(['new', 'never', 'old']);
    expect(data[1]!.facts).toMatchObject({ firstSeenAt: at(5).toISOString(), lastSeenAt: null });
    expect((await listOf(client, { siteId, sortDir: 'asc' })).data.map((row) => row.name)).toEqual(['old', 'never', 'new']);
  });

  it('names an asset by label, host name, address, then id, and sorts names naturally', async () => {
    await seedAsset(orgId, siteId, { label: 'sw-10', hostname: 'x' });
    await seedAsset(orgId, siteId, { label: '  ', hostname: 'SW-2' });
    await seedAsset(orgId, siteId, { label: '', hostname: '', ipAddress: '10.9.9.9' });
    const bare = await seedAsset(orgId, siteId, { ipAddress: null, source: 'manual', url: 'https://status.example.com' });
    const { data } = await listOf(client, { siteId, sortBy: 'name', sortDir: 'asc' });
    expect(new Set(data.map((row) => row.name))).toEqual(new Set(['sw-10', 'SW-2', '10.9.9.9', bare]));
    expect(data.map((row) => row.name).filter((name) => /^sw/i.test(name))).toEqual(['SW-2', 'sw-10']);
    expect(data.find((row) => row.id === bare)!.ipAddress).toBeNull();
  });

  describe('one row for each asset', () => {
    const older = new Date('2026-11-01T00:00:00Z');
    const newer = new Date('2026-12-01T00:00:00Z');

    it('two enrollments: the active one before a newer one', async () => {
      const id = await seedAsset(orgId, siteId);
      await seedSnmp(orgId, id, { isActive: true, createdAt: older, snmpVersion: 'v3' });
      await seedSnmp(orgId, id, { isActive: false, createdAt: newer, snmpVersion: 'v1' });
      const rows = await one(id);
      expect(rows).toHaveLength(1);
      expect(rows[0]!.facts).toMatchObject({ monitoring: 'active', snmp: { version: 'v3', isActive: true } });
    });

    it('two enrollments: the newer before the older', async () => {
      const id = await seedAsset(orgId, siteId);
      await seedSnmp(orgId, id, { createdAt: newer, pollingInterval: 60 });
      await seedSnmp(orgId, id, { createdAt: older, pollingInterval: 900 });
      const rows = await one(id);
      expect(rows).toHaveLength(1);
      expect(rows[0]!.facts!.snmp!.intervalSeconds).toBe(60);
    });

    it('two enrollments of the same age: the higher id', async () => {
      const id = await seedAsset(orgId, siteId);
      const first = await seedSnmp(orgId, id, { createdAt: older, pollingInterval: 60 });
      const second = await seedSnmp(orgId, id, { createdAt: older, pollingInterval: 900 });
      const rows = await one(id);
      expect(rows).toHaveLength(1);
      expect(rows[0]!.facts!.snmp!.intervalSeconds).toBe(first > second ? 60 : 900);
    });

    it('three checks, one retired: counted once each, the retired one never', async () => {
      const id = await seedAsset(orgId, siteId);
      await seedCheck(orgId, siteId, id);
      await seedCheck(orgId, siteId, id, { isActive: false });
      await seedCheck(orgId, siteId, id, { retiredAt: new Date() });
      await seedSnmp(orgId, id);
      const rows = await one(id);
      expect(rows).toHaveLength(1);
      expect(rows[0]!.facts!.checks).toEqual({ total: 2, active: 1 });
    });

    it('only retired checks and no SNMP: not monitored', async () => {
      const id = await seedAsset(orgId, siteId);
      await seedCheck(orgId, siteId, id, { retiredAt: new Date() });
      const [row] = await one(id);
      expect(row!.facts).toMatchObject({ monitoring: 'none', collection: 'not_configured', snmp: null, checks: { total: 0, active: 0 } });
      expect((await listOf(client, { siteId, monitored: true })).data).toEqual([]);
    });
  });

  describe('collection and reachability mean the same rows', () => {
    it('two equal enrollments and a retired check: the higher id, and not the check', async () => {
      const id = await seedAsset(orgId, siteId);
      const createdAt = new Date('2026-12-01T00:00:00Z');
      const polled = new Date();
      // The lower id comes first in the table, so nothing but the rule picks the higher one.
      await seedSnmp(orgId, id, { id: '10000000-0000-4000-8000-000000000001', createdAt, lastStatus: 'offline', lastPolled: null });
      await seedSnmp(orgId, id, { id: 'f0000000-0000-4000-8000-000000000001', createdAt, lastStatus: 'online', lastPolled: polled });
      await seedCheck(orgId, siteId, id, { isActive: true, lastStatus: 'offline', lastChecked: polled, retiredAt: polled });
      const [row] = await one(id);
      expect(row!.facts).toMatchObject({
        collection: 'collecting',
        reachability: { state: 'responding', source: 'snmp', observedAt: polled.toISOString() },
        checks: { total: 0, active: 0 },
      });
    });

    it('an enrollment of another organization counts for neither', async () => {
      const id = await seedAsset(orgId, siteId);
      await seedSnmp(f.b.id, id, { lastStatus: 'online', lastPolled: new Date() });
      const [row] = await one(id);
      expect(row!.facts).toMatchObject({
        snmp: null, collection: 'not_configured', reachability: { state: 'unverified', source: null },
      });
    });
  });

  it('monitored=true: the active and the paused ones, in rows and total', async () => {
    const label = async (name: string) => seedAsset(orgId, siteId, { label: name });
    await seedSnmp(orgId, await label('snmp active'), { isActive: true });
    await seedSnmp(orgId, await label('snmp paused'), { isActive: false });
    await seedCheck(orgId, siteId, await label('check active'));
    await seedCheck(orgId, siteId, await label('check paused'), { isActive: false });
    const both = await label('snmp paused, check active');
    await seedSnmp(orgId, both, { isActive: false });
    await seedCheck(orgId, siteId, both);
    await label('nothing');

    const answer = await listOf(client, { siteId, monitored: true, sortBy: 'name', sortDir: 'asc' });
    expect(answer.data.map((row) => [row.name, row.facts!.monitoring])).toEqual([
      ['check active', 'active'], ['check paused', 'paused'], ['snmp active', 'active'], ['snmp paused', 'paused'],
      ['snmp paused, check active', 'active'],
    ]);
    expect(answer.total).toBe(5);
    expect((await listOf(client, { siteId, monitored: false })).total).toBe(6);
  });

  it('the collection rule in SQL is snmpCollectionState, for every input', async () => {
    const polls = [null, '2026-12-01T00:00:00Z'];
    const statuses = [
      null, '', 'online', 'offline', 'warning', 'asset_missing', 'asset_no_site', 'no_template', 'no_agent_in_site', 'something_new',
    ];
    const inputs = [true, false].flatMap((isActive) => polls.flatMap((lastPolledAt) => statuses.map((lastStatus) => ({ isActive, lastPolledAt, lastStatus }))));
    const alias = sql.raw(ASSET_SNMP_ALIAS);
    for (const input of [...inputs, null]) {
      const [row] = await getTestDb().execute<{ state: string }>(sql`
        SELECT ${collectionStateSql()} AS state FROM (SELECT
          ${input ? sql`gen_random_uuid()` : sql`NULL::uuid`} AS asset_id, ${input?.isActive ?? null}::boolean AS is_active,
          ${input?.lastPolledAt ?? null}::timestamp AS last_polled, ${input?.lastStatus ?? null}::varchar AS last_status) ${alias}`);
      expect(row!.state, JSON.stringify(input)).toBe(snmpCollectionState(input));
    }
  });

  it('carries the fields of the contract', async () => {
    const db = getTestDb();
    const device = await createDevice({ orgId, siteId, hostname: 'core-host' });
    const [profile] = await db.insert(discoveryProfiles).values({ orgId, siteId, name: 'Nightly' }).returning();
    const [job] = await db.insert(discoveryJobs).values({ orgId, siteId, profileId: profile!.id }).returning();
    const id = await seedAsset(orgId, siteId, {
      label: 'Core', hostname: 'core.example.com', ipAddress: '10.60.0.1', macAddress: '00:00:0c:11:22:33', assetType: 'switch',
      approvalStatus: 'approved', manufacturer: 'Cisco', model: 'C9300', tags: ['core', 'a, b'], linkedDeviceId: device.id,
      lastJobId: job!.id, firstSeenAt: new Date('2026-12-01T08:00:00Z'), lastSeenAt: new Date('2026-12-02T08:00:00.120Z'),
      openPorts: [{ port: 443, service: 'https' }],
    });
    await seedSnmp(orgId, id, { lastPolled: new Date('2026-12-02T09:00:00Z'), lastStatus: 'online', pollingInterval: 120 });
    const [row] = await one(id);
    expect(row).toEqual({
      id, name: 'Core', orgId, orgName: 'A', siteId, siteName: 'Lab', ipAddress: '10.60.0.1', manufacturer: 'Cisco', model: 'C9300',
      facts: {
        label: 'Core', hostname: 'core.example.com', macAddress: '00:00:0c:11:22:33', nicVendor: expect.stringMatching(/cisco/i),
        type: 'switch', approvalStatus: 'approved', linkedDevice: { id: device.id, name: 'core-host' },
        profile: { id: profile!.id, name: 'Nightly' }, tags: ['core', 'a, b'],
        webPages: { state: 'found', pages: [expect.objectContaining({ port: 443 })] },
        firstSeenAt: '2026-12-01T08:00:00.000Z', lastSeenAt: '2026-12-02T08:00:00.120Z',
        // The four fields of the contract: what the loader knows beyond them stays on the record page.
        reachability: {
          state: 'unverified', source: null, observedAt: null,
          lastKnown: { state: 'responding', source: 'snmp', observedAt: '2026-12-02T09:00:00.000Z' },
        },
        monitoring: 'active', collection: 'collecting',
        snmp: { version: 'v2c', intervalSeconds: 120, lastPolledAt: '2026-12-02T09:00:00.000Z', isActive: true },
        checks: { total: 0, active: 0 },
      },
    });
    await db.update(devices).set({ displayName: 'Shown name' }).where(eq(devices.id, device.id));
    expect((await one(id))[0]!.facts!.linkedDevice).toEqual({ id: device.id, name: 'Shown name' });
  });

  it('names a linked device and a profile only in the organization and site of the asset', async () => {
    const elsewhere = await createDevice({ orgId, siteId: f.a2.id });
    const [profile] = await getTestDb().insert(discoveryProfiles).values({ orgId, siteId: f.a2.id, name: 'Other site' }).returning();
    const [job] = await getTestDb().insert(discoveryJobs).values({ orgId, siteId: f.a2.id, profileId: profile!.id }).returning();
    const id = await seedAsset(orgId, siteId, { linkedDeviceId: elsewhere.id, lastJobId: job!.id });
    const rows = await one(id);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.facts).toMatchObject({ linkedDevice: null, profile: null });
  });

  it('leaves the total out with includeTotal=false', async () => {
    const answer = await listOf(client, { includeTotal: false });
    expect(answer.total).toBeNull();
    expect(answer.data).toHaveLength(8);
  });

  it('refuses a sort it does not know, by name', async () => {
    const res = await ask(client, { sortBy: 'colour' });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code: 'INVALID_LIST_QUERY', error: expect.stringContaining('"colour"') });
  });
});
