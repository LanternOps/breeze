/**
 * GET /network/assets/summary (#15701) on a real database: each number is the total of the list its tile opens, and
 * the callers R1 to R7 get the numbers, sites, profiles and networks of what they see.
 */
import './setup';
import { beforeEach, describe, expect, it } from 'vitest';
import { eq, inArray } from 'drizzle-orm';
import {
  SNMP_ATTENTION_STATES,
  type FilterCondition,
  type NetworkAssetSummary,
} from '@breeze/shared';
import { withSystemDbAccessContext } from '../../db';
import { discoveredAssets, discoveryJobs, discoveryProfiles, networkMonitors, partnerUsers, snmpDevices, users } from '../../db/schema';
import { runNetworkAssetSummary } from '../../services/networkAssetList/summary';
import { clearPermissionCache } from '../../services/permissions';
import type { IntegrationTestClient } from './db-utils';
import { callersFixture, limitToSites, listOf, networkAssetsApp, type AssetQuery } from './networkAssetListFixtures';
import { getTestDb } from './setup';

const askSummary = (client: IntegrationTestClient, query: Record<string, string> = {}): Promise<Response> =>
  client.get(`/network/assets/summary?${new URLSearchParams(query)}`);

async function summaryOf(client: IntegrationTestClient, query: Record<string, string> = {}): Promise<NetworkAssetSummary> {
  const res = await askSummary(client, query);
  const body = await res.json();
  expect(res.status, JSON.stringify(body)).toBe(200);
  expect(Object.keys(body)).toEqual(['data']);
  return body.data;
}

async function denied(client: IntegrationTestClient, query: Record<string, string>, status: number, error: string) {
  const res = await askSummary(client, query);
  expect(res.status).toBe(status);
  expect(await res.json()).toEqual({ error });
}

const ZERO: NetworkAssetSummary = {
  total: 0, approval: { pending: 0, approved: 0, dismissed: 0 }, pendingByType: [],
  monitoring: { configured: 0, active: 0, paused: 0, attention: 0 }, sites: [], profiles: [], networks: [],
};

/**
 * `callersFixture`, and on each site: a profile named "Nightly" with a range of its own and one that every site has;
 * assets of every approval, monitoring and collection, some of them found by the profile.
 */
async function fleetFixture(options: Parameters<typeof callersFixture>[0]) {
  const f = await callersFixture(options);
  const db = getTestDb();
  const places = [[f.a, f.a1], [f.a, f.a2], [f.b, f.b1], [f.b, f.b2], [f.c, f.c1]] as const;
  const profiles: Record<string, string> = {};
  const polled = new Date('2026-12-01T00:00:00Z');
  const enrollments = [
    null,
    { isActive: true, lastPolled: polled, lastStatus: 'online' }, { isActive: true, lastPolled: polled, lastStatus: 'offline' },
    { isActive: true, lastPolled: null, lastStatus: 'no_agent_in_site' }, { isActive: true, lastPolled: null, lastStatus: 'no_template' },
    { isActive: true, lastPolled: polled, lastStatus: 'warning' }, { isActive: true, lastPolled: null, lastStatus: null },
    { isActive: false, lastPolled: polled, lastStatus: 'offline' },
  ];
  for (const [place, [{ id: orgId }, { id: siteId }]] of places.entries()) {
    const [profile] = await db.insert(discoveryProfiles)
      .values({ orgId, siteId, name: 'Nightly', subnets: [`10.60.${place}.7/24`, '10.99.0.0/16', 'office'] }).returning();
    profiles[siteId] = profile!.id;
    const [job] = await db.insert(discoveryJobs).values({ orgId, siteId, profileId: profile!.id }).returning();
    // A different number on each site, so that a wrong scope gives a wrong sum.
    const assets = await db.insert(discoveredAssets).values(Array.from({ length: 9 + place * 3 }, (_, i) => ({
      orgId, siteId, label: `more ${place}-${i}`, ipAddress: `10.60.${place}.${i + 1}`,
      assetType: (['nas', 'printer', 'unknown'] as const)[i % 3]!,
      approvalStatus: (['pending', 'approved', 'pending', 'dismissed', 'approved'] as const)[i % 5]!,
      lastJobId: i % 4 === 0 ? null : job!.id,
    }))).returning();
    for (const [i, asset] of assets.entries()) {
      const enrollment = enrollments[i % enrollments.length];
      if (enrollment) await db.insert(snmpDevices).values({ orgId, assetId: asset.id, name: 'x', ipAddress: '10.0.0.1', snmpVersion: 'v2c', ...enrollment });
      // One with several checks, one with a paused one, one with a retired one.
      const checks = i === 0 ? [{}, {}, { isActive: false }] : i === 8 ? [{ isActive: false }] : i === 7 ? [{ retiredAt: polled }] : [];
      if (checks.length > 0) {
        await db.insert(networkMonitors).values(checks.map((over) => ({
          orgId, siteId, assetId: asset.id, name: 'x', monitorType: 'icmp_ping' as const, target: 'x', ...over,
        })));
      }
    }
  }
  return { ...f, profileOf: (site: { id: string }) => profiles[site.id]! };
}

