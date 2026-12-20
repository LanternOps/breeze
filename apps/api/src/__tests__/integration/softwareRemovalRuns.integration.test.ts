import './setup';

import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { and, eq, sql } from 'drizzle-orm';
import { Hono } from 'hono';
import type { SoftwareRemovalPreview } from '@breeze/shared';
import { db, withDbAccessContext, withSystemDbAccessContext, type DbAccessContext } from '../../db';
import {
  configPolicyAssignments,
  configPolicyFeatureLinks,
  configurationPolicies,
  deviceCommands,
  devices,
  organizationUsers,
  softwareInventory,
  softwarePolicies,
} from '../../db/schema';
import { softwareInventoryRemovalRoutes } from '../../routes/softwareInventoryRemoval';
import { clearPermissionCache } from '../../services/permissions';
import { getTestDb } from './setup';
import {
  createOrganization,
  createPartner,
  createSite,
  setupTestEnvironment,
  type TestEnvironment,
} from './db-utils';

/**
 * software_removal_runs / software_removal_run_targets (#8959 W3a): shape-1
 * tenancy as breeze_app, and the composite (run_id, org_id) FK that pins a
 * target to its run's organization.
 */

const pgCode = (error: unknown): string | undefined => {
  const e = error as { code?: string; cause?: unknown };
  return e.code ?? (e.cause ? pgCode(e.cause) : undefined);
};

function orgContext(orgId: string): DbAccessContext {
  return { scope: 'organization', orgId, accessibleOrgIds: [orgId], accessiblePartnerIds: [], userId: null };
}

async function seedTwoOrgs() {
  return withSystemDbAccessContext(async () => {
    const partner = await createPartner();
    const orgA = await createOrganization({ partnerId: partner.id });
    const orgB = await createOrganization({ partnerId: partner.id });
    return { orgAId: orgA.id, orgBId: orgB.id };
  });
}

async function insertRun(orgId: string): Promise<string> {
  const rows = await db.execute(sql`
    INSERT INTO software_removal_runs (org_id, software_name, vendor, status)
    VALUES (${orgId}::uuid, 'Example App', 'Example Vendor', 'running')
    RETURNING id`);
  return String((rows as unknown as Array<{ id: string }>)[0]!.id);
}

