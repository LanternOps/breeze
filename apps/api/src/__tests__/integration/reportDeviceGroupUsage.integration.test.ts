/**
 * The reports and report series that name a device group (#14717), read by
 * the group delete confirmation, against real Postgres as `breeze_app`
 * through the real auth middleware and request RLS context.
 *
 *  - an organization's group named by two reports: a count of 2 with both
 *    names; an archived report and a report naming another group are not
 *    counted; a group named by none answers 0;
 *  - at most 20 names, with the full count;
 *  - a person who cannot read reports gets no count and no names, and another
 *    organization's person cannot read the group;
 *  - a site-restricted person counts only the reports it can read;
 *  - a partner-wide group: a series and a report of one organization name it;
 *    a partner user with access to every organization sees the series and the
 *    standalone report (series children belong to their series); a partner
 *    user limited to one organization sees no series, and only the reports of
 *    that organization, children included; another partner's series is
 *    never counted.
 */
import './setup';

import { randomUUID } from 'node:crypto';
import { Hono } from 'hono';
import { eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';

import { getTestDb } from './setup';
import {
  assignUserToOrganization,
  assignUserToPartner,
  createRole,
  createUser,
  grantRolePermissions,
} from './db-utils';
import { seedTwoPartners } from './deviceListQuery.fixtures';
import { deviceGroups, organizationUsers, partnerUsers, reportSeries, reports } from '../../db/schema';
import { createAccessToken } from '../../services/jwt';
import { reportRoutes } from '../../routes/reports';
import { groupRoutes } from '../../routes/groups';

const runDb = it.runIf(!!process.env.DATABASE_URL);
const app = new Hono().route('/reports', reportRoutes).route('/device-groups', groupRoutes);

type Permission = { resource: string; action: string };
type UsageList = { count: number; items: Array<{ id: string; name: string }> };
type UsageBody = { data: { reports?: UsageList; reportSeries?: UsageList } };

interface Caller {
  request(method: string, path: string, body?: unknown): Promise<Response>;
}

function callerFor(token: string): Caller {
  return {
    request: async (method, path, body) => app.request(path, {
      method,
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    }),
  };
}

async function token(userId: string, email: string, roleId: string, scope: 'partner' | 'organization', partnerId: string, orgId: string | null) {
  return createAccessToken({
    sub: userId, email, roleId, orgId, partnerId, scope, mfa: true, aep: 1, mep: 1, sid: randomUUID(),
  });
}

const ALL: Permission[] = [{ resource: '*', action: '*' }];

async function orgCaller(partnerId: string, orgId: string, options: { siteIds?: string[]; permissions?: Permission[] } = {}): Promise<Caller> {
  const user = await createUser({ partnerId, orgId, email: `gu-org-${randomUUID()}@example.com` });
  const role = await createRole({ scope: 'organization', orgId });
  await grantRolePermissions(role.id, options.permissions ?? ALL);
  await assignUserToOrganization(user.id, orgId, role.id);
  if (options.siteIds) await getTestDb().update(organizationUsers).set({ siteIds: options.siteIds }).where(eq(organizationUsers.userId, user.id));
  return callerFor(await token(user.id, user.email, role.id, 'organization', partnerId, orgId));
}

async function partnerCaller(partnerId: string, selectedOrgIds?: string[]): Promise<Caller> {
  const user = await createUser({ partnerId, email: `gu-partner-${randomUUID()}@example.com` });
  const role = await createRole({ scope: 'partner', partnerId });
  await grantRolePermissions(role.id, ALL);
  await assignUserToPartner(user.id, partnerId, role.id, selectedOrgIds ? 'selected' : 'all');
  if (selectedOrgIds) await getTestDb().update(partnerUsers).set({ orgIds: selectedOrgIds }).where(eq(partnerUsers.userId, user.id));
  return callerFor(await token(user.id, user.email, role.id, 'partner', partnerId, null));
}

async function group(values: { orgId: string | null; partnerId?: string | null; siteId?: string | null; name: string }): Promise<string> {
  const [row] = await getTestDb().insert(deviceGroups).values(values).returning({ id: deviceGroups.id });
  return row!.id;
}

async function createReport(caller: Caller, name: string, groupIds: string[]): Promise<string> {
  const res = await caller.request('POST', '/reports', {
    name, type: 'device_inventory', config: { filters: { groupIds } },
  });
  if (res.status !== 201) throw new Error(`create report: ${res.status} ${await res.text()}`);
  return (await res.json() as { id: string }).id;
}

async function usage(caller: Caller, groupId: string): Promise<UsageBody['data']> {
  const res = await caller.request('GET', `/device-groups/${groupId}/report-usage`);
  if (res.status !== 200) throw new Error(`usage: ${res.status} ${await res.text()}`);
  return (await res.json() as UsageBody).data;
}

const sortedNames = (list: UsageList | undefined) => list?.items.map((item) => item.name).sort();

describe('reports that name a device group (#14717)', () => {
  runDb("an organization's group named by two reports: 2 with both names; archived and other-group reports are not counted", async () => {
    const f = await seedTwoPartners();
    const kiosks = await group({ orgId: f.p1.orgA, name: 'Kiosks' });
    const other = await group({ orgId: f.p1.orgA, name: 'Other' });
    const unused = await group({ orgId: f.p1.orgA, name: 'Unused' });
    const author = await orgCaller(f.p1.id, f.p1.orgA);

    const first = await createReport(author, 'Kiosk inventory', [kiosks]);
    // A stored id in upper case still names the group.
    const second = await createReport(author, 'Kiosk and other', [other, kiosks.toUpperCase()]);
    await createReport(author, 'Other only', [other]);
    const archived = await createReport(author, 'Old kiosk report', [kiosks]);
    await getTestDb().update(reports).set({ archivedAt: new Date() }).where(eq(reports.id, archived));

    for (const reader of [author, await partnerCaller(f.p1.id)]) {
      const data = await usage(reader, kiosks);
      expect(data.reports?.count).toBe(2);
      expect(data.reports?.items.map((item) => item.id).sort()).toEqual([first, second].sort());
      expect(sortedNames(data.reports)).toEqual(['Kiosk and other', 'Kiosk inventory']);
      expect((await usage(reader, unused)).reports).toEqual({ count: 0, items: [] });
    }
  });

  runDb('names at most 20 reports; the count covers all of them', async () => {
    const f = await seedTwoPartners();
    const kiosks = await group({ orgId: f.p1.orgA, name: 'Kiosks' });
    const author = await orgCaller(f.p1.id, f.p1.orgA);
    for (let i = 0; i < 21; i++) await createReport(author, `Kiosk report ${String(i).padStart(2, '0')}`, [kiosks]);

    const data = await usage(author, kiosks);
    expect(data.reports?.count).toBe(21);
    expect(data.reports?.items).toHaveLength(20);
    expect(data.reports?.items[0]?.name).toBe('Kiosk report 00');
  });

  runDb('a person who cannot read reports gets no count and no names', async () => {
    const f = await seedTwoPartners();
    const kiosks = await group({ orgId: f.p1.orgA, name: 'Kiosks' });
    await createReport(await orgCaller(f.p1.id, f.p1.orgA), 'Kiosk inventory', [kiosks]);
    const noReports = await orgCaller(f.p1.id, f.p1.orgA, {
      permissions: [{ resource: 'devices', action: 'read' }, { resource: 'devices', action: 'write' }],
    });

    const data = await usage(noReports, kiosks);
    expect(data).toEqual({});

    // Another organization's person cannot read the group at all.
    const outsider = await orgCaller(f.p1.id, f.p1.orgB);
    expect((await outsider.request('GET', `/device-groups/${kiosks}/report-usage`)).status).toBe(404);
  });

  runDb('a site-restricted person counts only the reports it can read', async () => {
    const f = await seedTwoPartners();
    const siteGroup = await group({ orgId: f.p1.orgA, siteId: f.p1.siteA1, name: 'Front desk' });
    const unrestricted = await orgCaller(f.p1.id, f.p1.orgA);
    const restricted = await orgCaller(f.p1.id, f.p1.orgA, { siteIds: [f.p1.siteA1] });
    await createReport(unrestricted, 'Whole org author', [siteGroup]);
    const own = await createReport(restricted, 'Front desk author', [siteGroup]);

    expect((await usage(unrestricted, siteGroup)).reports?.count).toBe(2);
    const data = await usage(restricted, siteGroup);
    expect(data.reports).toEqual({ count: 1, items: [{ id: own, name: 'Front desk author' }] });
  });

  runDb('a partner-wide group: the series and the standalone report; a partner user limited to one organization sees no series', async () => {
    const f = await seedTwoPartners();
    const wide = await group({ orgId: null, partnerId: f.p1.id, name: 'All laptops' });
    const partner = await partnerCaller(f.p1.id);
    const created = await partner.request('POST', '/reports/series', {
      name: 'Laptops monthly', type: 'device_inventory', schedule: 'monthly', format: 'csv',
      targetMode: 'selected', orgIds: [f.p1.orgA, f.p1.orgB], config: { filters: { groupIds: [wide] } },
    });
    if (created.status !== 201) throw new Error(`series create: ${created.status} ${await created.text()}`);
    const seriesId = (await created.json() as { series: { id: string } }).series.id;
    const standalone = await createReport(await orgCaller(f.p1.id, f.p1.orgB), 'Org B laptops', [wide]);

    // Another partner's series naming the same id (only reachable by a direct
    // write) is not this caller's to count.
    await getTestDb().insert(reportSeries).values({
      partnerId: f.p2.id, name: 'Other partner', type: 'device_inventory', schedule: 'monthly',
      config: { filters: { groupIds: [wide] } },
    });

    const full = await usage(partner, wide);
    expect(full.reportSeries).toEqual({ count: 1, items: [{ id: seriesId, name: 'Laptops monthly' }] });
    expect(full.reports).toEqual({ count: 1, items: [{ id: standalone, name: 'Org B laptops' }] });

    const limited = await usage(await partnerCaller(f.p1.id, [f.p1.orgA]), wide);
    expect(limited.reportSeries).toBeUndefined();
    const [childA] = await getTestDb().select({ id: reports.id }).from(reports)
      .where(eq(reports.orgId, f.p1.orgA));
    expect(limited.reports?.count).toBe(1);
    expect(limited.reports?.items.map((item) => item.id)).toEqual([childA!.id]);
  });
});
