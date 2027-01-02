/**
 * `GET /reports/data/metrics` over real Postgres (#14219, D6).
 *
 * The top-consumer lists rank each device on its LATEST sample inside the
 * report's range. They used to rank the newest 100 samples of the whole fleet,
 * so a device that reports often pushed the others out of the list, and the
 * range the caller asked for was ignored.
 */
import './setup';

import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';

import { deviceMetrics, organizationUsers, partnerUsers } from '../../db/schema';
import { dataRoutes } from '../../routes/reports/data';
import {
  createDevice,
  createIntegrationTestClient,
  createOrganization,
  createRole,
  createSite,
  grantRolePermissions,
} from './db-utils';
import { getTestDb } from './setup';

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

const app = new Hono();
app.route('/reports', dataRoutes);

type TopRow = { deviceId: string; hostname: string; value: number };
type MetricsBody = {
  data: { averages: { cpu: number; ram: number; disk: number }; topCpu: TopRow[]; topRam: TopRow[]; topDisk: TopRow[] };
};

const ago = (ms: number) => new Date(Date.now() - ms);

function sample(device: { id: string }, orgId: string, timestamp: Date, percent: number) {
  return {
    deviceId: device.id, orgId, timestamp, cpuPercent: percent, ramPercent: percent, diskPercent: percent,
    ramUsedMb: 1, diskUsedGb: 1,
  };
}

async function fixture() {
  const client = await createIntegrationTestClient(app, { scope: 'organization' });
  const orgId = client.env.organization.id;
  const siteId = client.env.site.id;
  const device = (hostname: string, site = siteId) => createDevice({ orgId, siteId: site, hostname });
  const seed = (rows: Array<ReturnType<typeof sample>>) => getTestDb().insert(deviceMetrics).values(rows);
  const read = async (query = ''): Promise<MetricsBody['data']> => {
    const res = await client.get(`/reports/data/metrics${query}`);
    expect(res.status).toBe(200);
    return ((await res.json()) as MetricsBody).data;
  };
  return { client, orgId, siteId, device, seed, read };
}

