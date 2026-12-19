/**
 * Real bearer/PostgreSQL coverage for the one-site filter (`?siteId=`) on
 * GET /software-inventory and GET /software-inventory/:name/devices.
 * Requests use the production auth middleware and the unprivileged
 * application role; fixture writes use the privileged integration connection.
 *
 * Fixture: partner 1 owns one organization with sites A and B; partner 2 owns
 * its own organization and site. One title is installed on a device at A, a
 * device at B and the partner-2 device; a second title only at A.
 */
import './setup';

import { randomUUID } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';

import { getTestDb } from './setup';
import {
  createDevice,
  createOrganization,
  createSite,
  setupTestEnvironment,
  type TestEnvironment,
} from './db-utils';
import { organizationUsers, softwareInventory } from '../../db/schema';
import { softwareInventoryRoutes } from '../../routes/softwareInventory';
import { clearPermissionCache } from '../../services/permissions';

const runDb = it.runIf(!!process.env.DATABASE_URL);

function app(): Hono {
  const instance = new Hono();
  instance.route('/software-inventory', softwareInventoryRoutes);
  return instance;
}

async function setSiteCeiling(env: TestEnvironment, siteIds: string[] | null): Promise<void> {
  await getTestDb()
    .update(organizationUsers)
    .set({ siteIds })
    .where(and(
      eq(organizationUsers.userId, env.user.id),
      eq(organizationUsers.orgId, env.organization.id),
    ));
  await clearPermissionCache(env.user.id);
}

type ListBody = { data: Array<{ name: string; deviceCount: number }>; pagination: { total: number } };
type DrillBody = { data: Array<{ deviceId: string }>; pagination: { total: number } };

async function seed() {
  const suffix = randomUUID().slice(0, 8);
  // Organization user of partner 1, holding devices:read only.
  const org = await setupTestEnvironment({
    scope: 'organization',
    rolePermissions: [{ resource: 'devices', action: 'read' }],
  });
  const siteA = org.site;
  const siteB = await createSite({ orgId: org.organization.id, name: `Inventory site B ${suffix}` });
  // A second partner, reached through its own partner-scope user.
  const other = await setupTestEnvironment({
    scope: 'partner',
    rolePermissions: [{ resource: 'devices', action: 'read' }],
  });

  const deviceA1 = await createDevice({ orgId: org.organization.id, siteId: siteA.id, hostname: `inv-a1-${suffix}` });
  const deviceA2 = await createDevice({ orgId: org.organization.id, siteId: siteA.id, hostname: `inv-a2-${suffix}` });
  const deviceB = await createDevice({ orgId: org.organization.id, siteId: siteB.id, hostname: `inv-b-${suffix}` });
  const deviceOther = await createDevice({ orgId: other.organization.id, siteId: other.site.id, hostname: `inv-p2-${suffix}` });

  const shared = `shared-${suffix}`;
  const onlyA = `only-a-${suffix}`;
  const onlyB = `only-b-${suffix}`;
  await getTestDb().insert(softwareInventory).values([
    { orgId: org.organization.id, deviceId: deviceA1.id, name: shared, vendor: 'Vendor', version: '1.0' },
    { orgId: org.organization.id, deviceId: deviceB.id, name: shared, vendor: 'Vendor', version: '1.0' },
    { orgId: other.organization.id, deviceId: deviceOther.id, name: shared, vendor: 'Vendor', version: '1.0' },
    { orgId: org.organization.id, deviceId: deviceA2.id, name: onlyA, vendor: 'Vendor', version: '2.0' },
    { orgId: org.organization.id, deviceId: deviceB.id, name: onlyB, vendor: 'Vendor', version: '3.0' },
  ]);

  const get = (env: TestEnvironment, path: string) => app().request(`/software-inventory${path}`, {
    headers: { Authorization: `Bearer ${env.token}` },
  });

  return { org, other, siteA, siteB, deviceA1, deviceA2, deviceB, deviceOther, shared, onlyA, onlyB, suffix, get };
}

