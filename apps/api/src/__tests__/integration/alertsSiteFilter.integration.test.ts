/**
 * #14520 — `GET /alerts?siteId=` and `GET /alerts/summary?siteId=` return only
 * alerts owned by that site: a topology alert by its topology site, a device
 * alert by its device's site. Runs as `breeze_app` under forced RLS with real
 * JWTs: two partners, two sites in one organization, a site-restricted
 * organization user and an empty allowlist.
 */
import './setup';
import { randomBytes, randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { Hono } from 'hono';
import { eq, sql } from 'drizzle-orm';
import { alertRoutes } from '../../routes/alerts';
import { alerts, devices, organizationUsers, partnerUsers } from '../../db/schema';
import { clearPermissionCache } from '../../services/permissions';
import { createIntegrationTestClient, createOrganization, createSite } from './db-utils';
import { getAppDb, getTestDb } from './setup';

const app = new Hono().route('/alerts', alertRoutes);
const runDb = it.runIf(!!process.env.DATABASE_URL);
const read = [{ resource: 'alerts', action: 'read' }];

type ListBody = { data: Array<{ id: string }>; pagination: { total: number } };
type SummaryBody = {
  total: number;
  bySeverity: Record<string, number>;
  openBySeverity: Record<string, number>;
  byStatus: Record<string, number>;
};

function topologyKey(): string {
  return `topology:${randomBytes(32).toString('hex')}`;
}

async function insertDevice(orgId: string, siteId: string) {
  const [row] = await getTestDb().insert(devices).values({
    orgId, siteId, agentId: randomUUID(), hostname: `site-filter-${randomUUID().slice(0, 8)}`,
    osType: 'linux', osVersion: 'test', architecture: 'x86_64', agentVersion: 'test',
  }).returning({ id: devices.id });
  return row!.id;
}

/**
 * One organization with sites A and B. Each site owns a device alert and a
 * topology alert whose origin device sits at the OTHER site, so a filter on
 * the origin device's site would swap them. Site A also has a resolved device
 * alert. A second partner has the same shape and must never appear.
 */
async function seedTenant(client: Awaited<ReturnType<typeof createIntegrationTestClient>>) {
  const { organization: org, site: siteA } = client.env;
  const siteB = await createSite({ orgId: org.id });
  const devA = await insertDevice(org.id, siteA.id);
  const devB = await insertDevice(org.id, siteB.id);
  const base = { orgId: org.id, message: 'site filter' };
  const [aDevice, aTopology, aResolved, bDevice, bTopology] = await getTestDb().insert(alerts).values([
    { ...base, deviceId: devA, status: 'active' as const, severity: 'critical' as const, title: 'A device' },
    { ...base, deviceId: devB, ownerKind: 'topology_site' as const, topologySiteId: siteA.id, topologySourceKey: topologyKey(),
      status: 'acknowledged' as const, severity: 'high' as const, title: 'A topology' },
    { ...base, deviceId: devA, status: 'resolved' as const, severity: 'low' as const, title: 'A resolved' },
    { ...base, deviceId: devB, status: 'active' as const, severity: 'critical' as const, title: 'B device' },
    { ...base, deviceId: devA, ownerKind: 'topology_site' as const, topologySiteId: siteB.id, topologySourceKey: topologyKey(),
      status: 'active' as const, severity: 'medium' as const, title: 'B topology' },
  ]).returning({ id: alerts.id });
  return {
    org, siteA, siteB,
    ids: {
      aDevice: aDevice!.id, aTopology: aTopology!.id, aResolved: aResolved!.id,
      bDevice: bDevice!.id, bTopology: bTopology!.id,
    },
  };
}

async function fixture(siteScope?: 'A' | 'empty') {
  const client = await createIntegrationTestClient(app, { scope: 'organization', rolePermissions: read });
  const tenant = await seedTenant(client);
  const foreign = await createIntegrationTestClient(app, { scope: 'organization', rolePermissions: read });
  const foreignTenant = await seedTenant(foreign);
  if (siteScope) {
    await getTestDb().update(organizationUsers)
      .set({ siteIds: siteScope === 'A' ? [tenant.siteA.id] : [] })
      .where(eq(organizationUsers.userId, client.env.user.id));
    await clearPermissionCache(client.env.user.id);
  }
  return { client, ...tenant, foreign, foreignTenant };
}

async function list(client: { get: (path: string) => Promise<Response> }, query: string) {
  const response = await client.get(`/alerts?${query}`);
  return { status: response.status, body: await response.json() as ListBody };
}

async function summary(client: { get: (path: string) => Promise<Response> }, query: string) {
  const response = await client.get(`/alerts/summary?${query}`);
  return { status: response.status, body: await response.json() as SummaryBody };
}

const ids = (body: ListBody) => body.data.map((a) => a.id).sort();

describe('alerts filtered by owning site (#14520)', () => {
  runDb('runs as the unprivileged application role', async () => {
    const roles = await getAppDb().execute(sql`SELECT current_user AS role, rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user`);
    expect(roles[0]).toMatchObject({ role: 'breeze_app', rolsuper: false, rolbypassrls: false });
  });

  runDb("siteId=A returns only A's alerts, both kinds", async () => {
    const f = await fixture();
    const { status, body } = await list(f.client, `siteId=${f.siteA.id}`);
    expect(status).toBe(200);
    expect(ids(body)).toEqual([f.ids.aDevice, f.ids.aTopology, f.ids.aResolved].sort());

    const b = await list(f.client, `siteId=${f.siteB.id}`);
    expect(ids(b.body)).toEqual([f.ids.bDevice, f.ids.bTopology].sort());
  });

  runDb('total equals rows', async () => {
    const f = await fixture();
    for (const query of [`siteId=${f.siteA.id}`, `siteId=${f.siteA.id}&status=active,acknowledged`, `siteId=${f.siteB.id}&status=active`]) {
      const { body } = await list(f.client, query);
      expect(body.pagination.total, query).toBe(body.data.length);
    }
    const open = await list(f.client, `siteId=${f.siteA.id}&status=active,acknowledged`);
    expect(ids(open.body)).toEqual([f.ids.aDevice, f.ids.aTopology].sort());
  });

  runDb('summary counts equal the list for status active,acknowledged', async () => {
    const f = await fixture();
    for (const site of [f.siteA, f.siteB]) {
      const open = await list(f.client, `siteId=${site.id}&status=active,acknowledged`);
      const all = await list(f.client, `siteId=${site.id}`);
      const { status, body } = await summary(f.client, `siteId=${site.id}`);
      expect(status).toBe(200);
      expect(body.byStatus.active! + body.byStatus.acknowledged!).toBe(open.body.pagination.total);
      expect(Object.values(body.openBySeverity).reduce((n, v) => n + v, 0)).toBe(open.body.pagination.total);
      expect(body.total).toBe(all.body.pagination.total);
    }
    const a = await summary(f.client, `siteId=${f.siteA.id}`);
    expect(a.body).toEqual({
      total: 3,
      bySeverity: { critical: 1, high: 0, medium: 0, low: 0, info: 0 },
      openBySeverity: { critical: 1, high: 1, medium: 0, low: 0, info: 0 },
      byStatus: { active: 1, acknowledged: 1, resolved: 1, suppressed: 0, dismissed: 0 },
      stale: 0,
    });
  });

  runDb('partner-2 alerts never appear', async () => {
    const f = await fixture();
    const foreignIds = Object.values(f.foreignTenant.ids);
    for (const site of [f.siteA, f.siteB]) {
      const { body } = await list(f.client, `siteId=${site.id}`);
      for (const id of foreignIds) expect(ids(body)).not.toContain(id);
    }
    // Naming the other partner's site, in either direction, finds no site at all.
    for (const [client, site] of [[f.client, f.foreignTenant.siteA], [f.foreign, f.siteA]] as const) {
      expect((await client.get(`/alerts?siteId=${site.id}`)).status).toBe(404);
      expect((await client.get(`/alerts/summary?siteId=${site.id}`)).status).toBe(404);
    }
    // The other partner still sees its own site's alerts.
    const own = await list(f.foreign, `siteId=${f.foreignTenant.siteA.id}`);
    expect(ids(own.body)).toEqual([f.foreignTenant.ids.aDevice, f.foreignTenant.ids.aTopology, f.foreignTenant.ids.aResolved].sort());
  });

  runDb('a restricted user naming site B gets 403', async () => {
    const f = await fixture('A');
    for (const path of ['/alerts', '/alerts/summary']) {
      const response = await f.client.get(`${path}?siteId=${f.siteB.id}`);
      expect(response.status, path).toBe(403);
      expect(await response.json()).toEqual({ error: 'Access to this site denied' });
    }
    // Naming the allowed site works, and matches the unfiltered restricted view.
    const allowed = await list(f.client, `siteId=${f.siteA.id}`);
    expect(allowed.status).toBe(200);
    expect(ids(allowed.body)).toEqual([f.ids.aDevice, f.ids.aTopology, f.ids.aResolved].sort());
    expect(allowed.body.pagination.total).toBe(3);
    expect((await summary(f.client, `siteId=${f.siteA.id}`)).body.total).toBe(3);
  });

  runDb('an empty allowlist with siteId gets 403', async () => {
    const f = await fixture('empty');
    for (const site of [f.siteA, f.siteB]) {
      for (const path of ['/alerts', '/alerts/summary']) {
        expect((await f.client.get(`${path}?siteId=${site.id}`)).status, `${path} ${site.id}`).toBe(403);
      }
    }
  });

  runDb('a partner caller: every organization, selected organizations, and an orgId naming another organization', async () => {
    const client = await createIntegrationTestClient(app, { scope: 'partner', rolePermissions: read });
    const tenant = await seedTenant(client);
    const otherOrg = await createOrganization({ partnerId: client.env.partner.id });
    const expectedA = [tenant.ids.aDevice, tenant.ids.aTopology, tenant.ids.aResolved].sort();

    // All-organizations view: no orgId, the site alone narrows.
    const all = await list(client, `siteId=${tenant.siteA.id}`);
    expect(all.status).toBe(200);
    expect(ids(all.body)).toEqual(expectedA);
    expect(all.body.pagination.total).toBe(3);
    expect((await summary(client, `siteId=${tenant.siteA.id}`)).body.total).toBe(3);

    // An orgId for a different organization than the site's matches nothing.
    const mismatched = await list(client, `orgId=${otherOrg.id}&siteId=${tenant.siteA.id}`);
    expect(mismatched.status).toBe(200);
    expect(mismatched.body).toMatchObject({ data: [], pagination: { total: 0 } });
    expect((await summary(client, `orgId=${otherOrg.id}&siteId=${tenant.siteA.id}`)).body.total).toBe(0);

    // A partner user limited to the other organization cannot name the site.
    await getTestDb().update(partnerUsers).set({ orgAccess: 'selected', orgIds: [otherOrg.id] })
      .where(eq(partnerUsers.userId, client.env.user.id));
    await clearPermissionCache(client.env.user.id);
    expect((await client.get(`/alerts?siteId=${tenant.siteA.id}`)).status).toBe(404);
    expect((await client.get(`/alerts/summary?siteId=${tenant.siteA.id}`)).status).toBe(404);
  });

  runDb('a non-uuid siteId is 400 and an unknown site is 404', async () => {
    const f = await fixture();
    expect((await f.client.get('/alerts?siteId=not-a-site')).status).toBe(400);
    expect((await f.client.get('/alerts/summary?siteId=not-a-site')).status).toBe(400);
    expect((await f.client.get(`/alerts?siteId=${randomUUID()}`)).status).toBe(404);
    expect((await f.client.get(`/alerts/summary?siteId=${randomUUID()}`)).status).toBe(404);
  });
});