const asked = (...conditions: FilterCondition[]) => ({ filter: JSON.stringify({ operator: 'AND', conditions }) });
const is = (field: string, value: string): FilterCondition => ({ field, operator: 'equals', value });

/** Calls the list with the filter of each tile, profile and site and compares its total. Gives the summary back. */
async function eachNumberIsItsList(client: IntegrationTestClient, query: Record<string, string> = {}) {
  const summary = await summaryOf(client, query);
  const total = async (what: AssetQuery) => {
    const answer = await listOf(client, { ...query, ...what, limit: 200 });
    expect(answer.data).toHaveLength(answer.total!);
    return answer.total;
  };
  const { approval, monitoring } = summary;
  expect(await total({}), 'total').toBe(summary.total);
  for (const state of ['pending', 'approved', 'dismissed'] as const) {
    expect(await total(asked(is('approval', state))), state).toBe(approval[state]);
  }
  for (const { type, count } of summary.pendingByType) {
    expect(await total(asked(is('approval', 'pending'), is('type', type))), `pending ${type}`).toBe(count);
  }
  // No type that waits is left out.
  expect(summary.pendingByType.reduce((sum, { count }) => sum + count, 0)).toBe(approval.pending);
  expect(await total({ monitored: true }), 'configured').toBe(monitoring.configured);
  expect(await total(asked({ field: 'monitoring', operator: 'in', value: ['active', 'paused'] })), 'configured').toBe(monitoring.configured);
  expect(await total(asked(is('monitoring', 'active'))), 'active').toBe(monitoring.active);
  expect(await total(asked(is('monitoring', 'paused'))), 'paused').toBe(monitoring.paused);
  const attention = asked({ field: 'collection', operator: 'in', value: [...SNMP_ATTENTION_STATES] });
  expect(await total(attention), 'attention').toBe(monitoring.attention);
  expect(await total({ ...attention, monitored: true }), 'attention, monitored').toBe(monitoring.attention);
  for (const profile of summary.profiles) {
    expect(await total(asked(is('profile', profile.id))), profile.name).toBe(profile.count);
  }
  return summary;
}

/** The sites and networks of a summary, each with its organization. */
const placesOf = (s: NetworkAssetSummary) => ({
  sites: s.sites.map((site) => `${site.orgName}/${site.name}`),
  networks: s.networks.map((network) => `${network.orgName} ${network.cidr}`),
});