describe('software removal run tables: tenancy', () => {
  it('a cross-org read returns no rows', async () => {
    const { orgAId, orgBId } = await seedTwoOrgs();
    const runId = await withSystemDbAccessContext(async () => {
      const id = await insertRun(orgAId);
      await db.execute(sql`
        INSERT INTO software_removal_run_targets (run_id, org_id, target_device_uuid, status, skip_reason)
        VALUES (${id}::uuid, ${orgAId}::uuid, gen_random_uuid(), 'skipped', 'protected')`);
      return id;
    });

    const runsB = await withDbAccessContext(orgContext(orgBId), () =>
      db.execute(sql`SELECT id FROM software_removal_runs WHERE id = ${runId}::uuid`));
    const targetsB = await withDbAccessContext(orgContext(orgBId), () =>
      db.execute(sql`SELECT run_id FROM software_removal_run_targets WHERE run_id = ${runId}::uuid`));
    expect(runsB).toHaveLength(0);
    expect(targetsB).toHaveLength(0);

    const runsA = await withDbAccessContext(orgContext(orgAId), () =>
      db.execute(sql`SELECT id FROM software_removal_runs WHERE id = ${runId}::uuid`));
    const targetsA = await withDbAccessContext(orgContext(orgAId), () =>
      db.execute(sql`SELECT run_id FROM software_removal_run_targets WHERE run_id = ${runId}::uuid`));
    expect(runsA).toHaveLength(1);
    expect(targetsA).toHaveLength(1);
  });

  it("a forged insert into another org's run fails with 42501", async () => {
    const { orgAId, orgBId } = await seedTwoOrgs();
    const runError = await withDbAccessContext(orgContext(orgBId), () => insertRun(orgAId))
      .catch((e: unknown) => e);
    expect(pgCode(runError)).toBe('42501');

    const runId = await withSystemDbAccessContext(() => insertRun(orgAId));
    const targetError = await withDbAccessContext(orgContext(orgBId), () =>
      db.execute(sql`
        INSERT INTO software_removal_run_targets (run_id, org_id, target_device_uuid, status)
        VALUES (${runId}::uuid, ${orgAId}::uuid, gen_random_uuid(), 'queued')`))
      .catch((e: unknown) => e);
    expect(pgCode(targetError)).toBe('42501');
  });

  it("a target whose org_id differs from its run's fails with 23503", async () => {
    const { orgAId, orgBId } = await seedTwoOrgs();
    const runId = await withSystemDbAccessContext(() => insertRun(orgAId));
    // The catch sits outside the context: a failed statement is rethrown when
    // the transaction that ran it ends.
    const error = await withSystemDbAccessContext(() => db.execute(sql`
      INSERT INTO software_removal_run_targets (run_id, org_id, target_device_uuid, status)
      VALUES (${runId}::uuid, ${orgBId}::uuid, gen_random_uuid(), 'queued')`))
      .catch((e: unknown) => e);
    expect(pgCode(error)).toBe('23503');
  });

  it('rejects an unknown status and an unknown skip reason (23514)', async () => {
    const { orgAId } = await seedTwoOrgs();
    const badRun = await withSystemDbAccessContext(() => db.execute(sql`
      INSERT INTO software_removal_runs (org_id, software_name, status)
      VALUES (${orgAId}::uuid, 'Example App', 'queued')`)).catch((e: unknown) => e);
    expect(pgCode(badRun)).toBe('23514');

    const runId = await withSystemDbAccessContext(() => insertRun(orgAId));
    const badTarget = await withSystemDbAccessContext(() => db.execute(sql`
      INSERT INTO software_removal_run_targets (run_id, org_id, target_device_uuid, status, skip_reason)
      VALUES (${runId}::uuid, ${orgAId}::uuid, gen_random_uuid(), 'skipped', 'because')`))
      .catch((e: unknown) => e);
    expect(pgCode(badTarget)).toBe('23514');
  });
});

// ---------------------------------------------------------------------------
// Preview (Task 3): real routes, bearer auth, breeze_app under RLS.
// ---------------------------------------------------------------------------

const execute = [
  { resource: 'devices', action: 'execute' },
  { resource: 'devices', action: 'read' },
];

function removalApp(): Hono {
  const instance = new Hono();
  instance.route('/software-inventory', softwareInventoryRemovalRoutes);
  return instance;
}

