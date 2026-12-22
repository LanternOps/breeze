/**
 * #14514 W08 — `GET /orgs/sites/:id/summary`: every section equals the row
 * total of the list its link opens, called with the same filter in the same
 * test; no second-partner row is counted; a section without its permission is
 * absent; a site-restricted user naming another site and an empty allowlist
 * get 403. Runs as `breeze_app` under forced RLS with real JWTs through the
 * real auth middleware and every destination route.
 */
import './setup';
import { randomBytes, randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { Hono } from 'hono';
import { eq, sql } from 'drizzle-orm';
import type { SiteSummary } from '@breeze/shared';
import { alertRoutes } from '../../routes/alerts';
import { configPolicyRoutes } from '../../routes/configurationPolicies';
import { deviceRoutes } from '../../routes/devices';
import { discoveryRoutes } from '../../routes/discovery';
import { orgRoutes } from '../../routes/orgs';
import { siteSummaryRoutes } from '../../routes/siteSummary';
import {
  alerts,
  configPolicyAssignments,
  configurationPolicies,
  organizationUsers,
} from '../../db/schema';
import { createAccessToken } from '../../services/jwt';
import {
  assignUserToOrganization,
  assignUserToPartner,
  createOrganization,
  createPartner,
  createRole,
  createSite,
  createUser,
  grantRolePermissions,
} from './db-utils';
import { insertDevices, insertManualAssets, insertNetworkAssets } from './deviceListQuery.fixtures';
import { getAppDb, getTestDb } from './setup';

const app = new Hono()
  .route('/orgs', orgRoutes)
  .route('/orgs', siteSummaryRoutes)
  .route('/devices', deviceRoutes)
  .route('/alerts', alertRoutes)
  .route('/discovery', discoveryRoutes)
  .route('/configuration-policies', configPolicyRoutes);

const runDb = it.runIf(!!process.env.DATABASE_URL);

type Grant = { resource: string; action: string };
const SITES_READ: Grant = { resource: 'sites', action: 'read' };
const DEVICES_READ: Grant = { resource: 'devices', action: 'read' };
const ALERTS_READ: Grant = { resource: 'alerts', action: 'read' };
const ALL_READS = [SITES_READ, DEVICES_READ, ALERTS_READ];

interface Caller {
  get(path: string): Promise<Response>;
  post(path: string, body: unknown): Promise<Response>;
}

function callerFor(token: string): Caller {
  const request = async (method: string, path: string, body?: unknown): Promise<Response> => app.request(path, {
    method,
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { get: (path) => request('GET', path), post: (path, body) => request('POST', path, body) };
}

async function token(user: { id: string; email: string }, roleId: string, scope: 'organization' | 'partner', partnerId: string, orgId: string | null) {
  return createAccessToken({
    sub: user.id, email: user.email, roleId, orgId, partnerId, scope,
    mfa: false, aep: 1, mep: 1, sid: randomUUID(),
  });
}

/** An organization user with `grants`; `siteIds` restricts it (an empty list: to no site). */
async function orgUser(partnerId: string, orgId: string, grants: Grant[], siteIds?: string[]): Promise<Caller> {
  const user = await createUser({ partnerId, orgId, email: `site-summary-${randomUUID()}@example.com` });
  const role = await createRole({ scope: 'organization', orgId });
  await grantRolePermissions(role.id, grants);
  await assignUserToOrganization(user.id, orgId, role.id);
  if (siteIds) {
    await getTestDb().update(organizationUsers).set({ siteIds }).where(eq(organizationUsers.userId, user.id));
  }
  return callerFor(await token(user, role.id, 'organization', partnerId, orgId));
}

async function partnerUser(partnerId: string, grants: Grant[]): Promise<Caller> {
  const user = await createUser({ partnerId, email: `site-summary-partner-${randomUUID()}@example.com` });
  const role = await createRole({ scope: 'partner', partnerId });
  await grantRolePermissions(role.id, grants);
  await assignUserToPartner(user.id, partnerId, role.id, 'all');
  return callerFor(await token(user, role.id, 'partner', partnerId, null));
}

const topologyKey = () => `topology:${randomBytes(32).toString('hex')}`;

async function policy(owner: { orgId: string | null; partnerId: string | null }, level: 'site', targetId: string) {
  const [row] = await getTestDb().insert(configurationPolicies)
    .values({ orgId: owner.orgId, partnerId: owner.partnerId, name: `site summary ${randomUUID()}`, status: 'active' })
    .returning({ id: configurationPolicies.id });
  await getTestDb().insert(configPolicyAssignments).values({ configPolicyId: row!.id, level, targetId, priority: 0 });
}

/**
 * One partner, one organization, sites A and B with different counts so a
 * swapped site shows. Each site has rows every list excludes (decommissioned
 * and Quick Support agents, a retired manual asset, a resolved alert) and an
 * alert whose origin device sits at the other site.
 */
async function seedTenant() {
  const partner = await createPartner();
  const org = await createOrganization({ partnerId: partner.id });
  const siteA = await createSite({ orgId: org.id });
  const siteB = await createSite({ orgId: org.id });

  const [devA] = await insertDevices([
    { orgId: org.id, siteId: siteA.id },
    { orgId: org.id, siteId: siteA.id },
    { orgId: org.id, siteId: siteA.id, status: 'decommissioned' },
    { orgId: org.id, siteId: siteA.id, isEphemeral: true },
  ]);
  const [devB] = await insertDevices([{ orgId: org.id, siteId: siteB.id }]);

  await insertNetworkAssets([
    { orgId: org.id, siteId: siteA.id },
    { orgId: org.id, siteId: siteA.id },
    { orgId: org.id, siteId: siteA.id, approvalStatus: 'pending' },
    { orgId: org.id, siteId: siteB.id, approvalStatus: 'dismissed' },
  ]);
  await insertManualAssets([
    { orgId: org.id, siteId: siteA.id },
    { orgId: org.id, siteId: siteA.id, retiredAt: new Date() },
    { orgId: org.id, siteId: siteB.id },
    { orgId: org.id, siteId: siteB.id },
  ]);

  const base = { orgId: org.id, message: 'site summary' };
  await getTestDb().insert(alerts).values([
    { ...base, deviceId: devA!, status: 'active' as const, severity: 'critical' as const, title: 'A device' },
    { ...base, deviceId: devB!, ownerKind: 'topology_site' as const, topologySiteId: siteA.id, topologySourceKey: topologyKey(),
      status: 'acknowledged' as const, severity: 'high' as const, title: 'A topology' },
    { ...base, deviceId: devA!, status: 'active' as const, severity: 'medium' as const, title: 'A medium' },
    { ...base, deviceId: devA!, status: 'resolved' as const, severity: 'critical' as const, title: 'A resolved' },
    { ...base, deviceId: devB!, status: 'active' as const, severity: 'high' as const, title: 'B device' },
    { ...base, deviceId: devA!, ownerKind: 'topology_site' as const, topologySiteId: siteB.id, topologySourceKey: topologyKey(),
      status: 'active' as const, severity: 'critical' as const, title: 'B topology' },
  ]);

  await policy({ orgId: org.id, partnerId: null }, 'site', siteA.id);
  await policy({ orgId: null, partnerId: partner.id }, 'site', siteA.id);
  await policy({ orgId: org.id, partnerId: null }, 'site', siteB.id);

  return { partner, org, siteA, siteB };
}

type Tenant = Awaited<ReturnType<typeof seedTenant>>;

async function summary(caller: Caller, siteId: string) {
  const response = await caller.get(`/orgs/sites/${siteId}/summary`);
  return { status: response.status, body: await response.json() as SiteSummary };
}

/** Each destination's row total, called with the filter the summary's link carries. */
async function destinationTotals(caller: Caller, site: { id: string; orgId: string }) {
  const deviceTotal = async (cls: 'agent' | 'network' | 'manual') => {
    const response = await caller.post('/devices/query', {
      scope: { orgIds: [site.orgId] },
      class: cls,
      filter: { operator: 'AND', conditions: [{ field: 'siteId', operator: 'equals', value: site.id }] },
      page: 1,
      pageSize: 200,
    });
    expect(response.status, `devices ${cls}`).toBe(200);
    const body = await response.json() as { data: unknown[]; pagination: { total: number } };
    expect(body.pagination.total, `devices ${cls} total equals rows`).toBe(body.data.length);
    return body.pagination.total;
  };
  const alertTotal = async (severity?: string) => {
    const response = await caller.get(`/alerts?siteId=${site.id}&status=active,acknowledged${severity ? `&severity=${severity}` : ''}&limit=100`);
    expect(response.status, `alerts ${severity ?? 'open'}`).toBe(200);
    const body = await response.json() as { data: unknown[]; pagination: { total: number } };
    expect(body.pagination.total).toBe(body.data.length);
    return body.pagination.total;
  };
  const assets = await caller.get(`/discovery/assets?orgId=${site.orgId}&siteId=${site.id}`);
  expect(assets.status, 'discovery assets').toBe(200);
  const policies = await caller.get(`/configuration-policies/assignments/target?level=site&targetId=${site.id}`);
  expect(policies.status, 'policy assignments').toBe(200);
  return {
    devices: { agent: await deviceTotal('agent'), network: await deviceTotal('network'), manual: await deviceTotal('manual') },
    alerts: { open: await alertTotal(), critical: await alertTotal('critical'), high: await alertTotal('high') },
    discoveredAssets: { total: ((await assets.json()) as { data: unknown[] }).data.length },
    policies: { assignedHere: ((await policies.json()) as { data: unknown[] }).data.length },
  };
}

async function fixture() {
  const tenant = await seedTenant();
  const foreign = await seedTenant();
  return { ...tenant, foreign };
}

function expectedA(includePartnerPolicy: boolean) {
  return {
    devices: { agent: 2, network: 2, manual: 1 },
    alerts: { open: 3, critical: 1, high: 1 },
    discoveredAssets: { total: 3 },
    policies: { assignedHere: includePartnerPolicy ? 2 : 1 },
  };
}

describe('GET /orgs/sites/:id/summary (#14514 W08)', () => {
  runDb('runs as the unprivileged application role', async () => {
    const roles = await getAppDb().execute(sql`SELECT current_user AS role, rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user`);
    expect(roles[0]).toMatchObject({ role: 'breeze_app', rolsuper: false, rolbypassrls: false });
  });

  runDb('each section equals the row total of its destination with the same filter (organization user)', async () => {
    const f = await fixture();
    const caller = await orgUser(f.partner.id, f.org.id, ALL_READS);
    for (const site of [f.siteA, f.siteB]) {
      const { status, body } = await summary(caller, site.id);
      expect(status).toBe(200);
      const totals = await destinationTotals(caller, site);
      expect(body).toEqual({ siteId: site.id, orgId: f.org.id, ...totals });
    }
    // Not vacuous: site A's counts are the seeded ones, and differ from B's.
    const a = await summary(caller, f.siteA.id);
    const seeded = expectedA(true);
    expect(a.body).toMatchObject({ devices: seeded.devices, alerts: seeded.alerts, discoveredAssets: seeded.discoveredAssets });
    const b = await summary(caller, f.siteB.id);
    expect(b.body).toMatchObject({
      devices: { agent: 1, network: 0, manual: 2 },
      alerts: { open: 2, critical: 1, high: 1 },
      discoveredAssets: { total: 1 },
      policies: { assignedHere: 1 },
    });
  });

  runDb('each section equals the row total of its destination (partner user, every organization)', async () => {
    const f = await fixture();
    const caller = await partnerUser(f.partner.id, ALL_READS);
    for (const site of [f.siteA, f.siteB]) {
      const { status, body } = await summary(caller, site.id);
      expect(status).toBe(200);
      expect(body).toEqual({ siteId: site.id, orgId: f.org.id, ...(await destinationTotals(caller, site)) });
    }
    expect((await summary(caller, f.siteA.id)).body).toMatchObject(expectedA(true));
  });

  runDb('a site-restricted user: its site matches its destinations; the other site is 403, as GET /orgs/sites/:id', async () => {
    const f = await fixture();
    const caller = await orgUser(f.partner.id, f.org.id, ALL_READS, [f.siteA.id]);
    const { status, body } = await summary(caller, f.siteA.id);
    expect(status).toBe(200);
    expect(body).toEqual({ siteId: f.siteA.id, orgId: f.org.id, ...(await destinationTotals(caller, f.siteA)) });

    const other = await caller.get(`/orgs/sites/${f.siteB.id}/summary`);
    expect(other.status).toBe(403);
    expect((await caller.get(`/orgs/sites/${f.siteB.id}`)).status).toBe(403);
  });

  runDb('an empty allowlist gets 403 for every site', async () => {
    const f = await fixture();
    const caller = await orgUser(f.partner.id, f.org.id, ALL_READS, []);
    for (const site of [f.siteA, f.siteB]) {
      expect((await caller.get(`/orgs/sites/${site.id}/summary`)).status, site.id).toBe(403);
      expect((await caller.get(`/orgs/sites/${site.id}`)).status, site.id).toBe(403);
    }
  });

  runDb('no second-partner row is counted, and naming the other partner\'s site answers as GET /orgs/sites/:id', async () => {
    const f = await fixture();
    const caller = await partnerUser(f.partner.id, ALL_READS);
    const foreignCaller = await partnerUser(f.foreign.partner.id, ALL_READS);
    // Both tenants have the same shape: each sees exactly its own seeded counts.
    expect((await summary(caller, f.siteA.id)).body).toMatchObject(expectedA(true));
    expect((await summary(foreignCaller, f.foreign.siteA.id)).body).toMatchObject(expectedA(true));
    for (const [who, site] of [[caller, f.foreign.siteA], [foreignCaller, f.siteA]] as const) {
      const response = await who.get(`/orgs/sites/${site.id}/summary`);
      expect(response.status).toBe((await who.get(`/orgs/sites/${site.id}`)).status);
      expect([403, 404]).toContain(response.status);
    }
  });

  runDb('a user without alerts:read gets no alerts key; without devices:read no devices, discoveredAssets or policies', async () => {
    const f = await fixture();
    const noAlerts = await orgUser(f.partner.id, f.org.id, [SITES_READ, DEVICES_READ]);
    const a = await summary(noAlerts, f.siteA.id);
    expect(a.status).toBe(200);
    expect(a.body).not.toHaveProperty('alerts');
    expect(a.body.devices).toEqual(expectedA(true).devices);

    const noDevices = await orgUser(f.partner.id, f.org.id, [SITES_READ, ALERTS_READ]);
    const b = await summary(noDevices, f.siteA.id);
    expect(b.status).toBe(200);
    expect(Object.keys(b.body).sort()).toEqual(['alerts', 'orgId', 'siteId']);

    const sitesOnly = await orgUser(f.partner.id, f.org.id, [SITES_READ]);
    expect((await summary(sitesOnly, f.siteA.id)).body).toEqual({ siteId: f.siteA.id, orgId: f.org.id });
    expect((await orgUser(f.partner.id, f.org.id, [DEVICES_READ, ALERTS_READ]).then((c) => c.get(`/orgs/sites/${f.siteA.id}/summary`))).status).toBe(403);
  });

  runDb('a non-uuid id and an unknown site are 404', async () => {
    const f = await fixture();
    const caller = await orgUser(f.partner.id, f.org.id, ALL_READS);
    expect((await caller.get('/orgs/sites/not-a-site/summary')).status).toBe(404);
    expect((await caller.get(`/orgs/sites/${randomUUID()}/summary`)).status).toBe(404);
  });
});