describe('software inventory ?siteId= — real bearer/PostgreSQL', () => {
  runDb('a title on both sites counts only site A devices; other titles stay on their site', async () => {
    const f = await seed();

    const res = await f.get(f.org, `?siteId=${f.siteA.id}&search=${f.suffix}&limit=50`);
    expect(res.status, await res.clone().text()).toBe(200);
    const body = await res.json() as ListBody;
    const byName = new Map(body.data.map((row) => [row.name, row.deviceCount]));

    expect(byName.get(f.shared)).toBe(1);
    expect(byName.get(f.onlyA)).toBe(1);
    expect(byName.has(f.onlyB)).toBe(false);
    expect(body.pagination.total).toBe(body.data.length);

    // Without siteId the organization-wide view is unchanged.
    const whole = await (await f.get(f.org, `?search=${f.suffix}&limit=50`)).json() as ListBody;
    expect(new Map(whole.data.map((row) => [row.name, row.deviceCount])).get(f.shared)).toBe(2);
  });

  runDb('the drill-down lists only site A devices', async () => {
    const f = await seed();

    const res = await f.get(f.org, `/${encodeURIComponent(f.shared)}/devices?siteId=${f.siteA.id}`);
    expect(res.status, await res.clone().text()).toBe(200);
    const body = await res.json() as DrillBody;
    expect(body.data.map((row) => row.deviceId)).toEqual([f.deviceA1.id]);
    expect(body.pagination.total).toBe(1);

    const siteB = await (await f.get(f.org, `/${encodeURIComponent(f.shared)}/devices?siteId=${f.siteB.id}`)).json() as DrillBody;
    expect(siteB.data.map((row) => row.deviceId)).toEqual([f.deviceB.id]);
  });

  runDb('the second partner\'s rows never appear, and neither side can name the other\'s site', async () => {
    const f = await seed();

    // Partner-2 user on its own site sees only its own device.
    const own = await f.get(f.other, `?siteId=${f.other.site.id}&search=${f.suffix}`);
    expect(own.status, await own.clone().text()).toBe(200);
    const ownBody = await own.json() as ListBody;
    expect(ownBody.data.map((row) => [row.name, row.deviceCount])).toEqual([[f.shared, 1]]);
    const ownDrill = await (await f.get(f.other, `/${encodeURIComponent(f.shared)}/devices?siteId=${f.other.site.id}`)).json() as DrillBody;
    expect(ownDrill.data.map((row) => row.deviceId)).toEqual([f.deviceOther.id]);

    // Naming a site of the other tenant is not found, on both routes.
    for (const [env, siteId] of [[f.other, f.siteA.id], [f.org, f.other.site.id]] as const) {
      expect((await f.get(env, `?siteId=${siteId}`)).status).toBe(404);
      expect((await f.get(env, `/${encodeURIComponent(f.shared)}/devices?siteId=${siteId}`)).status).toBe(404);
    }

    // Site A's read never carries the partner-2 device.
    const drill = await (await f.get(f.org, `/${encodeURIComponent(f.shared)}/devices?siteId=${f.siteA.id}`)).json() as DrillBody;
    expect(drill.data.map((row) => row.deviceId)).not.toContain(f.deviceOther.id);
  });

  runDb('an inventory row whose organization differs from the site\'s is never counted', async () => {
    const f = await seed();
    // Partner 2 reaches a second organization, so RLS alone would let this
    // row through; only the inventory-row organization pin keeps it out.
    const secondOrg = await createOrganization({ partnerId: f.other.partner.id });
    const mismatched = `mismatched-org-${f.suffix}`;
    await getTestDb().insert(softwareInventory).values({
      orgId: secondOrg.id, deviceId: f.deviceOther.id, name: mismatched, vendor: 'Vendor', version: '1.0',
    });

    // Without siteId the row is visible: the fixture really is readable.
    const whole = await (await f.get(f.other, `?search=${mismatched}`)).json() as ListBody;
    expect(whole.data.map((row) => row.name)).toEqual([mismatched]);

    const site = await f.get(f.other, `?siteId=${f.other.site.id}&search=${mismatched}`);
    expect(site.status, await site.clone().text()).toBe(200);
    expect((await site.json() as ListBody).data).toEqual([]);
    const drill = await (await f.get(f.other, `/${encodeURIComponent(mismatched)}/devices?siteId=${f.other.site.id}`)).json() as DrillBody;
    expect(drill).toMatchObject({ data: [], pagination: { total: 0 } });
  });

  runDb('a restricted user naming site B gets 403; an empty allowlist gets 403; site A still reads', async () => {
    const f = await seed();

    await setSiteCeiling(f.org, [f.siteA.id]);
    expect((await f.get(f.org, `?siteId=${f.siteB.id}`)).status).toBe(403);
    expect((await f.get(f.org, `/${encodeURIComponent(f.shared)}/devices?siteId=${f.siteB.id}`)).status).toBe(403);
    const allowed = await f.get(f.org, `?siteId=${f.siteA.id}&search=${f.suffix}`);
    expect(allowed.status, await allowed.clone().text()).toBe(200);
    const allowedBody = await allowed.json() as ListBody;
    expect(new Map(allowedBody.data.map((row) => [row.name, row.deviceCount])).get(f.shared)).toBe(1);

    await setSiteCeiling(f.org, []);
    expect((await f.get(f.org, `?siteId=${f.siteA.id}`)).status).toBe(403);
    expect((await f.get(f.org, `/${encodeURIComponent(f.shared)}/devices?siteId=${f.siteA.id}`)).status).toBe(403);
  });

  runDb('a non-uuid siteId is 400; a site outside the requested ?orgId= is 404', async () => {
    const f = await seed();

    expect((await f.get(f.org, '?siteId=not-a-uuid')).status).toBe(400);
    expect((await f.get(f.org, `?orgId=${f.org.organization.id}&siteId=${f.siteA.id}`)).status).toBe(200);
    expect((await f.get(f.org, `/${encodeURIComponent(f.shared)}/devices?siteId=not-a-uuid`)).status).toBe(400);

    // Partner 2 reaches two organizations; a site of the second named with
    // ?orgId= of the first is not found rather than read across.
    const secondOrg = await createOrganization({ partnerId: f.other.partner.id });
    const secondSite = await createSite({ orgId: secondOrg.id, name: `Inventory second org ${f.suffix}` });
    expect((await f.get(f.other, `?siteId=${secondSite.id}`)).status).toBe(200);
    expect((await f.get(f.other, `?orgId=${f.other.organization.id}&siteId=${secondSite.id}`)).status).toBe(404);
    expect((await f.get(f.other, `/${encodeURIComponent(f.shared)}/devices?orgId=${f.other.organization.id}&siteId=${secondSite.id}`)).status).toBe(404);
  });
});