describe('report top consumers (#14219)', () => {
  it('ranks a device whose only sample is older than 150 samples of another device', async () => {
    const f = await fixture();
    const chatty = await f.device('chatty');
    const quiet = await f.device('quiet');
    await f.seed(Array.from({ length: 150 }, (_, i) => sample(chatty, f.orgId, ago((i + 1) * MINUTE), 10)));
    await f.seed([sample(quiet, f.orgId, ago(5 * DAY), 95)]);

    const { topCpu, topRam, topDisk } = await f.read();

    for (const list of [topCpu, topRam, topDisk]) {
      expect(list).toEqual([
        { deviceId: quiet.id, hostname: 'quiet', value: 95 },
        { deviceId: chatty.id, hostname: 'chatty', value: 10 },
      ]);
    }
  });

  it('lists the ten highest for each metric, each in its own order', async () => {
    const f = await fixture();
    for (let i = 1; i <= 12; i++) {
      const device = await f.device(`h${i}`);
      // CPU rises with i, RAM falls, disk is highest in the middle of the fleet.
      await f.seed([{ ...sample(device, f.orgId, ago(i * MINUTE), i), ramPercent: 50 - i, diskPercent: 80 - Math.abs(6.25 - i) }]);
    }

    const { topCpu, topRam, topDisk } = await f.read();
    const names = (list: TopRow[]) => list.map((row) => row.hostname);

    expect(names(topCpu)).toEqual([12, 11, 10, 9, 8, 7, 6, 5, 4, 3].map((i) => `h${i}`));
    expect(names(topRam)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map((i) => `h${i}`));
    expect(names(topDisk)).toEqual([6, 7, 5, 8, 4, 9, 3, 10, 2, 11].map((i) => `h${i}`));
    expect(topRam[0]!.value).toBe(49);
  });

  it('with no range covers the last 30 days, in the ranking and in the averages', async () => {
    const f = await fixture();
    const current = await f.device('current');
    const gone = await f.device('gone');
    await f.seed([
      sample(current, f.orgId, ago(2 * DAY), 20),
      sample(current, f.orgId, ago(29 * DAY), 40),
      sample(gone, f.orgId, ago(31 * DAY), 99),
    ]);

    const { topCpu, averages } = await f.read();

    expect(topCpu).toEqual([{ deviceId: current.id, hostname: 'current', value: 20 }]);
    expect(averages).toEqual({ cpu: 30, ram: 30, disk: 30 });
  });

  it('ranks on the latest sample inside the requested range, not on a newer one outside it', async () => {
    const f = await fixture();
    const device = await f.device('ranged');
    const outside = await f.device('outside');
    const end = ago(10 * DAY);
    await f.seed([
      sample(device, f.orgId, ago(1 * DAY), 5),
      // On the end bound itself: the range is inclusive at both ends.
      sample(device, f.orgId, end, 70),
      sample(device, f.orgId, ago(12 * DAY), 60),
      sample(outside, f.orgId, ago(1 * DAY), 90),
    ]);

    const { topCpu, averages } = await f.read(
      `?startDate=${ago(15 * DAY).toISOString()}&endDate=${end.toISOString()}`,
    );

    expect(topCpu).toEqual([{ deviceId: device.id, hostname: 'ranged', value: 70 }]);
    expect(averages.cpu).toBe(65);
  });

  it('a range with only an end date covers the 30 days before it', async () => {
    const f = await fixture();
    const device = await f.device('historic');
    await f.seed([sample(device, f.orgId, ago(50 * DAY), 80), sample(device, f.orgId, ago(95 * DAY), 20)]);

    const { topCpu, averages } = await f.read(`?endDate=${ago(45 * DAY).toISOString()}`);

    expect(topCpu).toEqual([{ deviceId: device.id, hostname: 'historic', value: 80 }]);
    expect(averages.cpu).toBe(80);
  });

  it('never ranks another organization or a site outside the caller\'s restriction', async () => {
    const f = await fixture();
    const otherOrg = await createOrganization({ partnerId: f.client.env.partner.id });
    const otherOrgSite = await createSite({ orgId: otherOrg.id });
    const foreign = await createDevice({ orgId: otherOrg.id, siteId: otherOrgSite.id, hostname: 'foreign' });
    const hiddenSite = await createSite({ orgId: f.orgId });
    const visible = await f.device('visible');
    const hidden = await f.device('hidden', hiddenSite.id);
    await f.seed([
      sample(visible, f.orgId, ago(MINUTE), 10),
      sample(hidden, f.orgId, ago(MINUTE), 90),
      sample(foreign, otherOrg.id, ago(MINUTE), 99),
    ]);

    expect((await f.read()).topCpu.map((row) => row.hostname)).toEqual(['hidden', 'visible']);

    await getTestDb().update(organizationUsers).set({ siteIds: [f.siteId] });
    const { clearPermissionCache } = await import('../../services/permissions');
    await clearPermissionCache(f.client.env.user.id);

    const restricted = await f.read();
    expect(restricted.topCpu.map((row) => row.hostname)).toEqual(['visible']);
    expect(restricted.averages.cpu).toBe(10);
  });
});

/**
 * The route reads the caller's site list per organization from the database.
 * Every request here goes through the real token, permission and authority
 * lookups.
 */
async function partnerFixture() {
  const client = await createIntegrationTestClient(app, { scope: 'partner' });
  const limitedOrg = client.env.organization.id;
  const siteA = client.env.site.id;
  const siteB = (await createSite({ orgId: limitedOrg })).id;
  const openOrg = (await createOrganization({ partnerId: client.env.partner.id })).id;
  const openSite = (await createSite({ orgId: openOrg })).id;
  const deviceA = await createDevice({ orgId: limitedOrg, siteId: siteA, hostname: 'a' });
  const deviceB = await createDevice({ orgId: limitedOrg, siteId: siteB, hostname: 'b' });
  const deviceOpen = await createDevice({ orgId: openOrg, siteId: openSite, hostname: 'open' });
  await getTestDb().insert(deviceMetrics).values([
    sample(deviceA, limitedOrg, ago(MINUTE), 10),
    sample(deviceB, limitedOrg, ago(MINUTE), 90),
    sample(deviceOpen, openOrg, ago(MINUTE), 50),
  ]);

  /** Give the caller a membership in `limitedOrg`, limited to `siteIds`. */
  const join = async (siteIds: string[] | null, granted = true) => {
    const role = await createRole({ scope: 'organization', orgId: limitedOrg });
    await grantRolePermissions(role.id, granted ? [{ resource: 'reports', action: 'export' }] : []);
    await getTestDb().insert(organizationUsers).values({
      userId: client.env.user.id, orgId: limitedOrg, roleId: role.id, siteIds,
    });
  };
  const get = (query = '') => client.get(`/reports/data/metrics${query}`);
  /** Hostnames in each list, highest first, plus the averages. */
  const read = async (query = '') => {
    const res = await get(query);
    expect(res.status).toBe(200);
    const { topCpu, topRam, topDisk, averages } = ((await res.json()) as MetricsBody).data;
    const names = topCpu.map((row) => row.hostname);
    for (const list of [topRam, topDisk]) expect(list.map((row) => row.hostname)).toEqual(names);
    return { names, averages };
  };
  return { client, limitedOrg, openOrg, siteA, siteB, openSite, join, get, read };
}