describe('GET /network/assets/summary', () => {
  let f: Awaited<ReturnType<typeof fleetFixture>>;
  beforeEach(async () => { f = await fleetFixture({ scope: 'partner' }); });

  it('each number equals the total of its list: all organizations, one, one site', async () => {
    const all = await eachNumberIsItsList(f.client);
    // 9, 12, 15 and 18 of this fixture and two on each of the four sites.
    expect(all.total).toBe(62);
    for (const count of [...Object.values(all.approval), ...Object.values(all.monitoring)]) expect(count).toBeGreaterThan(0);
    expect(all.pendingByType.map(({ type }) => type)).toEqual(['printer', 'switch', 'nas', 'unknown']);
    expect(all.profiles).toHaveLength(4);

    expect((await eachNumberIsItsList(f.client, { orgId: f.b.id })).total).toBe(37);
    expect((await eachNumberIsItsList(f.client, { siteId: f.b1.id })).total).toBe(17);
    expect((await eachNumberIsItsList(f.client, { orgId: f.a.id, siteId: f.b1.id })).total).toBe(0);
  });

  it('counts an asset with two enrollments and three checks once', async () => {
    const before = await summaryOf(f.client, { siteId: f.a1.id });
    const place = { orgId: f.a.id, siteId: f.a1.id };
    const [profile] = await getTestDb().insert(discoveryProfiles).values({ ...place, name: 'One', subnets: [] }).returning();
    const [job] = await getTestDb().insert(discoveryJobs).values({ ...place, profileId: profile!.id }).returning();
    const [asset] = await getTestDb().insert(discoveredAssets).values({
      ...place, label: 'twice', ipAddress: '10.60.0.200', assetType: 'camera', approvalStatus: 'pending', lastJobId: job!.id,
    }).returning();
    const enrollment = { orgId: f.a.id, assetId: asset!.id, name: 'x', ipAddress: '10.0.0.1', snmpVersion: 'v2c' as const };
    await getTestDb().insert(snmpDevices).values([
      // The active one counts: it fails, so the asset needs attention.
      { ...enrollment, isActive: true, lastPolled: new Date('2026-12-01T00:00:00Z'), lastStatus: 'offline' },
      { ...enrollment, isActive: false, lastPolled: new Date('2026-12-01T00:00:00Z'), lastStatus: 'online' },
    ]);
    await getTestDb().insert(networkMonitors).values([true, true, false].map((isActive) => ({
      ...place, assetId: asset!.id, name: 'x', monitorType: 'icmp_ping' as const, target: 'x', isActive,
    })));
    const after = await eachNumberIsItsList(f.client, { siteId: f.a1.id });
    expect(after.total).toBe(before.total + 1);
    expect(after.approval).toEqual({ ...before.approval, pending: before.approval.pending + 1 });
    expect(after.pendingByType.find(({ type }) => type === 'camera')).toEqual({ type: 'camera', count: 1 });
    expect(after.monitoring).toEqual({
      ...before.monitoring, configured: before.monitoring.configured + 1, active: before.monitoring.active + 1, attention: before.monitoring.attention + 1,
    });
    expect(after.profiles.find(({ id }) => id === profile!.id)).toMatchObject({ name: 'One', count: 1 });
  });

  it('names the organization of each site, profile and network, in natural order', async () => {
    const s = await summaryOf(f.client);
    expect(placesOf(s)).toEqual({
      sites: ['A/A2', `A/${f.a1.name}`, 'B/B1', 'B/B2'].sort(),
      // One entry for the range that two profiles of an organization have; one in each organization.
      networks: ['A 10.60.0.0/24', 'A 10.60.1.0/24', 'A 10.99.0.0/16', 'B 10.60.2.0/24', 'B 10.60.3.0/24', 'B 10.99.0.0/16'],
    });
    expect(s.sites.find(({ name }) => name === 'B2')).toEqual({ id: f.b2.id, orgId: f.b.id, name: 'B2', orgName: 'B' });
    expect(s.networks[3]).toEqual({ cidr: '10.60.2.0/24', orgId: f.b.id, orgName: 'B' });
    // Profiles of one name are several, each with its organization.
    expect(s.profiles.every(({ name }) => name === 'Nightly')).toBe(true);
    expect(s.profiles.map(({ id, orgId }) => `${orgId} ${id}`).sort()).toEqual([
      `${f.a.id} ${f.profileOf(f.a1)}`, `${f.a.id} ${f.profileOf(f.a2)}`, `${f.b.id} ${f.profileOf(f.b1)}`, `${f.b.id} ${f.profileOf(f.b2)}`,
    ].sort());
  });

  it('a site narrows everything but the sites', async () => {
    const all = await summaryOf(f.client);
    const one = await summaryOf(f.client, { siteId: f.b1.id });
    expect(one.sites).toEqual(all.sites);
    expect(one.profiles.map(({ id }) => id)).toEqual([f.profileOf(f.b1)]);
    expect(placesOf(one).networks).toEqual(['B 10.60.2.0/24', 'B 10.99.0.0/16']);
    expect(one.total).toBeLessThan(all.total);
  });

  it('a profile narrows the networks only', async () => {
    const all = await summaryOf(f.client);
    const { networks, ...rest } = await summaryOf(f.client, { profileId: f.profileOf(f.a2) });
    expect(rest).toEqual({ ...all, networks: undefined });
    expect(networks.map(({ cidr }) => cidr)).toEqual(['10.60.1.0/24', '10.99.0.0/16']);
    // One of another site, and one that is gone.
    expect((await summaryOf(f.client, { siteId: f.b1.id, profileId: f.profileOf(f.a2) })).networks).toEqual([]);
    expect((await summaryOf(f.client, { profileId: '00000000-0000-4000-8000-000000000000' })).networks).toEqual([]);
  });

  it('offers a site only while it holds an asset, and a profile only while it found one', async () => {
    const db = getTestDb();
    const gone = db.select({ id: discoveredAssets.id }).from(discoveredAssets).where(eq(discoveredAssets.siteId, f.a2.id));
    await db.delete(snmpDevices).where(inArray(snmpDevices.assetId, gone));
    await db.delete(networkMonitors).where(inArray(networkMonitors.assetId, gone));
    await db.delete(discoveredAssets).where(eq(discoveredAssets.siteId, f.a2.id));
    const s = await summaryOf(f.client, { orgId: f.a.id });
    expect(s.sites.map(({ id }) => id)).toEqual([f.a1.id]);
    expect(s.profiles.map(({ id }) => id)).toEqual([f.profileOf(f.a1)]);
    expect(placesOf(s).networks).toEqual(['A 10.60.0.0/24', 'A 10.99.0.0/16']);
  });

  it('holds the scope by its own condition, where row security shows everything', async () => {
    const s = await withSystemDbAccessContext(() => runNetworkAssetSummary({
      scope: { orgCondition: (column) => inArray(column, [f.a.id, f.b.id]), orgId: null, siteId: null, allowedSiteIds: [f.a2.id, f.b1.id, f.c1.id] },
      profileId: null,
    }));
    expect(s.total).toBe(14 + 17);
    expect(placesOf(s)).toEqual({
      sites: ['A/A2', 'B/B1'], networks: ['A 10.60.1.0/24', 'A 10.99.0.0/16', 'B 10.60.2.0/24', 'B 10.99.0.0/16'],
    });
    expect(s.profiles.map(({ id }) => id).sort()).toEqual([f.profileOf(f.a2), f.profileOf(f.b1)].sort());
  });

  it('R1: is refused another partner\'s organization and has nothing of it', async () => {
    await denied(f.client, { orgId: f.c.id }, 403, 'Access to this organization denied');
    const s = await summaryOf(f.client);
    expect(JSON.stringify(s)).not.toContain(f.c.id);
    const theirs = await summaryOf(f.client, { siteId: f.c1.id, profileId: f.profileOf(f.c1) });
    expect(theirs).toEqual({ ...ZERO, sites: s.sites });
    // Control: the other partner has them.
    const other = await eachNumberIsItsList(f.other);
    expect(other.total).toBe(23);
    expect(other.sites.map(({ id }) => id)).toEqual([f.c1.id]);
    expect(other.networks.map(({ cidr }) => cidr)).toEqual(['10.60.4.0/24', '10.99.0.0/16']);
  });

  it('R2: with some organizations has the numbers of those only', async () => {
    await getTestDb().update(partnerUsers).set({ orgAccess: 'selected', orgIds: [f.a.id] })
      .where(eq(partnerUsers.userId, f.client.env.user.id));
    await clearPermissionCache(f.client.env.user.id);
    const s = await eachNumberIsItsList(f.client);
    expect(s.total).toBe(25);
    expect(s.sites.map(({ orgId }) => orgId)).toEqual([f.a.id, f.a.id]);
    expect(s.profiles.map(({ orgId }) => orgId)).toEqual([f.a.id, f.a.id]);
    expect(placesOf(s).networks).toEqual(['A 10.60.0.0/24', 'A 10.60.1.0/24', 'A 10.99.0.0/16']);
    await denied(f.client, { orgId: f.b.id }, 403, 'Access to this organization denied');
    expect(await summaryOf(f.client, { siteId: f.b1.id, profileId: f.profileOf(f.b1) })).toEqual({ ...ZERO, sites: s.sites });
  });
});

