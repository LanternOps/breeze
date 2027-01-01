/**
 * GET /network/assets (#15701): every field of the filter on a real database, in rows and total, and "outside the
 * scanned networks". The callers R1 to R7 are asked again with a filter that every asset fits, and with one that names
 * what they may not see.
 */
import './setup';
import { randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import { eq, inArray } from 'drizzle-orm';
import { networkAssetListQuerySchema, type FilterCondition, type FilterConditionGroup, type FilterOperator, type FilterValue } from '@breeze/shared';
import { withSystemDbAccessContext } from '../../db';
import { discoveredAssets, discoveryJobs, discoveryProfiles, networkMonitors, partnerUsers, snmpDevices } from '../../db/schema';
import { runNetworkAssetList } from '../../services/networkAssetList/run';
import type { NetworkAssetScope } from '../../services/networkAssetScope';
import { clearPermissionCache } from '../../services/permissions';
import { createDevice, createSite, type IntegrationTestClient } from './db-utils';
import {
  ask,
  callersFixture,
  describeNetworkAssetCallers,
  limitToSites,
  listOf,
  type AssetQuery,
} from './networkAssetListFixtures';
import { getTestDb } from './setup';

const is = (field: string, operator: FilterOperator, value: FilterValue | null = null) =>
  ({ field, operator, value }) as FilterCondition;
const group = (operator: 'AND' | 'OR', ...conditions: FilterConditionGroup['conditions']): FilterConditionGroup => ({ operator, conditions });
const asked = (...conditions: FilterConditionGroup['conditions']) => ({ filter: JSON.stringify(group('AND', ...conditions)) });

/** The names a filter finds; the total says the same. */
async function found(client: IntegrationTestClient, query: AssetQuery): Promise<string[]> {
  const { data, total } = await listOf(client, { sortBy: 'name', sortDir: 'asc', ...query });
  expect(total).toBe(data.length);
  return data.map((row) => row.name);
}

describeNetworkAssetCallers('a filter that every asset fits', asked(is('manufacturer', 'contains', 'everywhere')));
describeNetworkAssetCallers('an OR of every join', {
  filter: JSON.stringify(group('OR',
    is('monitoring', 'equals', 'none'), is('collection', 'equals', 'failing'), is('linked', 'equals', true),
    is('profile', 'notEquals', '00000000-0000-4000-8000-000000000000'), is('network', 'in', ['outside', 'none']))),
});

let ipSeq = 0;
type AssetValues = Partial<typeof discoveredAssets.$inferInsert>;
async function seed(orgId: string, siteId: string, label: string, values: AssetValues = {}): Promise<string> {
  ipSeq += 1;
  const [row] = await getTestDb().insert(discoveredAssets).values({
    orgId, siteId, label, ipAddress: `172.20.${Math.floor(ipSeq / 250)}.${(ipSeq % 250) + 1}`,
    ...(values.ipAddress === null ? { source: 'manual' as const, url: 'https://example.com' } : {}), ...values,
  }).returning({ id: discoveredAssets.id });
  return row!.id;
}
/** A profile with these ranges and the job of a scan by it. */
async function scan(orgId: string, siteId: string, subnets: string[], name = 'Scan') {
  const [profile] = await getTestDb().insert(discoveryProfiles).values({ orgId, siteId, name, subnets }).returning();
  const [job] = await getTestDb().insert(discoveryJobs).values({ orgId, siteId, profileId: profile!.id }).returning();
  return { id: profile!.id, job: job!.id };
}

describe('GET /network/assets: filter', () => {
  let f: Awaited<ReturnType<typeof callersFixture>>;
  let client: IntegrationTestClient;
  let orgId: string;
  let siteId: string;
  beforeEach(async () => {
    f = await callersFixture({ scope: 'partner' });
    client = f.client;
    orgId = f.a.id;
    siteId = (await createSite({ orgId, name: 'Lab' })).id;
  });
  const inLab = (...conditions: FilterConditionGroup['conditions']) => found(client, { siteId, ...asked(...conditions) });

  it('organization and site: one, all but one, several', async () => {
    const places = async (...conditions: FilterCondition[]) => (await found(client, asked(...conditions))).filter((name) => name.endsWith('-1'));
    expect(await places(is('organization', 'equals', f.b.id))).toEqual(['B1-1', 'B2-1']);
    expect(await places(is('organization', 'equals', f.b.id.toUpperCase()))).toEqual(['B1-1', 'B2-1']);
    expect(await places(is('organization', 'notEquals', f.b.id))).toEqual(['A1-1', 'A2-1']);
    expect(await places(is('organization', 'in', [f.a.id, f.b.id]))).toEqual(['A1-1', 'A2-1', 'B1-1', 'B2-1']);
    expect(await places(is('organization', 'notIn', [f.a.id, f.b.id]))).toEqual([]);
    expect(await places(is('site', 'equals', f.b1.id))).toEqual(['B1-1']);
    expect(await places(is('site', 'notEquals', f.b1.id))).toEqual(['A1-1', 'A2-1', 'B2-1']);
    expect(await places(is('site', 'in', [f.a1.id, f.b2.id]))).toEqual(['A1-1', 'B2-1']);
    expect(await places(is('site', 'notIn', [f.a1.id, f.b2.id]))).toEqual(['A2-1', 'B1-1']);
  });

  it('type and approval', async () => {
    await seed(orgId, siteId, 'nas', { assetType: 'nas', approvalStatus: 'approved' });
    await seed(orgId, siteId, 'printer', { assetType: 'printer', approvalStatus: 'pending' });
    await seed(orgId, siteId, 'switch', { assetType: 'switch', approvalStatus: 'dismissed' });
    for (const [field, one, two] of [['type', 'nas', 'printer'], ['approval', 'approved', 'pending']] as const) {
      expect(await inLab(is(field, 'equals', one))).toEqual(['nas']);
      expect(await inLab(is(field, 'notEquals', one))).toEqual(['printer', 'switch']);
      expect(await inLab(is(field, 'in', [one, two]))).toEqual(['nas', 'printer']);
      expect(await inLab(is(field, 'notIn', [one, two]))).toEqual(['switch']);
    }
  });

  it('monitoring and collection, an asset with neither SNMP nor checks included', async () => {
    const snmp = (assetId: string, isActive: boolean, lastStatus: string) => getTestDb().insert(snmpDevices).values({
      orgId, assetId, name: 'x', ipAddress: '10.0.0.1', snmpVersion: 'v2c', isActive, lastStatus, lastPolled: new Date('2026-12-01T00:00:00Z'),
    });
    await snmp(await seed(orgId, siteId, 'failing'), true, 'offline');
    await snmp(await seed(orgId, siteId, 'off'), false, 'online');
    const checked = await seed(orgId, siteId, 'checked');
    await getTestDb().insert(networkMonitors).values([1, 2].map(() => ({
      orgId, siteId, assetId: checked, name: 'x', monitorType: 'icmp_ping' as const, target: 'x',
    })));
    await seed(orgId, siteId, 'bare');
    expect(await inLab(is('monitoring', 'equals', 'active'))).toEqual(['checked', 'failing']);
    expect(await inLab(is('monitoring', 'notEquals', 'active'))).toEqual(['bare', 'off']);
    expect(await inLab(is('monitoring', 'in', ['paused', 'none']))).toEqual(['bare', 'off']);
    expect(await inLab(is('monitoring', 'notIn', ['paused', 'none']))).toEqual(['checked', 'failing']);
    expect(await inLab(is('collection', 'equals', 'failing'))).toEqual(['failing']);
    expect(await inLab(is('collection', 'notEquals', 'failing'))).toEqual(['bare', 'checked', 'off']);
    expect(await inLab(is('collection', 'in', ['failing', 'paused']))).toEqual(['failing', 'off']);
    expect(await inLab(is('collection', 'notIn', ['failing', 'paused']))).toEqual(['bare', 'checked']);
    // Together with `monitored`, which joins the same two.
    expect(await found(client, { siteId, monitored: true, ...asked(is('collection', 'equals', 'not_configured')) })).toEqual(['checked']);
  });

  it('profile: a negative operator keeps an asset that no profile found', async () => {
    const one = await scan(orgId, siteId, []);
    const two = await scan(orgId, siteId, []);
    await seed(orgId, siteId, 'by one', { lastJobId: one.job });
    await seed(orgId, siteId, 'by two', { lastJobId: two.job });
    await seed(orgId, siteId, 'by none');
    expect(await inLab(is('profile', 'equals', one.id))).toEqual(['by one']);
    expect(await inLab(is('profile', 'notEquals', one.id))).toEqual(['by none', 'by two']);
    expect(await inLab(is('profile', 'in', [one.id, two.id]))).toEqual(['by one', 'by two']);
    expect(await inLab(is('profile', 'notIn', [one.id, two.id]))).toEqual(['by none']);
    // One that is gone finds nothing.
    expect(await inLab(is('profile', 'equals', '00000000-0000-4000-8000-000000000000'))).toEqual([]);
  });

  it('linked: as the row shows it', async () => {
    const here = await createDevice({ orgId, siteId });
    const elsewhere = await createDevice({ orgId, siteId: f.a2.id });
    await seed(orgId, siteId, 'linked', { linkedDeviceId: here.id });
    await seed(orgId, siteId, 'linked elsewhere', { linkedDeviceId: elsewhere.id });
    await seed(orgId, siteId, 'not linked');
    expect(await inLab(is('linked', 'equals', true))).toEqual(['linked']);
    expect(await inLab(is('linked', 'equals', false))).toEqual(['linked elsewhere', 'not linked']);
  });

  it('manufacturer and tags: text as typed, in any case, and empty', async () => {
    await seed(orgId, siteId, 'a', { manufacturer: 'Cisco 50%', tags: ['Core', 'x_y'] });
    await seed(orgId, siteId, 'b', { manufacturer: 'cisco 501', tags: ['edge', 'xzy'] });
    await seed(orgId, siteId, 'c', { manufacturer: '  ', tags: [] });
    await seed(orgId, siteId, 'd', { manufacturer: null, tags: null });
    expect(await inLab(is('manufacturer', 'contains', 'CISCO'))).toEqual(['a', 'b']);
    expect(await inLab(is('manufacturer', 'contains', '50%'))).toEqual(['a']);
    expect(await inLab(is('manufacturer', 'notContains', '50%'))).toEqual(['b', 'c', 'd']);
    expect(await inLab(is('manufacturer', 'isEmpty'))).toEqual(['c', 'd']);
    expect(await inLab(is('manufacturer', 'isNotEmpty'))).toEqual(['a', 'b']);
    expect(await inLab(is('tags', 'contains', 'core'))).toEqual(['a']);
    expect(await inLab(is('tags', 'contains', 'x_y'))).toEqual(['a']);
    expect(await inLab(is('tags', 'notContains', 'core'))).toEqual(['b', 'c', 'd']);
    expect(await inLab(is('tags', 'isEmpty'))).toEqual(['c', 'd']);
    expect(await inLab(is('tags', 'isNotEmpty'))).toEqual(['a', 'b']);
  });

  it('lastSeen: an asset never seen counts by its first sighting', async () => {
    const ago = (days: number) => new Date(Date.now() - days * 86_400_000);
    await seed(orgId, siteId, 'seen now', { firstSeenAt: ago(90), lastSeenAt: ago(1) });
    await seed(orgId, siteId, 'seen long ago', { firstSeenAt: ago(90), lastSeenAt: ago(40) });
    await seed(orgId, siteId, 'never, new', { firstSeenAt: ago(2), lastSeenAt: null });
    await seed(orgId, siteId, 'never, old', { firstSeenAt: ago(50), lastSeenAt: null });
    const fresh = ['never, new', 'seen now'];
    const old = ['never, old', 'seen long ago'];
    expect(await inLab(is('lastSeen', 'withinLast', { amount: 7, unit: 'days' }))).toEqual(fresh);
    expect(await inLab(is('lastSeen', 'notWithinLast', { amount: 7, unit: 'days' }))).toEqual(old);
    expect(await inLab(is('lastSeen', 'after', ago(10).toISOString()))).toEqual(fresh);
    expect(await inLab(is('lastSeen', 'before', ago(10).toISOString().slice(0, 10)))).toEqual(old);
  });

  it('lastSeen: a day starts at midnight UTC and a time is read as UTC', async () => {
    await seed(orgId, siteId, 'x', { lastSeenAt: new Date('2026-12-01T10:00:00Z') });
    expect(await inLab(is('lastSeen', 'after', '2026-12-01'))).toEqual(['x']);
    expect(await inLab(is('lastSeen', 'before', '2026-12-02'))).toEqual(['x']);
    for (const time of ['2026-12-01T10:00Z', '2026-12-01T10:00:00']) {
      expect(await inLab(is('lastSeen', 'after', time))).toEqual([]);
      expect(await inLab(is('lastSeen', 'before', time))).toEqual([]);
    }
  });

  it('network: a range, an address, none, several in one, IPv6', async () => {
    await seed(orgId, siteId, 'nine', { ipAddress: '10.8.0.9' });
    await seed(orgId, siteId, 'ten', { ipAddress: '10.8.1.10' });
    // Stored with the mask of its interface: the address still counts alone.
    await seed(orgId, siteId, 'masked', { ipAddress: '10.8.0.77/16' });
    await seed(orgId, siteId, 'six', { ipAddress: 'fe80::1' });
    await seed(orgId, siteId, 'bare', { ipAddress: null });
    const network = (value: string) => inLab(is('network', 'equals', value));
    expect(await network('10.8.0.0/24')).toEqual(['masked', 'nine']);
    // Host bits of the range do not matter.
    expect(await network('10.8.0.200/24')).toEqual(['masked', 'nine']);
    expect(await network('10.8.0.9')).toEqual(['nine']);
    expect(await network('10.8.0.77')).toEqual(['masked']);
    expect(await network('fe80::/10')).toEqual(['six']);
    expect(await network('FE80::1')).toEqual(['six']);
    expect(await network('0.0.0.0/0')).toEqual(['masked', 'nine', 'ten']);
    expect(await network('none')).toEqual(['bare']);
    expect(await inLab(is('network', 'in', ['10.8.1.0/24', 'none', 'fe80::1']))).toEqual(['bare', 'six', 'ten']);
  });

  it('AND of an OR group with organization narrows, never widens', async () => {
    const either = group('OR', is('site', 'equals', f.a1.id), is('site', 'equals', f.b1.id));
    expect(await found(client, asked(either))).toEqual(['A1-1', 'A1-2', 'B1-1', 'B1-2']);
    expect(await found(client, asked(either, is('organization', 'equals', f.b.id)))).toEqual(['B1-1', 'B1-2']);
    expect(await found(client, { orgId: f.a.id, ...asked(either) })).toEqual(['A1-1', 'A1-2']);
    // An OR that every asset fits, beside a search and `monitored`.
    const everything = { filter: JSON.stringify(group('OR', is('linked', 'equals', true), is('linked', 'equals', false))) };
    expect(await found(client, { ...everything, search: 'A2-1' })).toEqual(['A2-1']);
    expect(await found(client, { ...everything, monitored: true })).toEqual([]);
  });

  it('refuses a condition it does not know, by name', async () => {
    const res = await ask(client, asked(is('printerState', 'equals', 'low')));
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code: 'INVALID_LIST_QUERY', error: expect.stringContaining('"printerState"') });
  });

  describe('outside the scanned networks', () => {
    const outside = is('network', 'equals', 'outside');

    it('holds each asset against the ranges of its own organization', async () => {
      const a = await scan(orgId, siteId, ['10.70.0.0/24', '10.71.0.0/24']);
      const b = await scan(f.b.id, f.b1.id, ['10.70.0.0/24']);
      await seed(orgId, siteId, 'a in', { ipAddress: '10.70.0.5', lastJobId: a.job });
      await seed(orgId, siteId, 'a in the other', { ipAddress: '10.71.0.5' });
      await seed(orgId, siteId, 'a out', { ipAddress: '10.99.0.5' });
      await seed(orgId, siteId, 'a bare', { ipAddress: null });
      await seed(orgId, siteId, 'a six', { ipAddress: 'fe80::1' });
      await seed(f.b.id, f.b1.id, 'b in', { ipAddress: '10.70.0.5', lastJobId: b.job });
      await seed(f.b.id, f.b1.id, 'b out', { ipAddress: '10.71.0.5' });
      const fixture = ['A1-1', 'A1-2', 'A2-1', 'A2-2', 'B1-1', 'B1-2', 'B2-1', 'B2-2'];
      expect(await found(client, asked(outside))).toEqual([...fixture, 'a out', 'a six', 'b out'].sort((x, y) => x.localeCompare(y)));
      expect((await found(client, { orgId: f.b.id, ...asked(outside) }))).toEqual(['b out', 'B1-1', 'B1-2', 'B2-1', 'B2-2'].sort((x, y) => x.localeCompare(y)));
      expect(await inLab(is('network', 'in', ['outside', 'none']))).toEqual(['a bare', 'a out', 'a six']);
    });

    it('takes no range from a profile that found nothing in view', async () => {
      await scan(orgId, siteId, ['10.70.0.0/24']);
      await seed(orgId, siteId, 'x');
      expect(await inLab(outside)).toEqual([]);
    });

    it('reads a range as the map does, and skips one it cannot read', async () => {
      const profile = async (subnets: string[]) => {
        await getTestDb().delete(discoveredAssets).where(eq(discoveredAssets.siteId, siteId));
        const { job } = await scan(orgId, siteId, subnets);
        await seed(orgId, siteId, 'in', { ipAddress: '10.70.0.5', lastJobId: job });
        await seed(orgId, siteId, 'out', { ipAddress: '10.70.1.5' });
        return inLab(outside);
      };
      // No valid range: nothing is outside.
      for (const bad of ['', ' ', 'office', '10.70.0/24', '10.70.0.0/33', '10.70.0.0/', '10.70.0.0/ 24', '10.70.0.256/24', '10.70.0.0/24/8', '10.70.0.0-10.70.0.9', 'fe80::/10', '10.70.0.0/024', "10.70.0.0/24\nx"]) {
        expect(await profile([bad]), bad).toEqual([]);
      }
      expect(await profile([])).toEqual([]);
      expect(await profile(['office', '10.70.0.0/24'])).toEqual(['out']);
      for (const good of [' 10.70.0.0/24 ', '10.70.0.99/24', '010.070.000.000/24', '10.70.0.5', '10.70.0.0 /24', '\t10.70.0.0/24\n']) {
        expect(await profile([good]), good).toEqual(['out']);
      }
      expect(await profile(['10.70.0.0/08'])).toEqual([]);
      expect(await profile(['0.0.0.0/0'])).toEqual([]);
    });

    it('with profile at the top of an AND: the ranges of that profile only', async () => {
      const one = await scan(orgId, siteId, ['10.70.0.0/24']);
      const two = await scan(orgId, siteId, ['10.71.0.0/24']);
      await seed(orgId, siteId, 'one, in one', { ipAddress: '10.70.0.5', lastJobId: one.job });
      await seed(orgId, siteId, 'one, in two', { ipAddress: '10.71.0.5', lastJobId: one.job });
      await seed(orgId, siteId, 'two, in two', { ipAddress: '10.71.0.6', lastJobId: two.job });
      await seed(orgId, siteId, 'two, in neither', { ipAddress: '10.72.0.6', lastJobId: two.job });
      expect(await inLab(outside)).toEqual(['two, in neither']);
      expect(await inLab(outside, is('profile', 'equals', one.id))).toEqual(['one, in two']);
      expect(await inLab(outside, is('profile', 'in', [one.id]))).toEqual(['one, in two']);
      expect(await inLab(outside, is('profile', 'in', [one.id, two.id]))).toEqual(['two, in neither']);
      expect(await inLab(outside, is('profile', 'in', [one.id, two.id]), is('profile', 'equals', one.id))).toEqual(['one, in two']);
      // Not under AND, or not one of the two operators: all ranges count.
      expect(await inLab(outside, group('OR', is('profile', 'equals', one.id)))).toEqual([]);
      expect(await inLab(outside, is('profile', 'notEquals', two.id))).toEqual([]);
    });

    it('with a site: the ranges of the profiles that found the assets of that site', async () => {
      const lab = await scan(orgId, siteId, ['10.70.0.0/24']);
      const other = await scan(orgId, f.a2.id, ['10.71.0.0/24']);
      await seed(orgId, siteId, 'lab in', { ipAddress: '10.70.0.5', lastJobId: lab.job });
      await seed(orgId, siteId, 'lab in the other', { ipAddress: '10.71.0.5' });
      await seed(orgId, f.a2.id, 'other in', { ipAddress: '10.71.0.6', lastJobId: other.job });
      expect(await found(client, { orgId, ...asked(outside, is('manufacturer', 'isEmpty')) })).toEqual([]);
      expect(await inLab(outside)).toEqual(['lab in the other']);
      // A site at the top of an AND does the same as the site of the request.
      const bare = is('manufacturer', 'isEmpty');
      const inOrg = (...conditions: FilterConditionGroup['conditions']) => found(client, { orgId, ...asked(outside, bare, ...conditions) });
      expect(await inOrg(is('site', 'equals', siteId))).toEqual(['lab in the other']);
      expect(await inOrg(is('site', 'in', [siteId]))).toEqual(['lab in the other']);
      expect(await inOrg(is('site', 'in', [siteId, f.a2.id]))).toEqual([]);
      expect(await inOrg(is('site', 'in', [siteId, f.a2.id]), is('site', 'equals', siteId))).toEqual(['lab in the other']);
      expect(await inOrg(is('site', 'equals', siteId), is('profile', 'equals', other.id))).toEqual([]);
      // Not under AND, or not one of the two operators: all ranges count.
      expect(await inOrg(group('OR', is('site', 'equals', siteId)))).toEqual([]);
      expect(await inOrg(is('site', 'notEquals', f.a2.id))).toEqual([]);
    });

    it('named 300 times and in several groups answers as named once', async () => {
      const { job } = await scan(orgId, siteId, ['10.70.0.0/24']);
      await seed(orgId, siteId, 'in', { ipAddress: '10.70.0.5', lastJobId: job });
      await seed(orgId, siteId, 'out', { ipAddress: '10.71.0.5' });
      await seed(orgId, siteId, 'bare', { ipAddress: null });
      const often = is('network', 'in', Array.from({ length: 300 }, () => 'outside'));
      expect(await inLab(outside)).toEqual(['out']);
      expect(await inLab(often)).toEqual(['out']);
      expect(await inLab(often, group('OR', outside, group('AND', is('network', 'in', ['none', 'outside', 'outside']), outside)))).toEqual(['out']);
    });

    it('finds a row that nothing else of a nested OR fits', async () => {
      const { job } = await scan(orgId, siteId, ['10.70.0.0/24']);
      await seed(orgId, siteId, 'in', { ipAddress: '10.70.0.5', lastJobId: job });
      await seed(orgId, siteId, 'in, nas', { ipAddress: '10.70.0.6', assetType: 'nas' });
      await seed(orgId, siteId, 'out', { ipAddress: '10.71.0.5' });
      const nested = group('OR', is('type', 'equals', 'nas'), group('OR', is('linked', 'equals', true), outside));
      expect(await inLab(nested)).toEqual(['in, nas', 'out']);
      expect(await inLab(is('approval', 'equals', 'pending'), nested)).toEqual(['in, nas', 'out']);
    });
  });

  it('R1: another partner\'s organization, site and profile find nothing', async () => {
    const theirs = await scan(f.c.id, f.c1.id, ['10.0.0.0/8']);
    await seed(f.c.id, f.c1.id, 'C', { lastJobId: theirs.job });
    for (const condition of [
      is('organization', 'equals', f.c.id), is('site', 'equals', f.c1.id), is('profile', 'equals', theirs.id),
      group('OR', is('organization', 'equals', f.c.id), is('site', 'in', [f.c1.id])),
    ]) {
      expect(await found(client, asked(condition))).toEqual([]);
    }
    // Control: the other partner finds them.
    expect(await found(f.other, asked(is('organization', 'equals', f.c.id)))).toEqual(['C', 'C1-1', 'C1-2']);
    // Nor do its ranges make anything of this partner outside.
    expect(await found(client, asked(is('network', 'equals', 'outside')))).toEqual([]);
  });

  it('R2: a partner user of A only, who asks for A and B, gets A', async () => {
    await getTestDb().update(partnerUsers).set({ orgAccess: 'selected', orgIds: [f.a.id] })
      .where(eq(partnerUsers.userId, client.env.user.id));
    await clearPermissionCache(client.env.user.id);
    expect(await found(client, asked(is('organization', 'in', [f.a.id, f.b.id])))).toEqual(['A1-1', 'A1-2', 'A2-1', 'A2-2']);
  });
});

