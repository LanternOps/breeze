import './setup';

import { randomUUID } from 'crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import { Hono } from 'hono';
import { sql } from 'drizzle-orm';
import { orgRoutes } from '../../routes/orgs';
import { backupRoutes } from '../../routes/backup';
import { createAccessToken, type TokenPayload } from '../../services/jwt';
import { buildDbAccessContext } from '../../middleware/auth';
import { db, withDbAccessContext } from '../../db';
import { backupJobs } from '../../db/schema';
import {
  configPolicyAssignments,
  configPolicyBackupSettings,
  configPolicyFeatureLinks,
  configurationPolicies,
} from '../../db/schema/configurationPolicies';
import { getTestDb } from './setup';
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

/**
 * #13578 — organization-scope users read their OWN organization without
 * organizations:read, through the real authMiddleware, requirePermission,
 * getUserPermissions and the request DB context (`breeze_app`, forced RLS).
 *
 * Roles mirror the built-in ones: an "admin" holding backup:read and
 * devices:read, a "viewer" holding devices:read only; neither holds
 * organizations:read. A second organization of the same partner is the
 * cross-organization target. The partner users show partner scope is
 * unchanged both ways.
 */

type Client = (path: string) => Promise<{ status: number; body: any }>;

function buildApp(): Hono {
  const app = new Hono();
  app.route('/orgs', orgRoutes);
  app.route('/backup', backupRoutes);
  return app;
}

async function clientFor(
  app: Hono,
  opts: { userId: string; email: string; roleId: string; orgId: string | null; partnerId: string; scope: 'organization' | 'partner' },
): Promise<Client> {
  const payload: Omit<TokenPayload, 'type'> = {
    sub: opts.userId,
    email: opts.email,
    roleId: opts.roleId,
    orgId: opts.orgId,
    partnerId: opts.partnerId,
    scope: opts.scope,
    mfa: true,
    aep: 1,
    mep: 1,
    sid: randomUUID(),
  };
  const token = await createAccessToken(payload);
  return async (path: string) => {
    const res = await app.request(path, { headers: { Authorization: `Bearer ${token}` } });
    const text = await res.text();
    let body: unknown = text;
    try { body = JSON.parse(text); } catch { /* non-JSON error body */ }
    return { status: res.status, body };
  };
}

interface Fixture {
  app: Hono;
  partnerId: string;
  orgA: { id: string; name: string; slug: string };
  orgB: string;
  siteA1: string;
  siteA2: string;
  cfgA: string;
  devA1: string;
  devA2: string;
  devB: string;
  jobs: { a1: string; a2: string; b: string };
  vaults: { a1: string; a2: string; b: string };
  slaA: string;
  groups: { a1: string; a2: string; orgWide: string };
  admin: Client;
  siteAdmin: Client;
  viewer: Client;
  partnerTech: Client;
  partnerReader: Client;
  adminCtx: { userId: string; orgId: string; partnerId: string };
}

async function insertDevice(orgId: string, siteId: string): Promise<string> {
  const id = randomUUID();
  await getTestDb().execute(sql`
    INSERT INTO devices (id, org_id, site_id, agent_id, hostname, os_type, os_version, architecture, agent_version)
    VALUES (${id}, ${orgId}, ${siteId}, ${`agent-${randomUUID()}`}, ${`host-${id.slice(0, 8)}`}, 'windows', '11', 'amd64', '2.0.0')
  `);
  return id;
}

async function insertJob(orgId: string, configId: string, deviceId: string, status = 'completed'): Promise<string> {
  const id = randomUUID();
  await getTestDb().execute(sql`
    INSERT INTO backup_jobs (id, org_id, config_id, device_id, status, type)
    VALUES (${id}, ${orgId}, ${configId}, ${deviceId}, ${status}, 'manual')
  `);
  return id;
}