describe('GET /network/assets/summary: other callers', () => {
  it('R1: an organization user has that organization and is refused another one', async () => {
    const f = await fleetFixture({ scope: 'organization' });
    const s = await eachNumberIsItsList(f.client);
    expect(s.total).toBe(25);
    expect(JSON.stringify(s)).not.toContain(f.b.id);
    await denied(f.client, { orgId: f.b.id }, 403, 'Access to this organization denied');
  });

  it('R3 and R4: limited to one site, then to none', async () => {
    const f = await fleetFixture({ scope: 'organization' });
    await limitToSites(f.client, [f.a1.id]);
    for (const query of [{}, { siteId: f.a1.id }]) {
      const s = await eachNumberIsItsList(f.client, query as Record<string, string>);
      expect(s.total).toBe(11);
      expect(s.sites.map(({ id }) => id)).toEqual([f.a1.id]);
      expect(s.profiles.map(({ id }) => id)).toEqual([f.profileOf(f.a1)]);
      expect(placesOf(s).networks).toEqual(['A 10.60.0.0/24', 'A 10.99.0.0/16']);
    }
    await denied(f.client, { siteId: f.a2.id }, 403, 'Access to this site denied');
    expect((await summaryOf(f.client, { profileId: f.profileOf(f.a2) })).networks).toEqual([]);

    await limitToSites(f.client, []);
    expect(await summaryOf(f.client)).toEqual(ZERO);
    expect(await summaryOf(f.client, { profileId: f.profileOf(f.a1) })).toEqual(ZERO);
  });

  it('R5: a role without devices:read is refused', async () => {
    const { client } = await callersFixture({ scope: 'organization', rolePermissions: [{ resource: 'organizations', action: 'read' }] });
    expect((await askSummary(client)).status).toBe(403);
  });

  it('R6: only an API key is no session', async () => {
    const res = await networkAssetsApp.request('/network/assets/summary', { headers: { 'X-API-Key': 'brz_no_session' } });
    expect(res.status).toBe(401);
  });

  it('R7: a system caller must name an organization and then has that one', async () => {
    const f = await fleetFixture({ scope: 'system' });
    await getTestDb().update(users).set({ isPlatformAdmin: true }).where(eq(users.id, f.client.env.user.id));
    await clearPermissionCache(f.client.env.user.id);
    await denied(f.client, {}, 400, 'orgId is required for system scope');
    const s = await eachNumberIsItsList(f.client, { orgId: f.a.id });
    expect(s.total).toBe(25);
    expect(s.sites.map(({ orgId, orgName }) => [orgId, orgName])).toEqual([[f.a.id, 'A'], [f.a.id, 'A']]);
  });
});