describe('GET /network/assets: filter, an organization user', () => {
  it('R1: names another organization, its site and its profile, and finds nothing', async () => {
    const f = await callersFixture({ scope: 'organization' });
    const theirs = await scan(f.b.id, f.b1.id, ['10.0.0.0/8']);
    await seed(f.b.id, f.b1.id, 'B', { lastJobId: theirs.job });
    for (const condition of [is('organization', 'equals', f.b.id), is('site', 'equals', f.b1.id), is('profile', 'equals', theirs.id)]) {
      expect(await found(f.client, asked(condition))).toEqual([]);
    }
    expect(await found(f.client, asked(is('organization', 'in', [f.a.id, f.b.id])))).toEqual(['A1-1', 'A1-2', 'A2-1', 'A2-2']);
  });

  it('the statements carry the scope themselves, in rows, total and ranges', async () => {
    const f = await callersFixture({ scope: 'organization' });
    const mine = await scan(f.a.id, f.a1.id, ['10.70.0.0/24']);
    const other = await scan(f.a.id, f.a2.id, ['10.71.0.0/24']);
    const theirs = await scan(f.b.id, f.b1.id, ['10.70.0.0/24']);
    await seed(f.a.id, f.a1.id, 'mine in', { ipAddress: '10.70.0.5', lastJobId: mine.job });
    await seed(f.a.id, f.a1.id, 'mine out', { ipAddress: '10.71.0.5' });
    await seed(f.a.id, f.a2.id, 'other site', { ipAddress: '10.71.0.6', lastJobId: other.job });
    await seed(f.b.id, f.b1.id, 'other organization', { ipAddress: '10.72.0.5', lastJobId: theirs.job });
    const scope = {
      orgCondition: (column: Parameters<typeof eq>[0]) => eq(column, f.a.id), orgId: f.a.id, siteId: null, allowedSiteIds: [f.a1.id],
    } as NetworkAssetScope;
    const list = async (...conditions: FilterConditionGroup['conditions']) => {
      const { data, total } = await withSystemDbAccessContext(() => runNetworkAssetList({
        scope, query: networkAssetListQuerySchema.parse({ sortBy: 'name', sortDir: 'asc', ...asked(...conditions) }),
      }));
      expect(total).toBe(data.length);
      return data.map((row) => row.name);
    };
    expect(await list(is('organization', 'in', [f.a.id, f.b.id]))).toEqual(['A1-1', 'A1-2', 'mine in', 'mine out']);
    expect(await list(is('network', 'equals', 'outside'), is('manufacturer', 'isEmpty'))).toEqual(['mine out']);
  });
});

