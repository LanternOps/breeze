import './setup';

import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';

vi.mock('../../db', async (importOriginal) =>
  (await import('./softwareRemovalPushes.fixtures')).trackPushes(await importOriginal()));

import { and, eq, inArray, sql } from 'drizzle-orm';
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
  softwareRemovalRunTargets,
  softwareRemovalRuns,
} from '../../db/schema';
import { softwareInventoryRoutes } from '../../routes/softwareInventory';
import { softwareInventoryRemovalRoutes } from '../../routes/softwareInventoryRemoval';
import { clearPermissionCache } from '../../services/permissions';
import { executeCommand, queueCommand, queueCommandForExecution } from '../../services/commandQueue';
import { dispatchDeviceCommand } from '../../services/dispatchDeviceCommand';
import { insertQueuedCommandInTransaction } from '../../services/commandQueueInsert';
import { PROTECTED_SOFTWARE_TITLE_MESSAGE, ProtectedSoftwareUninstallError } from '../../services/softwareProtectedTitles';
import { PROTECTED_SOFTWARE_TITLE_SAMPLES } from '../protectedSoftwareTitles.fixture';
import { getTestDb } from './setup';
import { afterPushes } from './softwareRemovalPushes.fixtures';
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

  it('a skip reason exactly when the target was skipped (23514)', async () => {
    const { orgAId } = await seedTwoOrgs();
    const runId = await withSystemDbAccessContext(() => insertRun(orgAId));
    for (const [status, reason] of [['skipped', null], ['queued', 'ambiguous']] as const) {
      const error = await withSystemDbAccessContext(() => db.execute(sql`
        INSERT INTO software_removal_run_targets (run_id, org_id, target_device_uuid, status, skip_reason)
        VALUES (${runId}::uuid, ${orgAId}::uuid, gen_random_uuid(), ${status}, ${reason})`))
        .catch((e: unknown) => e);
      expect(pgCode(error), `${status}/${reason}`).toBe('23514');
    }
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
  return afterPushes(removalApp().request(`/software-inventory${path}`, {
    method,
    headers: { Authorization: `Bearer ${env.token}`, 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }));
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

  it('the preview of a caller restricted to site A covers only site A', async () => {
    const f = await seedPreviewOrg();
    await setSiteCeiling(f.env, [f.env.site.id]);
    const body = await (await call(f.env, 'POST', '/remove/preview', { name: f.title, vendor: 'Example' })).json() as PreviewBody;
    expect(body.orgs).toHaveLength(1);
    const org = body.orgs[0]!;
    // Site A's removable devices only; the site B device is neither listed, sampled nor counted.
    expect(new Set(org.deviceIds)).toEqual(new Set([f.ids.plain, f.ids.twoVersions, f.ids.offline]));
    expect(org.samples.map((s) => s.deviceId)).not.toContain(f.ids.siteB);
    expect(Object.keys(org.versionsByDevice)).not.toContain(f.ids.siteB);
    expect(org.totalDevices).toBe(3);
    expect(org.skipped).toEqual({ ambiguous: 1, decommissioned: 1, already_queued: 1 });
    expect(body.totalDevices).toBe(3);

    // A title installed only in site B previews nothing at all.
    const onlyB = `Only B ${f.sfx}`;
    await installs(f.orgId, [{ deviceId: f.ids.siteB, name: onlyB, vendor: 'Example' }]);
    expect(await (await call(f.env, 'POST', '/remove/preview', { name: onlyB })).json())
      .toEqual({ orgs: [], totalDevices: 0, capped: false });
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

// ---------------------------------------------------------------------------
// Remove, stop and list (Tasks 4 and 5): real routes, real Postgres.
// ---------------------------------------------------------------------------

async function runRows(orgId: string) {
  return getTestDb().select().from(softwareRemovalRuns).where(eq(softwareRemovalRuns.orgId, orgId));
}

async function targetRows(runId: string) {
  return getTestDb().select().from(softwareRemovalRunTargets).where(eq(softwareRemovalRunTargets.runId, runId));
}

async function uninstallCommands(deviceIds: string[]) {
  return getTestDb().select().from(deviceCommands).where(and(
    inArray(deviceCommands.deviceId, deviceIds),
    eq(deviceCommands.type, 'software_uninstall'),
  ));
}

describe('POST /software-inventory/remove (real routes)', () => {
  it('writes one run per organization and one target per posted device, skipped devices with their reason, and queues the C3 payload', async () => {
    const f = await seedPreviewOrg();
    const posted = [f.ids.plain, f.ids.twoVersions, f.ids.ambiguous, f.ids.decommissioned];
    const res = await call(f.env, 'POST', '/remove', { orgId: f.orgId, name: f.title, vendor: 'Example', deviceIds: posted });
    expect(res.status, await res.clone().text()).toBe(200);
    const body = await res.json() as { runs: Array<{ runId: string; orgId: string; queued: number; skipped: number }>; dropped: number };
    expect(body.runs).toHaveLength(1);
    expect(body.runs[0]).toMatchObject({ orgId: f.orgId, queued: 2, skipped: 2 });
    expect(body.dropped).toBe(0);

    const [run] = await runRows(f.orgId);
    expect(run).toMatchObject({
      id: body.runs[0]!.runId, softwareName: f.title, vendor: 'Example', status: 'running',
      devicesTargeted: 2, devicesSkipped: 2, requestedByUserId: f.env.user.id, keepRemoving: false, policyId: null,
    });
    const targets = new Map((await targetRows(run!.id)).map((t) => [t.targetDeviceUuid, t]));
    expect(targets.size).toBe(4);
    expect(targets.get(f.ids.ambiguous)).toMatchObject({ status: 'skipped', skipReason: 'ambiguous' });
    expect(targets.get(f.ids.decommissioned)).toMatchObject({ status: 'skipped', skipReason: 'decommissioned' });
    expect(targets.get(f.ids.twoVersions)).toMatchObject({ status: 'queued', versions: ['1.0', '2.0'] });

    const commands = await uninstallCommands(posted);
    expect(commands.map((c) => [c.deviceId, (c.payload as Record<string, unknown>).version]).sort()).toEqual(
      [[f.ids.plain, '1.0'], [f.ids.twoVersions, '1.0'], [f.ids.twoVersions, '2.0']].sort(),
    );
    for (const command of commands) {
      expect(command.payload).toEqual({
        name: f.title, version: (command.payload as Record<string, unknown>).version,
        source: 'software_inventory', removalRunId: run!.id,
      });
      expect(command.createdBy).toBe(f.env.user.id);
    }
    expect(targets.get(f.ids.plain)!.deviceCommandId).toBe(commands.find((c) => c.deviceId === f.ids.plain)!.id);
  });

  it("a posted id outside the caller's sites refuses the whole request with 403 and writes nothing", async () => {
    const f = await seedPreviewOrg();
    await setSiteCeiling(f.env, [f.env.site.id]);
    const res = await call(f.env, 'POST', '/remove', { orgId: f.orgId, name: f.title, vendor: 'Example', deviceIds: [f.ids.plain, f.ids.siteB] });
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ code: 'SOFTWARE_REMOVAL_OUTSIDE_SITES' });
    expect(await runRows(f.orgId)).toHaveLength(0);
    expect(await uninstallCommands([f.ids.plain, f.ids.siteB])).toHaveLength(0);
  });

  it('a posted id that no longer has the title is dropped and counted; the server never adds an id the client did not post', async () => {
    const f = await seedPreviewOrg();
    const res = await call(f.env, 'POST', '/remove', { orgId: f.orgId, name: f.title, vendor: 'Example', deviceIds: [f.ids.plain, f.ids.otherTitle] });
    expect(res.status).toBe(200);
    const body = await res.json() as { runs: Array<{ runId: string; queued: number }>; dropped: number };
    expect(body.dropped).toBe(1);
    expect(body.runs[0]!.queued).toBe(1);
    const targets = await targetRows(body.runs[0]!.runId);
    expect(targets.map((t) => t.targetDeviceUuid)).toEqual([f.ids.plain]);
    // twoVersions, offline and siteB have the title too, but were not posted.
    expect(await uninstallCommands([f.ids.twoVersions, f.ids.offline, f.ids.siteB, f.ids.otherTitle])).toHaveLength(0);
  });

  it("a posted id of another organization is dropped and gets no command", async () => {
    const f = await seedPreviewOrg();
    const other = await seedPreviewOrg();
    const res = await call(f.env, 'POST', '/remove', { name: f.title, vendor: 'Example', deviceIds: [f.ids.plain, other.ids.plain] });
    expect(res.status, await res.clone().text()).toBe(200);
    const body = await res.json() as { runs: Array<{ orgId: string }>; dropped: number };
    expect(body.dropped).toBe(1);
    expect(body.runs.map((r) => r.orgId)).toEqual([f.orgId]);
    expect(await runRows(other.orgId)).toHaveLength(0);
    expect(await uninstallCommands([other.ids.plain])).toHaveLength(0);
  });

  it('an uninstall already sent counts as queued; one pinned to a version the device no longer has does not', async () => {
    const f = await seedPreviewOrg();
    await getTestDb().insert(deviceCommands).values([
      { deviceId: f.ids.plain, type: 'software_uninstall', status: 'sent', payload: { name: f.title.toUpperCase(), version: '1.0' } },
      { deviceId: f.ids.offline, type: 'software_uninstall', status: 'pending', payload: { name: f.title, version: '0.9' } },
    ]);
    const body = await (await call(f.env, 'POST', '/remove/preview', { orgId: f.orgId, name: f.title, vendor: 'Example' })).json() as PreviewBody;
    expect(body.orgs[0]!.deviceIds).not.toContain(f.ids.plain);
    expect(body.orgs[0]!.deviceIds).toContain(f.ids.offline);
    expect(body.orgs[0]!.skipped.already_queued).toBe(2);
  });

  it('nothing to remove is 409 and writes nothing', async () => {
    const f = await seedPreviewOrg();
    const res = await call(f.env, 'POST', '/remove', { orgId: f.orgId, name: f.title, vendor: 'Example', deviceIds: [f.ids.otherTitle] });
    expect(res.status).toBe(409);
    expect(await runRows(f.orgId)).toHaveLength(0);
  });

  it('requires MFA', async () => {
    const env = await setupTestEnvironment({ scope: 'organization', rolePermissions: execute });
    const res = await call(env, 'POST', '/remove', { name: 'Example App', deviceIds: [randomUUID()] });
    expect(res.status).toBe(403);
    expect(await runRows(env.organization.id)).toHaveLength(0);
  });

  it('a removal across organizations writes one run per organization', async () => {
    const sfx = randomUUID().slice(0, 8);
    const env = await setupTestEnvironment({ scope: 'partner', rolePermissions: execute, sessionWithSecondFactor: true });
    const second = (await createOrganization({ partnerId: env.partner.id, name: `Second ${sfx}` }))!;
    const secondSite = await createSite({ orgId: second.id });
    const title = `Shared App ${sfx}`;
    const a = await device(env.organization.id, env.site.id, `rm-x1-${sfx}`);
    const b = await device(second.id, secondSite.id, `rm-x2-${sfx}`);
    await installs(env.organization.id, [{ deviceId: a, name: title }]);
    await installs(second.id, [{ deviceId: b, name: title }]);
    const res = await call(env, 'POST', '/remove', { name: title, deviceIds: [a, b] });
    expect(res.status, await res.clone().text()).toBe(200);
    const body = await res.json() as { runs: Array<{ orgId: string; queued: number }> };
    expect(new Set(body.runs.map((r) => r.orgId))).toEqual(new Set([env.organization.id, second.id]));
    expect(body.runs.every((r) => r.queued === 1)).toBe(true);
    // Without keep removing no run names a list (#14781).
    for (const orgId of [env.organization.id, second.id]) {
      expect(await runRows(orgId)).toEqual([expect.objectContaining({ keepRemoving: false, policyId: null })]);
    }
    // No reported version: one command without a version.
    const commands = await uninstallCommands([a, b]);
    expect(commands.every((c) => !('version' in (c.payload as Record<string, unknown>)))).toBe(true);
  });
});

describe('POST /software-inventory/removals/stop and GET /removals (real routes)', () => {
  it('stop cancels only unclaimed commands of the named runs and marks them stopped; a claimed command keeps running', async () => {
    const f = await seedPreviewOrg();
    const created = await (await call(f.env, 'POST', '/remove', {
      orgId: f.orgId, name: f.title, vendor: 'Example', deviceIds: [f.ids.plain, f.ids.offline],
    })).json() as { runs: Array<{ runId: string }> };
    const runId = created.runs[0]!.runId;
    // An agent already claimed the plain device's command.
    const commands = await uninstallCommands([f.ids.plain, f.ids.offline]);
    const claimed = commands.find((c) => c.deviceId === f.ids.plain)!;
    await getTestDb().update(deviceCommands).set({ status: 'sent' }).where(eq(deviceCommands.id, claimed.id));
    // An unrelated pending uninstall of the same title (another source) is left alone.
    const [unrelated] = await getTestDb().select().from(deviceCommands).where(eq(deviceCommands.deviceId, f.ids.queued));

    const res = await call(f.env, 'POST', '/removals/stop', { runIds: [runId] });
    expect(res.status, await res.clone().text()).toBe(200);
    expect(await res.json()).toEqual({ runs: [{ runId, cancelled: 1, stopped: true }] });

    const after = new Map((await uninstallCommands([f.ids.plain, f.ids.offline, f.ids.queued])).map((c) => [c.id, c.status]));
    expect(after.get(claimed.id)).toBe('sent');
    expect(after.get(commands.find((c) => c.deviceId === f.ids.offline)!.id)).toBe('cancelled');
    expect(after.get(unrelated!.id)).toBe('pending');

    const [run] = await runRows(f.orgId);
    expect(run).toMatchObject({ status: 'stopped', stoppedByUserId: f.env.user.id, devicesCancelled: 1 });
    expect(run!.stoppedAt).toBeInstanceOf(Date);
    const targets = new Map((await targetRows(runId)).map((t) => [t.targetDeviceUuid, t.status]));
    expect(targets.get(f.ids.offline)).toBe('cancelled');
    expect(targets.get(f.ids.plain)).toBe('queued');

    // Stopping again changes nothing.
    expect(await (await call(f.env, 'POST', '/removals/stop', { runIds: [runId] })).json())
      .toEqual({ runs: [{ runId, cancelled: 0, stopped: false }] });
  });

  it('a device with one uninstall still claimed is not marked cancelled; one with every uninstall cancelled is', async () => {
    const f = await seedPreviewOrg();
    const created = await (await call(f.env, 'POST', '/remove', {
      orgId: f.orgId, name: f.title, vendor: 'Example', deviceIds: [f.ids.twoVersions, f.ids.plain],
    })).json() as { runs: Array<{ runId: string }> };
    const runId = created.runs[0]!.runId;
    const commands = await uninstallCommands([f.ids.twoVersions]);
    // The 1.0 uninstall was claimed; 2.0 (the target's latest command) is still pending.
    const v1 = commands.find((c) => (c.payload as Record<string, unknown>).version === '1.0')!;
    await getTestDb().update(deviceCommands).set({ status: 'sent' }).where(eq(deviceCommands.id, v1.id));

    expect(await (await call(f.env, 'POST', '/removals/stop', { runIds: [runId] })).json())
      .toEqual({ runs: [{ runId, cancelled: 2, stopped: true }] });
    const targets = new Map((await targetRows(runId)).map((t) => [t.targetDeviceUuid, t.status]));
    // #8959 W3b: the target follows its commands; the claimed 1.0 uninstall keeps it running.
    expect(targets.get(f.ids.twoVersions)).toBe('running');
    expect(targets.get(f.ids.plain)).toBe('cancelled');
    expect((await runRows(f.orgId))[0]!.devicesCancelled).toBe(1);
  });

  it('a site-restricted caller cannot stop a run that reaches devices outside their sites', async () => {
    const f = await seedPreviewOrg();
    const created = await (await call(f.env, 'POST', '/remove', {
      orgId: f.orgId, name: f.title, vendor: 'Example', deviceIds: [f.ids.plain, f.ids.siteB],
    })).json() as { runs: Array<{ runId: string }> };
    await setSiteCeiling(f.env, [f.env.site.id]);
    const res = await call(f.env, 'POST', '/removals/stop', { runIds: [created.runs[0]!.runId] });
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ code: 'SOFTWARE_REMOVAL_OUTSIDE_SITES' });
    expect((await runRows(f.orgId))[0]).toMatchObject({ status: 'running', stoppedAt: null });
    expect((await uninstallCommands([f.ids.plain, f.ids.siteB])).every((c) => c.status === 'pending')).toBe(true);
  });

  it('a batch naming one own and one foreign run stops nothing', async () => {
    const f = await seedPreviewOrg();
    const other = await seedPreviewOrg();
    const own = await (await call(f.env, 'POST', '/remove', { orgId: f.orgId, name: f.title, vendor: 'Example', deviceIds: [f.ids.plain] })).json() as { runs: Array<{ runId: string }> };
    const foreign = await (await call(other.env, 'POST', '/remove', { orgId: other.orgId, name: other.title, vendor: 'Example', deviceIds: [other.ids.plain] })).json() as { runs: Array<{ runId: string }> };
    const res = await call(f.env, 'POST', '/removals/stop', { runIds: [own.runs[0]!.runId, foreign.runs[0]!.runId] });
    expect(res.status).toBe(404);
    expect((await runRows(f.orgId))[0]!.status).toBe('running');
    expect((await uninstallCommands([f.ids.plain]))[0]!.status).toBe('pending');
  });

  it('a run of another organization is 404 RUN_NOT_FOUND', async () => {
    const f = await seedPreviewOrg();
    const created = await (await call(f.env, 'POST', '/remove', {
      orgId: f.orgId, name: f.title, vendor: 'Example', deviceIds: [f.ids.plain],
    })).json() as { runs: Array<{ runId: string }> };
    const other = await setupTestEnvironment({ scope: 'organization', rolePermissions: execute, sessionWithSecondFactor: true });
    const res = await call(other, 'POST', '/removals/stop', { runIds: [created.runs[0]!.runId] });
    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({ code: 'SOFTWARE_REMOVAL_RUN_NOT_FOUND' });
    expect((await runRows(f.orgId))[0]!.status).toBe('running');
  });

  it('GET /removals returns the latest 10 runs with counters for the title', async () => {
    const f = await seedPreviewOrg();
    for (let i = 0; i < 11; i += 1) {
      await getTestDb().insert(softwareRemovalRuns).values({
        orgId: f.orgId, softwareName: f.title, vendor: 'Example', status: 'completed',
        devicesTargeted: i, createdAt: new Date(Date.now() - (11 - i) * 60_000),
      });
    }
    await getTestDb().insert(softwareRemovalRuns).values({ orgId: f.orgId, softwareName: `Other ${f.sfx}`, status: 'completed' });
    const res = await call(f.env, 'GET', `/removals?orgId=${f.orgId}&name=${encodeURIComponent(f.title.toUpperCase())}&vendor=example`);
    expect(res.status, await res.clone().text()).toBe(200);
    const body = await res.json() as { data: Array<{ softwareName: string; devicesTargeted: number }> };
    expect(body.data).toHaveLength(10);
    expect(body.data[0]!.devicesTargeted).toBe(10);
    expect(body.data.every((r) => r.softwareName === f.title)).toBe(true);
  });

  it('GET /removals shows a site-restricted caller only runs whose every device is in their sites', async () => {
    const f = await seedPreviewOrg();
    const inSites = await (await call(f.env, 'POST', '/remove', { orgId: f.orgId, name: f.title, vendor: 'Example', deviceIds: [f.ids.plain] })).json() as { runs: Array<{ runId: string }> };
    const spanning = await (await call(f.env, 'POST', '/remove', { orgId: f.orgId, name: f.title, vendor: 'Example', deviceIds: [f.ids.offline, f.ids.siteB] })).json() as { runs: Array<{ runId: string }> };
    const path = `/removals?orgId=${f.orgId}&name=${encodeURIComponent(f.title)}&vendor=Example`;

    const unrestricted = await (await call(f.env, 'GET', path)).json() as { data: Array<{ id: string }> };
    expect(new Set(unrestricted.data.map((r) => r.id))).toEqual(new Set([inSites.runs[0]!.runId, spanning.runs[0]!.runId]));

    await setSiteCeiling(f.env, [f.env.site.id]);
    const restricted = await (await call(f.env, 'GET', path)).json() as { data: Array<{ id: string }> };
    expect(restricted.data.map((r) => r.id)).toEqual([inSites.runs[0]!.runId]);

    await setSiteCeiling(f.env, []);
    expect(await (await call(f.env, 'GET', path)).json()).toEqual({ data: [] });
  });

  it("stop and list follow the device's current site, not the site at run time", async () => {
    const f = await seedPreviewOrg();
    const path = `/removals?orgId=${f.orgId}&name=${encodeURIComponent(f.title)}&vendor=Example`;
    const moveTo = (deviceId: string, siteId: string) =>
      getTestDb().update(devices).set({ siteId }).where(eq(devices.id, deviceId));

    // Created while the device is in site A, then the device moves to site B.
    const leaving = await (await call(f.env, 'POST', '/remove', { orgId: f.orgId, name: f.title, vendor: 'Example', deviceIds: [f.ids.plain] })).json() as { runs: Array<{ runId: string }> };
    // Created while one device is in site B; it moves into site A later.
    const arriving = await (await call(f.env, 'POST', '/remove', { orgId: f.orgId, name: f.title, vendor: 'Example', deviceIds: [f.ids.offline, f.ids.siteB] })).json() as { runs: Array<{ runId: string }> };
    await moveTo(f.ids.plain, f.siteB.id);
    await setSiteCeiling(f.env, [f.env.site.id]);

    const listed = async () => ((await (await call(f.env, 'GET', path)).json()) as { data: Array<{ id: string }> }).data.map((r) => r.id);
    expect.soft(await listed()).toEqual([]);
    const refused = await call(f.env, 'POST', '/removals/stop', { runIds: [leaving.runs[0]!.runId] });
    expect(refused.status).toBe(403);
    expect((await runRows(f.orgId)).find((r) => r.id === leaving.runs[0]!.runId)!.status).toBe('running');

    // Every device of the second run now sits in site A: visible and stoppable.
    await moveTo(f.ids.siteB, f.env.site.id);
    expect(await listed()).toEqual([arriving.runs[0]!.runId]);
    const stopped = await call(f.env, 'POST', '/removals/stop', { runIds: [arriving.runs[0]!.runId] });
    expect(stopped.status, await stopped.clone().text()).toBe(200);
  });

  it('a run whose device no longer exists is outside every site ceiling', async () => {
    const f = await seedPreviewOrg();
    const created = await (await call(f.env, 'POST', '/remove', { orgId: f.orgId, name: f.title, vendor: 'Example', deviceIds: [f.ids.plain] })).json() as { runs: Array<{ runId: string }> };
    await getTestDb().update(softwareRemovalRunTargets)
      .set({ targetDeviceUuid: randomUUID() })
      .where(eq(softwareRemovalRunTargets.runId, created.runs[0]!.runId));
    await setSiteCeiling(f.env, [f.env.site.id]);
    expect((await call(f.env, 'POST', '/removals/stop', { runIds: [created.runs[0]!.runId] })).status).toBe(403);
    expect(await (await call(f.env, 'GET', `/removals?orgId=${f.orgId}&name=${encodeURIComponent(f.title)}&vendor=Example`)).json()).toEqual({ data: [] });
  });

  it('the removal routes answer when mounted beside the inventory router under one prefix', async () => {
    const f = await seedPreviewOrg();
    const both = new Hono();
    both.route('/software-inventory', softwareInventoryRemovalRoutes);
    both.route('/software-inventory', softwareInventoryRoutes);
    const res = await both.request('/software-inventory/removals?name=x', { headers: { Authorization: `Bearer ${f.env.token}` } });
    expect(res.status, await res.clone().text()).toBe(200);
    expect(await res.json()).toEqual({ data: [] });
    const preview = await both.request('/software-inventory/remove/preview', {
      method: 'POST',
      headers: { Authorization: `Bearer ${f.env.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ name: f.title }),
    });
    expect(preview.status).toBe(200);
  });
});

// ---------------------------------------------------------------------------
// Every path that writes a software_uninstall refuses the protected titles.
// ---------------------------------------------------------------------------

describe('protected titles at the command queue (real Postgres)', () => {
  async function seedDevice() {
    const env = await setupTestEnvironment({ scope: 'organization', rolePermissions: execute });
    return { env, deviceId: await device(env.organization.id, env.site.id, `rm-q-${randomUUID().slice(0, 8)}`) };
  }

  it('queueCommand (the software policy worker and the AI tool lane) refuses before writing a row', async () => {
    const { deviceId } = await seedDevice();
    for (const name of PROTECTED_SOFTWARE_TITLE_SAMPLES) {
      const error = await withSystemDbAccessContext(() =>
        queueCommand(deviceId, 'software_uninstall', { name, source: 'software_policy' }))
        .catch((e: unknown) => e);
      expect(error, name).toBeInstanceOf(ProtectedSoftwareUninstallError);
    }
    expect(await uninstallCommands([deviceId])).toHaveLength(0);
  });

  it('queueCommandForExecution (routes and removal runs) answers with the same message and writes no row', async () => {
    const { deviceId } = await seedDevice();
    for (const name of PROTECTED_SOFTWARE_TITLE_SAMPLES) {
      const result = await withSystemDbAccessContext(() =>
        queueCommandForExecution(deviceId, 'software_uninstall', { name, source: 'software_inventory' }));
      expect(result, name).toEqual({ error: PROTECTED_SOFTWARE_TITLE_MESSAGE });
      expect(result.command).toBeUndefined();
    }
    expect(await uninstallCommands([deviceId])).toHaveLength(0);
  });

  it('dispatchDeviceCommand (the seam under queueCommandForExecution) refuses before writing a row', async () => {
    const { deviceId } = await seedDevice();
    const error = await withSystemDbAccessContext(() =>
      dispatchDeviceCommand({ deviceId, type: 'software_uninstall', payload: { name: 'Breeze Assist' } }))
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ProtectedSoftwareUninstallError);
    expect(await uninstallCommands([deviceId])).toHaveLength(0);
  });

  it('executeCommand refuses before writing a row', async () => {
    const { deviceId } = await seedDevice();
    const error = await withSystemDbAccessContext(() =>
      executeCommand(deviceId, 'software_uninstall', { name: 'Breeze Agent' }))
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ProtectedSoftwareUninstallError);
    expect(await uninstallCommands([deviceId])).toHaveLength(0);
  });

  it('insertQueuedCommandInTransaction refuses before writing a row', async () => {
    const { deviceId } = await seedDevice();
    const error = await withSystemDbAccessContext(() => db.transaction((tx) => insertQueuedCommandInTransaction(tx as never, {
      id: randomUUID(), deviceId, type: 'software_uninstall', payload: { name: 'Breeze Agent' }, createdBy: null,
    }))).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ProtectedSoftwareUninstallError);
    expect(await uninstallCommands([deviceId])).toHaveLength(0);
  });

  it('any other title still queues, and an update of a protected title is not affected', async () => {
    const { deviceId } = await seedDevice();
    await withSystemDbAccessContext(() => queueCommand(deviceId, 'software_uninstall', { name: 'Breeze Agent Helper Tools' }));
    expect(await uninstallCommands([deviceId])).toHaveLength(1);
    await withSystemDbAccessContext(() => queueCommand(deviceId, 'software_update', { name: 'Breeze Agent' }));
  });
});