const same = (percent: number) => ({ cpu: percent, ram: percent, disk: percent });

describe('report metrics for a partner-scope caller (#14219)', () => {
  it('covers every site of every organization without an organization membership', async () => {
    const f = await partnerFixture();

    expect(await f.read()).toEqual({ names: ['b', 'open', 'a'], averages: same(50) });
    expect(await f.read(`?orgId=${f.limitedOrg}`)).toEqual({ names: ['b', 'a'], averages: same(50) });
    expect(await f.read(`?siteId=${f.siteB}`)).toEqual({ names: ['b'], averages: same(90) });
  });

  it('covers every site when the organization membership has no site list', async () => {
    const f = await partnerFixture();
    await f.join(null);

    expect((await f.read()).names).toEqual(['b', 'open', 'a']);
    expect((await f.read(`?orgId=${f.limitedOrg}`)).names).toEqual(['b', 'a']);
  });

  it('keeps to the membership\'s sites when the request names that organization', async () => {
    const f = await partnerFixture();
    await f.join([f.siteA]);

    expect(await f.read(`?orgId=${f.limitedOrg}`)).toEqual({ names: ['a'], averages: same(10) });
  });

  it('keeps to the membership\'s sites in that organization only, across organizations', async () => {
    const f = await partnerFixture();
    await f.join([f.siteA]);

    expect(await f.read()).toEqual({ names: ['open', 'a'], averages: same(30) });
  });

  it('refuses a site outside the membership, and answers for one inside it', async () => {
    const f = await partnerFixture();
    await f.join([f.siteA]);

    expect((await f.get(`?orgId=${f.limitedOrg}&siteId=${f.siteB}`)).status).toBe(403);
    expect(await f.read(`?orgId=${f.limitedOrg}&siteId=${f.siteA}`)).toEqual({ names: ['a'], averages: same(10) });
    expect(await f.read(`?siteId=${f.siteA}`)).toEqual({ names: ['a'], averages: same(10) });
    // Another organization is unrestricted, so the site id itself is not refused
    // for it; no device of that organization is in the site.
    expect(await f.read(`?siteId=${f.siteB}`)).toEqual({ names: [], averages: same(0) });
  });

  it('answers empty for a membership with an empty site list, and leaves that organization out of the rest', async () => {
    const f = await partnerFixture();
    await f.join([]);

    expect(await f.read(`?orgId=${f.limitedOrg}`)).toEqual({ names: [], averages: same(0) });
    expect(await f.read()).toEqual({ names: ['open'], averages: same(50) });

    // No organization left at all.
    await getTestDb().update(partnerUsers).set({ orgAccess: 'selected', orgIds: [f.limitedOrg] });
    expect(await f.read()).toEqual({ names: [], averages: same(0) });
  });

  it('leaves out an organization whose membership role does not grant report export', async () => {
    const f = await partnerFixture();
    await f.join([f.siteA], false);

    expect((await f.get(`?orgId=${f.limitedOrg}`)).status).toBe(403);
    expect((await f.read()).names).toEqual(['open']);
  });
});

describe('report metrics for an organization-scope caller', () => {
  it('follows the membership\'s site list: all sites, one site, none', async () => {
    const f = await fixture();
    const hiddenSite = (await createSite({ orgId: f.orgId })).id;
    const visible = await f.device('visible');
    const hidden = await f.device('hidden', hiddenSite);
    await f.seed([sample(visible, f.orgId, ago(MINUTE), 10), sample(hidden, f.orgId, ago(MINUTE), 90)]);
    const { clearPermissionCache } = await import('../../services/permissions');
    const limitTo = async (siteIds: string[]) => {
      await getTestDb().update(organizationUsers).set({ siteIds });
      await clearPermissionCache(f.client.env.user.id);
    };

    const all = await f.read();
    expect(all.topCpu.map((row) => row.hostname)).toEqual(['hidden', 'visible']);
    expect(all.averages.cpu).toBe(50);

    await limitTo([f.siteId]);
    expect((await f.read(`?siteId=${f.siteId}`)).topCpu.map((row) => row.hostname)).toEqual(['visible']);
    expect((await f.client.get(`/reports/data/metrics?siteId=${hiddenSite}`)).status).toBe(403);

    await limitTo([]);
    expect(await f.read()).toEqual({ averages: same(0), topCpu: [], topRam: [], topDisk: [] });
  });
});