describe('GET /network/assets: filter, a caller with many organizations', () => {
  it('"outside" named 300 times stays one statement that the driver takes', async () => {
    const f = await callersFixture({ scope: 'partner' });
    const { job } = await scan(f.a.id, f.a1.id, ['10.70.0.0/24']);
    await seed(f.a.id, f.a1.id, 'in', { ipAddress: '10.70.0.5', lastJobId: job });
    await seed(f.a.id, f.a1.id, 'out', { ipAddress: '10.71.0.5' });
    // Each organization is a parameter of the ranges, so 300 readings of them would be 90,000.
    const orgIds = [f.a.id, ...Array.from({ length: 299 }, () => randomUUID())];
    const scope = {
      orgCondition: (column: Parameters<typeof eq>[0]) => inArray(column, orgIds), orgId: null, siteId: f.a1.id, allowedSiteIds: undefined,
    } as NetworkAssetScope;
    const list = async (...conditions: FilterConditionGroup['conditions']) => {
      const { data, total } = await withSystemDbAccessContext(() => runNetworkAssetList({
        scope, query: networkAssetListQuerySchema.parse(asked(is('manufacturer', 'isEmpty'), ...conditions)),
      }));
      expect(total).toBe(data.length);
      return data.map((row) => row.name);
    };
    const outside = is('network', 'equals', 'outside');
    expect(await list(outside)).toEqual(['out']);
    expect(await list(is('network', 'in', Array.from({ length: 300 }, () => 'outside')))).toEqual(['out']);
    expect(await list(outside, group('OR', outside, group('AND', is('network', 'in', ['none', 'outside', 'outside']), outside)))).toEqual(['out']);
  });
});