async function seed(): Promise<Fixture> {
  const app = buildApp();
  const partner = await createPartner();
  const orgA = await createOrganization({ partnerId: partner.id });
  const orgB = await createOrganization({ partnerId: partner.id });
  await getTestDb().execute(sql`
    UPDATE organizations
    SET settings = ${JSON.stringify({
      security: { sessionTimeout: 45, ipAllowlist: ['203.0.113.0/24'] },
      notifications: { emailRecipients: ['ops@example.com'] },
    })}::jsonb
    WHERE id = ${orgA.id}
  `);
  const [orgARow] = await getTestDb().execute<{ name: string; slug: string }>(sql`
    SELECT name, slug FROM organizations WHERE id = ${orgA.id}
  `);

  const siteA1 = (await createSite({ orgId: orgA.id, name: 'Site A1' })).id;
  const siteA2 = (await createSite({ orgId: orgA.id, name: 'Site A2' })).id;
  const siteB = (await createSite({ orgId: orgB.id, name: 'Site B' })).id;
  const devA1 = await insertDevice(orgA.id, siteA1);
  const devA2 = await insertDevice(orgA.id, siteA2);
  const devB = await insertDevice(orgB.id, siteB);

  const cfgA = randomUUID();
  const cfgB = randomUUID();
  await getTestDb().execute(sql`
    INSERT INTO backup_configs (id, org_id, name, type, provider, provider_config) VALUES
      (${cfgA}, ${orgA.id}, 'A config', 'file', 'local', '{}'::jsonb),
      (${cfgB}, ${orgB.id}, 'B config', 'file', 'local', '{}'::jsonb)
  `);
  const jobs = {
    a1: await insertJob(orgA.id, cfgA, devA1),
    a2: await insertJob(orgA.id, cfgA, devA2),
    b: await insertJob(orgB.id, cfgB, devB),
  };
  const vaults = { a1: randomUUID(), a2: randomUUID(), b: randomUUID() };
  await getTestDb().execute(sql`
    INSERT INTO local_vaults (id, org_id, device_id, vault_path) VALUES
      (${vaults.a1}, ${orgA.id}, ${devA1}, 'D:\\vault-a1'),
      (${vaults.a2}, ${orgA.id}, ${devA2}, 'D:\\vault-a2'),
      (${vaults.b}, ${orgB.id}, ${devB}, 'D:\\vault-b')
  `);
  // Device groups the A SLA also targets: one per site and one org-wide (no site).
  const groups = { a1: randomUUID(), a2: randomUUID(), orgWide: randomUUID() };
  await getTestDb().execute(sql`
    INSERT INTO device_groups (id, org_id, site_id, name) VALUES
      (${groups.a1}, ${orgA.id}, ${siteA1}, 'Group A1'),
      (${groups.a2}, ${orgA.id}, ${siteA2}, 'Group A2'),
      (${groups.orgWide}, ${orgA.id}, NULL, 'Group A org-wide')
  `);
  const slaA = randomUUID();
  await getTestDb().execute(sql`
    INSERT INTO backup_sla_configs (id, org_id, name, rpo_target_minutes, rto_target_minutes, target_devices, target_groups) VALUES
      (${slaA}, ${orgA.id}, 'A SLA', 60, 120, ${JSON.stringify([devA1, devA2])}::jsonb, ${JSON.stringify([groups.a1, groups.a2, groups.orgWide])}::jsonb),
      (${randomUUID()}, ${orgB.id}, 'B SLA', 60, 120, ${JSON.stringify([devB])}::jsonb, '[]'::jsonb)
  `);

  const adminRole = await createRole({ scope: 'organization', orgId: orgA.id });
  await grantRolePermissions(adminRole.id, [
    { resource: 'backup', action: 'read' },
    { resource: 'devices', action: 'read' },
  ]);
  const viewerRole = await createRole({ scope: 'organization', orgId: orgA.id });
  await grantRolePermissions(viewerRole.id, [{ resource: 'devices', action: 'read' }]);

  const admin = await createUser({ partnerId: partner.id, orgId: orgA.id, email: `a-${randomUUID()}@example.com` });
  await assignUserToOrganization(admin.id, orgA.id, adminRole.id);
  const siteAdmin = await createUser({ partnerId: partner.id, orgId: orgA.id, email: `s-${randomUUID()}@example.com` });
  await assignUserToOrganization(siteAdmin.id, orgA.id, adminRole.id);
  await getTestDb().execute(sql`
    UPDATE organization_users SET site_ids = ARRAY[${siteA1}]::uuid[]
    WHERE user_id = ${siteAdmin.id} AND org_id = ${orgA.id}
  `);
  const viewer = await createUser({ partnerId: partner.id, orgId: orgA.id, email: `v-${randomUUID()}@example.com` });
  await assignUserToOrganization(viewer.id, orgA.id, viewerRole.id);

  const partnerTechRole = await createRole({ scope: 'partner', partnerId: partner.id });
  await grantRolePermissions(partnerTechRole.id, [
    { resource: 'backup', action: 'read' },
    { resource: 'devices', action: 'read' },
  ]);
  const partnerReaderRole = await createRole({ scope: 'partner', partnerId: partner.id });
  await grantRolePermissions(partnerReaderRole.id, [
    { resource: 'organizations', action: 'read' },
    { resource: 'backup', action: 'read' },
  ]);
  const partnerTech = await createUser({ partnerId: partner.id, email: `pt-${randomUUID()}@example.com` });
  await assignUserToPartner(partnerTech.id, partner.id, partnerTechRole.id, 'all');
  const partnerReader = await createUser({ partnerId: partner.id, email: `pr-${randomUUID()}@example.com` });
  await assignUserToPartner(partnerReader.id, partner.id, partnerReaderRole.id, 'all');

  const org = (u: { id: string; email: string }, roleId: string) =>
    clientFor(app, { userId: u.id, email: u.email, roleId, orgId: orgA.id, partnerId: partner.id, scope: 'organization' });
  const part = (u: { id: string; email: string }, roleId: string) =>
    clientFor(app, { userId: u.id, email: u.email, roleId, orgId: null, partnerId: partner.id, scope: 'partner' });

  return {
    app,
    partnerId: partner.id,
    orgA: { id: orgA.id, name: orgARow!.name, slug: orgARow!.slug },
    orgB: orgB.id,
    siteA1,
    siteA2,
    cfgA,
    devA1,
    devA2,
    devB,
    jobs,
    vaults,
    slaA,
    groups,
    admin: await org(admin, adminRole.id),
    siteAdmin: await org(siteAdmin, adminRole.id),
    viewer: await org(viewer, viewerRole.id),
    partnerTech: await part(partnerTech, partnerTechRole.id),
    partnerReader: await part(partnerReader, partnerReaderRole.id),
    adminCtx: { userId: admin.id, orgId: orgA.id, partnerId: partner.id },
  };
}

