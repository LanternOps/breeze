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

import { deviceMetrics, organizationUsers } from '../../db/schema';
import { dataRoutes } from '../../routes/reports/data';
import { createDevice, createIntegrationTestClient, createOrganization, createSite } from './db-utils';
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
