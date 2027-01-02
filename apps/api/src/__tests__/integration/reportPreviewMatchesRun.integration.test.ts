import './setup';
import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';
import { alerts, deviceMetrics, deviceSoftware, devices, manualAssets, organizationUsers, reportRuns, softwareInventory } from '../../db/schema';
import { reportRoutes } from '../../routes/reports';
import { createAccessToken } from '../../services/jwt';
import {
  assignUserToOrganization, createIntegrationTestClient, createOrganization, createRole, createSite, createUser, grantRolePermissions,
} from './db-utils';
import { getTestDb } from './setup';

/**
 * The preview of the report builder shows the first rows of the run that the
 * same configuration gives, and that run's row count. Through the real routes,
 * on real Postgres under breeze_app: two organizations, two sites each, a
 * partner user who sees everything and a user of one site.
 */
const DAY = 24 * 60 * 60 * 1000;
const PREVIEW_ROWS = 2;
type Rows = Record<string, unknown>[];
type Preview = { data: { rows: Rows; rowCount: number }; storedScopeDiffers?: boolean };

const CONFIGS: [string, Record<string, unknown>][] = [
  ['device_inventory', { filters: { osTypes: ['linux'] } }],
  ['device_inventory', { filters: { includeManualAssets: false } }],
  ['device_inventory', {}],
  ['software_inventory', {}],
  ['alert_summary', { filters: { severity: ['critical'] }, dateRange: { preset: 'last_30_days' } }],
  ['alert_summary', {}],
  ['compliance', {}],
  ['performance', { dateRange: { preset: 'last_7_days' } }],
];

async function fixture() {
  const app = new Hono();
  app.route('/reports', reportRoutes);
  const partner = await createIntegrationTestClient(app, { scope: 'partner' });
  const seed = getTestDb();
  const orgA = partner.env.organization;
  const orgB = await createOrganization({ partnerId: partner.env.partner.id });
  const siteA1 = partner.env.site;
  const siteA2 = await createSite({ orgId: orgA.id });
  const places = [
    { org: orgA, site: siteA1, name: 'a1' }, { org: orgA, site: siteA2, name: 'a2' },
    { org: orgB, site: await createSite({ orgId: orgB.id }), name: 'b1' },
    { org: orgB, site: await createSite({ orgId: orgB.id }), name: 'b2' },
  ];
  for (const { org, site, name } of places) {
    await seed.insert(manualAssets).values({ orgId: org.id, siteId: site.id, name: `asset-${name}` });
    for (const n of [1, 2, 3]) {
      const [device] = await seed.insert(devices).values({
        orgId: org.id, siteId: site.id, agentId: randomUUID(), hostname: `pc-${name}-${n}`, osType: n === 3 ? 'windows' : 'linux',
        osVersion: '1', architecture: 'amd64', agentVersion: '1', lastSeenAt: new Date(),
      }).returning();
      const base = { orgId: org.id, deviceId: device!.id };
      // Both software tables, so the test does not depend on which one the report reads.
      await seed.insert(deviceSoftware).values({ deviceId: device!.id, name: `app-${name}-${n}`, version: '1' });
      await seed.insert(softwareInventory).values({ ...base, name: `app-${name}-${n}`, version: '1' });
      await seed.insert(deviceMetrics).values({
        ...base, timestamp: new Date(Date.now() - DAY), cpuPercent: 10 * n, ramPercent: 20, ramUsedMb: 100, diskPercent: 30, diskUsedGb: 5,
      });
      await seed.insert(alerts).values([
        { ...base, severity: 'critical', status: 'active', title: `recent-${name}-${n}`, triggeredAt: new Date(Date.now() - n * DAY) },
        { ...base, severity: 'critical', status: 'active', title: `old-${name}-${n}`, triggeredAt: new Date(Date.now() - (40 + n) * DAY) },
        { ...base, severity: 'low', status: 'active', title: `low-${name}-${n}`, triggeredAt: new Date(Date.now() - (5 + n) * DAY) },
      ]);
    }
  }

  // A user of organization A who may see site A1 only.
  const user = await createUser({ partnerId: partner.env.partner.id, orgId: orgA.id });
  const role = await createRole({ scope: 'organization', orgId: orgA.id });
  await grantRolePermissions(role.id, [{ resource: '*', action: '*' }]);
  await assignUserToOrganization(user.id, orgA.id, role.id);
  await seed.update(organizationUsers).set({ siteIds: [siteA1.id] }).where(eq(organizationUsers.userId, user.id));
  const token = await createAccessToken({
    sub: user.id, email: user.email, roleId: role.id, orgId: orgA.id, partnerId: partner.env.partner.id,
    scope: 'organization', mfa: false, aep: 1, mep: 1, sid: randomUUID(),
  });
  const siteUser = async (path: string, body?: unknown) => app.request(path, {
    method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body ?? {}),
  });
  return { post: partner.post, siteUser, orgA, orgB };
}