describe('organization users read their own organization without organizations:read (#13578, real Postgres)', () => {
  let f: Fixture;
  beforeEach(async () => {
    f = await seed();
  });

  it('premise: RLS in an organization user\'s request context sees only its own org\'s backup jobs', async () => {
    // The production builder authMiddleware uses for the request context.
    const ctx = buildDbAccessContext({
      scope: 'organization',
      orgId: f.adminCtx.orgId,
      partnerId: f.adminCtx.partnerId,
      accessibleOrgIds: [f.adminCtx.orgId],
      userId: f.adminCtx.userId,
    });
    const rows = await withDbAccessContext(ctx, () => db.select({ id: backupJobs.id, orgId: backupJobs.orgId }).from(backupJobs));
    expect(new Set(rows.map((r) => r.orgId))).toEqual(new Set([f.orgA.id]));
    expect(rows.map((r) => r.id)).not.toContain(f.jobs.b);
  });

  it('effective-settings of its own org: 200 with the session timeout only', async () => {
    const res = await f.admin(`/orgs/organizations/${f.orgA.id}/effective-settings`);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ effective: { security: { sessionTimeout: 45 } } });
    // A role with no backup grant (the built-in viewer shape) reads the same.
    const viewer = await f.viewer(`/orgs/organizations/${f.orgA.id}/effective-settings`);
    expect(viewer.status).toBe(200);
    expect(viewer.body).toEqual({ effective: { security: { sessionTimeout: 45 } } });
  });

  it('effective-settings of another org stays refused', async () => {
    const res = await f.admin(`/orgs/organizations/${f.orgB}/effective-settings`);
    expect(res.status).toBe(403);
  });

  it('GET /orgs: its own org as a name-level row', async () => {
    const res = await f.admin('/orgs');
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual([{ id: f.orgA.id, name: f.orgA.name, slug: f.orgA.slug, status: 'active' }]);
  });

  it('backup jobs: own org only; naming another org stays refused; no backup:read stays refused', async () => {
    const own = await f.admin('/backup/jobs');
    expect(own.status).toBe(200);
    expect(own.body.data.map((j: any) => j.id).sort()).toEqual([f.jobs.a1, f.jobs.a2].sort());

    expect((await f.admin(`/backup/jobs?orgId=${f.orgA.id}`)).status).toBe(200);
    expect((await f.admin(`/backup/jobs?orgId=${f.orgB}`)).status).toBe(403);
    expect((await f.admin(`/backup/jobs/${f.jobs.b}`)).status).toBe(404);
    expect((await f.viewer('/backup/jobs')).status).toBe(403);
  });

  it('a site-restricted organization user keeps its site restriction', async () => {
    const jobs = await f.siteAdmin('/backup/jobs');
    expect(jobs.status).toBe(200);
    expect(jobs.body.data.map((j: any) => j.id)).toEqual([f.jobs.a1]);
    expect((await f.siteAdmin(`/backup/jobs/${f.jobs.a2}`)).status).toBe(403);

    const sla = await f.siteAdmin('/backup/sla/configs');
    expect(sla.status).toBe(200);
    expect(sla.body.data.map((c: any) => [c.id, c.targetDevices])).toEqual([[f.slaA, [f.devA1]]]);
    // Strix on #13630: group targets follow the group routes' rule, so the
    // other site's group and the org-wide group are withheld, as GET /groups does.
    expect(sla.body.data[0].targetGroups).toEqual([f.groups.a1]);
  });

  // Strix on #13630: the run-all preview's counts all stay inside a
  // site-restricted caller's sites. Before the fix only the online subset was
  // site-filtered, so every out-of-site device landed in `offline`.
  it('run-all preview: a site-restricted user counts only assigned devices in its own sites', async () => {
    const tdb = getTestDb();
    const [policy] = await tdb
      .insert(configurationPolicies)
      .values({ orgId: f.orgA.id, name: `run-all preview ${randomUUID()}` })
      .returning({ id: configurationPolicies.id });
    const [link] = await tdb
      .insert(configPolicyFeatureLinks)
      .values({ configPolicyId: policy!.id, featureType: 'backup' })
      .returning({ id: configPolicyFeatureLinks.id });
    await tdb.insert(configPolicyBackupSettings).values({
      featureLinkId: link!.id,
      orgId: f.orgA.id,
      schedule: { frequency: 'daily', time: '03:00' },
      retention: {},
      paths: [],
      backupMode: 'file',
      targets: {},
      destinationConfigId: f.cfgA,
    });
    await tdb.insert(configPolicyAssignments).values({
      configPolicyId: policy!.id,
      level: 'organization',
      targetId: f.orgA.id,
      priority: 0,
    });

    // Site 1 (the restricted user's): devA1 online and idle, one online with a
    // running job, one offline. Site 2: devA2 offline, one online with a
    // running job.
    const site1Running = await insertDevice(f.orgA.id, f.siteA1);
    const site1Offline = await insertDevice(f.orgA.id, f.siteA1);
    const site2Running = await insertDevice(f.orgA.id, f.siteA2);
    await tdb.execute(sql`
      UPDATE devices SET status = CASE
        WHEN id IN (${f.devA1}, ${site1Running}, ${site2Running}) THEN 'online'::device_status
        ELSE 'offline'::device_status END
      WHERE id IN (${f.devA1}, ${site1Running}, ${site1Offline}, ${f.devA2}, ${site2Running})
    `);
    await insertJob(f.orgA.id, f.cfgA, site1Running, 'running');
    await insertJob(f.orgA.id, f.cfgA, site2Running, 'running');

    const site = await f.siteAdmin('/backup/jobs/run-all/preview');
    expect(site.status).toBe(200);
    const { leftOut, ...counts } = site.body.data;
    expect(counts).toEqual({ deviceCount: 1, deviceIds: [f.devA1], alreadyRunning: 1, offline: 1 });
    // The devices left out are named, and only those of site 1.
    const reasons = (rows: { deviceId: string; reason: string }[]) => rows.map((d) => `${d.deviceId} ${d.reason}`).sort();
    expect(reasons(leftOut)).toEqual([`${site1Running} already_running`, `${site1Offline} offline`].sort());
    // Three assigned devices sit in site 1; the buckets never add up to more.
    expect(site.body.data.deviceCount + site.body.data.alreadyRunning + site.body.data.offline).toBe(3);
    const siteText = JSON.stringify(site.body);
    for (const id of [f.devA2, site2Running]) expect(siteText).not.toContain(id);

    // An unrestricted reader still sees all five.
    const all = await f.admin('/backup/jobs/run-all/preview');
    expect(all.status).toBe(200);
    expect(all.body.data).toMatchObject({ deviceCount: 1, deviceIds: [f.devA1], alreadyRunning: 2, offline: 2 });
    expect(reasons(all.body.data.leftOut)).toEqual([
      `${site1Running} already_running`, `${site2Running} already_running`,
      `${site1Offline} offline`, `${f.devA2} offline`,
    ].sort());
  });

  it('backup SLA configs: own org only, full targets for an unrestricted reader', async () => {
    const res = await f.admin('/backup/sla/configs');
    expect(res.status).toBe(200);
    expect(res.body.data.map((c: any) => c.id)).toEqual([f.slaA]);
    expect(res.body.data[0].targetDevices.sort()).toEqual([f.devA1, f.devA2].sort());
    expect(res.body.data[0].targetGroups.sort()).toEqual([f.groups.a1, f.groups.a2, f.groups.orgWide].sort());
  });

  it('partner scope is unchanged: without organizations:read refused, with it the full answer', async () => {
    expect((await f.partnerTech('/orgs')).status).toBe(403);
    expect((await f.partnerTech(`/orgs/organizations/${f.orgA.id}/effective-settings`)).status).toBe(403);
    expect((await f.partnerTech(`/backup/jobs?orgId=${f.orgA.id}`)).status).toBe(403);

    const full = await f.partnerReader(`/orgs/organizations/${f.orgA.id}/effective-settings`);
    expect(full.status).toBe(200);
    expect(full.body.effective.security.ipAllowlist).toEqual(['203.0.113.0/24']);
    expect(Array.isArray(full.body.locked)).toBe(true);
    const jobs = await f.partnerReader(`/backup/jobs?orgId=${f.orgA.id}`);
    expect(jobs.status).toBe(200);
    expect(jobs.body.data).toHaveLength(2);
    const sla = await f.partnerReader(`/backup/sla/configs?orgId=${f.orgA.id}`);
    expect(sla.status).toBe(200);
    expect(sla.body.data[0].targetGroups.sort()).toEqual([f.groups.a1, f.groups.a2, f.groups.orgWide].sort());
  });

  // Every backup read opened to organization users, run for each caller type.
  // `site1` reads target a site-1 row (the site-restricted user's own site);
  // `site2` reads (where the route names one row) target the other site.
  const OPENED_BACKUP_READS: Array<{ path: (f: Fixture) => string; site2?: (f: Fixture) => string }> = [
    { path: () => '/backup/jobs' },
    { path: (f) => `/backup/jobs/${f.jobs.a1}`, site2: (f) => `/backup/jobs/${f.jobs.a2}` },
    { path: () => '/backup/jobs/run-all/preview' },
    { path: () => '/backup/usage-history' },
    { path: () => '/backup/dashboard' },
    { path: (f) => `/backup/status/${f.devA1}`, site2: (f) => `/backup/status/${f.devA2}` },
    { path: () => '/backup/sla/configs' },
    { path: () => '/backup/sla/events' },
    { path: () => '/backup/sla/dashboard' },
    { path: () => '/backup/health' },
    { path: () => '/backup/verifications' },
    { path: () => '/backup/recovery-readiness' },
    { path: () => '/backup/vault' },
    { path: (f) => `/backup/vault/${f.vaults.a1}/status`, site2: (f) => `/backup/vault/${f.vaults.a2}/status` },
  ];

  it.each(OPENED_BACKUP_READS.map((r) => [r.path({ jobs: { a1: ':job' }, devA1: ':device', vaults: { a1: ':vault' } } as never), r] as const))(
    '%s: own org 200 with no other-org ids; other org refused; no backup:read refused; site restriction kept',
    async (_label, read) => {
      const path = read.path(f);
      const withQuery = (p: string, q: string) => `${p}${p.includes('?') ? '&' : '?'}${q}`;
      const otherOrgIds = [f.orgB, f.devB, f.jobs.b, f.vaults.b];
      const site2Ids = [f.devA2, f.jobs.a2, f.vaults.a2];

      const own = await f.admin(path);
      expect(own.status).toBe(200);
      const ownText = JSON.stringify(own.body);
      for (const id of otherOrgIds) expect(ownText).not.toContain(id);

      expect((await f.admin(withQuery(path, `orgId=${f.orgB}`))).status).toBe(403);
      expect((await f.viewer(path)).status).toBe(403);

      const site = await f.siteAdmin(path);
      expect(site.status).toBe(200);
      const siteText = JSON.stringify(site.body);
      for (const id of [...otherOrgIds, ...site2Ids]) expect(siteText).not.toContain(id);
      if (read.site2) expect([403, 404]).toContain((await f.siteAdmin(read.site2(f))).status);
    },
  );

  it('unauthenticated stays 401', async () => {
    const res = await f.app.request(`/orgs/organizations/${f.orgA.id}/effective-settings`);
    expect(res.status).toBe(401);
    expect((await f.app.request('/backup/jobs')).status).toBe(401);
  });
});