function call(env: TestEnvironment, method: 'GET' | 'POST', path: string, body?: unknown) {
  return removalApp().request(`/software-inventory${path}`, {
    method,
    headers: { Authorization: `Bearer ${env.token}`, 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

async function setSiteCeiling(env: TestEnvironment, siteIds: string[] | null): Promise<void> {
  await getTestDb()
    .update(organizationUsers)
    .set({ siteIds })
    .where(and(eq(organizationUsers.userId, env.user.id), eq(organizationUsers.orgId, env.organization.id)));
  await clearPermissionCache(env.user.id);
}

async function device(
  orgId: string,
  siteId: string,
  label: string,
  over: { status?: 'online' | 'offline' | 'decommissioned'; isEphemeral?: boolean; parked?: boolean } = {},
): Promise<string> {
  // Only enrollment admission may create a device in a holding organization.
  return getTestDb().transaction(async (tx) => {
    if (over.parked) await tx.execute(sql`SELECT set_config('breeze.parked_device_admission', 'enrollment', true)`);
    const [row] = await tx.insert(devices).values({
      orgId, siteId, agentId: `rm-${randomUUID()}`, hostname: label,
      osType: 'windows', osVersion: '11', architecture: 'amd64', agentVersion: '2.0.0',
      status: over.status ?? 'online', isEphemeral: over.isEphemeral ?? false,
    }).returning({ id: devices.id });
    return row!.id;
  });
}

async function installs(orgId: string, rows: Array<{ deviceId: string; name: string; vendor?: string | null; version?: string | null }>) {
  await getTestDb().insert(softwareInventory).values(rows.map((r) => ({
    orgId, deviceId: r.deviceId, name: r.name, vendor: r.vendor ?? null, version: r.version ?? null,
  })));
}

type PreviewBody = SoftwareRemovalPreview;

async function seedPreviewOrg() {
  const sfx = randomUUID().slice(0, 8);
  const env = await setupTestEnvironment({ scope: 'organization', rolePermissions: execute, sessionWithSecondFactor: true });
  const orgId = env.organization.id;
  const siteB = await createSite({ orgId, name: `Removal site B ${sfx}` });
  const title = `Example App ${sfx}`;
  const ids = {
    plain: await device(orgId, env.site.id, `rm-a-plain-${sfx}`),
    twoVersions: await device(orgId, env.site.id, `rm-b-two-${sfx}`),
    offline: await device(orgId, env.site.id, `rm-c-offline-${sfx}`, { status: 'offline' }),
    otherVendorOnly: await device(orgId, env.site.id, `rm-d-othervendor-${sfx}`),
    ambiguous: await device(orgId, env.site.id, `rm-e-ambiguous-${sfx}`),
    decommissioned: await device(orgId, env.site.id, `rm-f-decom-${sfx}`, { status: 'decommissioned' }),
    ephemeral: await device(orgId, env.site.id, `rm-g-ephemeral-${sfx}`, { isEphemeral: true }),
    queued: await device(orgId, env.site.id, `rm-h-queued-${sfx}`),
    siteB: await device(orgId, siteB.id, `rm-i-siteb-${sfx}`),
    otherTitle: await device(orgId, env.site.id, `rm-j-othertitle-${sfx}`),
  };
  await installs(orgId, [
    { deviceId: ids.plain, name: title, vendor: 'Example', version: '1.0' },
    { deviceId: ids.twoVersions, name: title, vendor: 'Example', version: '1.0' },
    { deviceId: ids.twoVersions, name: title.toLowerCase(), vendor: 'example', version: '2.0' },
    { deviceId: ids.offline, name: title, vendor: 'Example', version: '1.0' },
    { deviceId: ids.otherVendorOnly, name: title, vendor: 'Someone Else', version: '1.0' },
    { deviceId: ids.ambiguous, name: title, vendor: 'Example', version: '1.0' },
    { deviceId: ids.ambiguous, name: title, vendor: 'Someone Else', version: '9.0' },
    { deviceId: ids.decommissioned, name: title, vendor: 'Example', version: '1.0' },
    { deviceId: ids.ephemeral, name: title, vendor: 'Example', version: '1.0' },
    { deviceId: ids.queued, name: title, vendor: 'Example', version: '1.0' },
    { deviceId: ids.siteB, name: title, vendor: 'Example', version: '1.0' },
    { deviceId: ids.otherTitle, name: `Other ${sfx}`, vendor: 'Example', version: '1.0' },
  ]);
  await getTestDb().insert(deviceCommands).values({
    deviceId: ids.queued, type: 'software_uninstall', status: 'pending',
    payload: { name: title, version: '1.0', source: 'device_software_tab' },
  });
  return { env, orgId, siteB, title, ids, sfx };
}

describe('POST /software-inventory/remove/preview (real routes)', () => {
  it('resolves devices with the title by name and vendor, and names each skip', async () => {
    const f = await seedPreviewOrg();
    const res = await call(f.env, 'POST', '/remove/preview', { orgId: f.orgId, name: f.title, vendor: 'example' });
    expect(res.status, await res.clone().text()).toBe(200);
    const body = await res.json() as PreviewBody;
    expect(body.orgs).toHaveLength(1);
    const org = body.orgs[0]!;
    expect(new Set(org.deviceIds)).toEqual(new Set([f.ids.plain, f.ids.twoVersions, f.ids.offline, f.ids.siteB]));
    expect(org.versionsByDevice[f.ids.twoVersions]).toEqual(['1.0', '2.0']);
    expect(org.offlineCount).toBe(1);
    expect(org.skipped).toEqual({ ambiguous: 1, decommissioned: 1, already_queued: 1 });
    expect(org.totalDevices).toBe(4);
    expect(org.capped).toBe(false);
    expect(org.samples.map((s) => s.deviceId)).toEqual(org.deviceIds);
  });

  it('excludes ephemeral, parked, decommissioned and non-agent rows', async () => {
    const f = await seedPreviewOrg();
    // A device parked in the partner's holding organization, visible to a partner user.
    const partnerEnv = await setupTestEnvironment({ scope: 'partner', rolePermissions: execute });
    const holding = (await createOrganization({ partnerId: partnerEnv.partner.id, name: 'Holding', type: 'unassigned_pool' }))!;
    const holdingSite = await createSite({ orgId: holding.id });
    const parked = await device(holding.id, holdingSite.id, `rm-parked-${f.sfx}`, { parked: true });
    const own = await device(partnerEnv.organization.id, partnerEnv.site.id, `rm-own-${f.sfx}`);
    await installs(holding.id, [{ deviceId: parked, name: f.title, vendor: 'Example' }]);
    await installs(partnerEnv.organization.id, [{ deviceId: own, name: f.title, vendor: 'Example' }]);

    const partnerBody = await (await call(partnerEnv, 'POST', '/remove/preview', { name: f.title })).json() as PreviewBody;
    expect(partnerBody.orgs.flatMap((o) => o.deviceIds)).toEqual([own]);

    const body = await (await call(f.env, 'POST', '/remove/preview', { name: f.title, vendor: 'Example' })).json() as PreviewBody;
    const all = body.orgs.flatMap((o) => o.deviceIds);
    expect(all).not.toContain(f.ids.ephemeral);
    expect(all).not.toContain(f.ids.decommissioned);
    expect(all).not.toContain(f.ids.otherVendorOnly);
    expect(all).not.toContain(f.ids.otherTitle);
    expect(body.orgs[0]!.skipped.decommissioned).toBe(1);
  });

  it('a site-restricted user sees only allowed sites', async () => {
    const f = await seedPreviewOrg();
    await setSiteCeiling(f.env, [f.env.site.id]);
    const body = await (await call(f.env, 'POST', '/remove/preview', { name: f.title, vendor: 'Example' })).json() as PreviewBody;
    expect(body.orgs[0]!.deviceIds).not.toContain(f.ids.siteB);
    expect(body.orgs[0]!.skipped.outside_sites).toBe(1);
  });

  it('an empty allowlist previews zero devices', async () => {
    const f = await seedPreviewOrg();
    await setSiteCeiling(f.env, []);
    const body = await (await call(f.env, 'POST', '/remove/preview', { name: f.title })).json() as PreviewBody;
    expect(body).toEqual({ orgs: [], totalDevices: 0, capped: false });
  });

  it('all organizations returns one entry per organization; keepRemovingCoverage only with one organization', async () => {
    const sfx = randomUUID().slice(0, 8);
    const env = await setupTestEnvironment({ scope: 'partner', rolePermissions: execute });
    const second = (await createOrganization({ partnerId: env.partner.id, name: `Second ${sfx}` }))!;
    const secondSite = await createSite({ orgId: second.id });
    const title = `Shared App ${sfx}`;
    const a = await device(env.organization.id, env.site.id, `rm-org1-${sfx}`);
    const b = await device(second.id, secondSite.id, `rm-org2-${sfx}`);
    await installs(env.organization.id, [{ deviceId: a, name: title }]);
    await installs(second.id, [{ deviceId: b, name: title }]);

    const all = await (await call(env, 'POST', '/remove/preview', { name: title })).json() as PreviewBody;
    expect(all.orgs.map((o) => o.deviceIds)).toHaveLength(2);
    expect(new Set(all.orgs.map((o) => o.orgId))).toEqual(new Set([env.organization.id, second.id]));
    expect(all.orgs.every((o) => o.keepRemovingCoverage === undefined)).toBe(true);
    expect(all.totalDevices).toBe(2);

    const one = await (await call(env, 'POST', '/remove/preview', { orgId: second.id, name: title })).json() as PreviewBody;
    expect(one.orgs.map((o) => o.orgId)).toEqual([second.id]);
    expect(one.orgs[0]!.keepRemovingCoverage).toEqual({ governedByDefaultBlocklist: 0, otherPolicies: [], autoUninstallAlreadyOn: false });
  });

  it('a protected title skips every device as protected', async () => {
    const sfx = randomUUID().slice(0, 8);
    const env = await setupTestEnvironment({ scope: 'organization', rolePermissions: execute });
    const d = await device(env.organization.id, env.site.id, `rm-agent-${sfx}`);
    await installs(env.organization.id, [{ deviceId: d, name: 'Breeze Agent', vendor: null, version: '1.0' }]);
    const body = await (await call(env, 'POST', '/remove/preview', { orgId: env.organization.id, name: 'Breeze Agent' })).json() as PreviewBody;
    expect(body.orgs[0]!.deviceIds).toEqual([]);
    expect(body.orgs[0]!.skipped.protected).toBeGreaterThanOrEqual(1);
  });

  it("skips devices the organization's Default Allowlist approves", async () => {
    const f = await seedPreviewOrg();
    await getTestDb().insert(softwarePolicies).values({
      orgId: f.orgId, name: 'Default Allowlist', mode: 'allowlist', rules: { software: [{ name: f.title }] },
    });
    const body = await (await call(f.env, 'POST', '/remove/preview', { orgId: f.orgId, name: f.title, vendor: 'Example' })).json() as PreviewBody;
    expect(body.orgs[0]!.deviceIds).toEqual([]);
    // Approval outranks ambiguity and an already queued uninstall; decommissioned outranks approval.
    expect(body.orgs[0]!.skipped).toEqual({ approved: 6, decommissioned: 1 });
  });

  it('skips devices where a Security Agents generated policy installs the title (managed)', async () => {
    const f = await seedPreviewOrg();
    const [config] = await getTestDb().insert(configurationPolicies)
      .values({ orgId: f.orgId, name: `Security agents ${f.sfx}`, status: 'active' }).returning({ id: configurationPolicies.id });
    const [link] = await getTestDb().insert(configPolicyFeatureLinks)
      .values({ configPolicyId: config!.id, featureType: 'security_agents', inlineSettings: {} })
      .returning({ id: configPolicyFeatureLinks.id });
    await getTestDb().insert(configPolicyAssignments)
      .values({ configPolicyId: config!.id, level: 'device', targetId: f.ids.plain, priority: 0 });
    await getTestDb().insert(softwarePolicies).values({
      orgId: f.orgId, name: `Generated ${f.sfx}`, mode: 'allowlist', managedByLinkId: link!.id,
      rules: { software: [{ name: f.title }] },
    });
    const body = await (await call(f.env, 'POST', '/remove/preview', { orgId: f.orgId, name: f.title, vendor: 'Example' })).json() as PreviewBody;
    expect(body.orgs[0]!.deviceIds).not.toContain(f.ids.plain);
    expect(body.orgs[0]!.skipped.managed).toBe(1);
  });

  it('skips devices whose governing allowlist installs the title, or approves it', async () => {
    const f = await seedPreviewOrg();
    const insert = async (name: string, autoInstall: boolean, deviceId: string) => {
      const [policy] = await getTestDb().insert(softwarePolicies).values({
        orgId: f.orgId, name, mode: 'allowlist',
        rules: { software: [{ name: f.title, catalogId: randomUUID() }] },
        remediationOptions: { autoInstall },
      }).returning({ id: softwarePolicies.id });
      const [config] = await getTestDb().insert(configurationPolicies)
        .values({ orgId: f.orgId, name: `${name} config`, status: 'active' }).returning({ id: configurationPolicies.id });
      await getTestDb().insert(configPolicyFeatureLinks)
        .values({ configPolicyId: config!.id, featureType: 'software_policy', featurePolicyId: policy!.id });
      await getTestDb().insert(configPolicyAssignments)
        .values({ configPolicyId: config!.id, level: 'device', targetId: deviceId, priority: 0 });
    };
    await insert(`Installs ${f.sfx}`, true, f.ids.plain);
    await insert(`Approves ${f.sfx}`, false, f.ids.twoVersions);
    const body = await (await call(f.env, 'POST', '/remove/preview', { orgId: f.orgId, name: f.title, vendor: 'Example' })).json() as PreviewBody;
    const org = body.orgs[0]!;
    expect(org.deviceIds).not.toContain(f.ids.plain);
    expect(org.deviceIds).not.toContain(f.ids.twoVersions);
    expect(org.skipped).toMatchObject({ installed_by_policy: 1, approved: 1 });
  });
});