type Post = (path: string, body?: unknown) => Promise<Response>;

async function preview(post: Post, body: Record<string, unknown>): Promise<Preview> {
  const res = await post('/reports/generate', { ...body, previewRows: PREVIEW_ROWS });
  const payload = await res.json();
  expect(res.status, JSON.stringify(payload)).toBe(200);
  return payload as Preview;
}

async function save(post: Post, body: Record<string, unknown>): Promise<string> {
  const res = await post('/reports', { name: 'R', ...body });
  const payload = await res.json() as { id: string };
  expect(res.status, JSON.stringify(payload)).toBe(201);
  return payload.id;
}

async function run(post: Post, reportId: string): Promise<{ rows: Rows; rowCount: number | null }> {
  const res = await post(`/reports/${reportId}/generate`);
  const payload = await res.json() as { runId: string };
  expect(res.status, JSON.stringify(payload)).toBe(200);
  const [row] = await getTestDb().select().from(reportRuns).where(eq(reportRuns.id, payload.runId));
  return { rows: (row!.result as { rows: Rows }).rows, rowCount: row!.rowCount };
}

const matches = (shown: Preview, made: { rows: Rows; rowCount: number | null }) => {
  expect(shown.data.rows).toEqual(made.rows.slice(0, PREVIEW_ROWS));
  expect(shown.data.rowCount).toBe(made.rowCount);
  expect(made.rows.length).toBeGreaterThan(0);
};

describe('a preview shows the first rows of the run made from the same configuration', () => {
  it.each(CONFIGS)('%s %j', async (type, config) => {
    const f = await fixture();
    const counts: (number | null)[] = [];
    for (const [post, orgId] of [[f.post, f.orgA.id], [f.post, f.orgB.id], [f.siteUser, f.orgA.id]] as const) {
      // A new report: what saving would store.
      const body = { type, config, orgId };
      const before = await preview(post, body);
      const reportId = await save(post, body);
      const made = await run(post, reportId);
      matches(before, made);
      counts.push(made.rowCount);
      // The same report once it is saved.
      const after = await preview(post, { ...body, reportId });
      matches(after, made);
      expect(after.storedScopeDiffers).toBe(false);
      const assets = made.rows.filter((row) => String(row.hostname).startsWith('asset-'));
      expect(assets.length > 0).toBe(type === 'device_inventory' && Object.keys(config).length === 0);
      // Nothing of the other organization.
      expect(JSON.stringify(made.rows)).not.toMatch(orgId === f.orgA.id ? /(pc|app|asset|recent|old|low)-b\d/ : /(pc|app|asset|recent|old|low)-a\d/);
    }
    // The user of one of two equal sites gets half of the organization.
    expect(counts[2]! * 2).toBe(counts[0]);
  });

  it('a report saved by the user of one site keeps that site for a viewer who sees both', async () => {
    const f = await fixture();
    const body = { type: 'device_inventory', config: {}, orgId: f.orgA.id };
    const reportId = await save(f.siteUser, body);
    const shown = await preview(f.post, { ...body, reportId });
    matches(shown, await run(f.post, reportId));
    expect(shown.data.rowCount).toBe(4); // three devices and one asset of site A1
    expect(shown.storedScopeDiffers).toBe(true);
    // The same choices as a new report of this viewer cover both sites.
    expect((await preview(f.post, body)).data.rowCount).toBe(8);
  });

  it('a report of the other site or organization cannot be named by a user who may not open it', async () => {
    const f = await fixture();
    const everySite = await save(f.post, { type: 'device_inventory', config: {}, orgId: f.orgA.id });
    const other = await save(f.post, { type: 'device_inventory', config: {}, orgId: f.orgB.id });
    for (const reportId of [everySite, other]) {
      const res = await f.siteUser('/reports/generate', { type: 'device_inventory', config: {}, reportId, previewRows: PREVIEW_ROWS });
      expect(res.status).toBe(404);
    }
  });
});