describe('GET /network/assets: filter, a caller with some sites', () => {
  it('R3: names both sites and gets one; "outside" uses the profiles of that site only', async () => {
    const f = await callersFixture({ scope: 'organization' });
    const mine = await scan(f.a.id, f.a1.id, ['10.70.0.0/24']);
    const other = await scan(f.a.id, f.a2.id, ['10.71.0.0/24']);
    await seed(f.a.id, f.a1.id, 'mine in', { ipAddress: '10.70.0.5', lastJobId: mine.job });
    await seed(f.a.id, f.a1.id, 'mine in the other', { ipAddress: '10.71.0.5' });
    await seed(f.a.id, f.a2.id, 'theirs', { ipAddress: '10.71.0.6', lastJobId: other.job });
    const outside = asked(is('network', 'equals', 'outside'), is('manufacturer', 'isEmpty'));
    expect(await found(f.client, outside)).toEqual([]);

    await limitToSites(f.client, [f.a1.id]);
    expect(await found(f.client, asked(is('site', 'in', [f.a1.id, f.a2.id])))).toEqual(['A1-1', 'A1-2', 'mine in', 'mine in the other']);
    expect(await found(f.client, asked(is('site', 'equals', f.a2.id)))).toEqual([]);
    expect(await found(f.client, asked(is('profile', 'equals', other.id)))).toEqual([]);
    expect(await found(f.client, outside)).toEqual(['mine in the other']);

    // R4: no site at all.
    await limitToSites(f.client, []);
    expect(await found(f.client, asked(is('site', 'in', [f.a1.id, f.a2.id])))).toEqual([]);
    expect(await found(f.client, outside)).toEqual([]);
  });
});
