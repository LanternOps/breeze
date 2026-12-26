import './setup';

import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';

vi.mock('../../db', async (importOriginal) =>
  (await import('./softwareRemovalPushes.fixtures')).trackPushes(await importOriginal()));

import { and, eq, inArray, sql } from 'drizzle-orm';
import { Hono } from 'hono';
import {
  SOFTWARE_REMOVAL_MAX_DEVICES,
  softwareRemovalTitleKey,
  type SoftwareRemovalPreview,
  type SoftwareRemovalSummary,
} from '@breeze/shared';
import {
  deviceCommands, devices, organizationUsers, softwareComplianceStatus, softwareInventory, softwarePolicies,
  softwareRemovalRuns, softwareRemovalRunTargets,
} from '../../db/schema';
import { softwareInventoryRemovalRoutes } from '../../routes/softwareInventoryRemoval';
import { clearPermissionCache } from '../../services/permissions';
import { getTestDb } from './setup';
import { afterPushes } from './softwareRemovalPushes.fixtures';
import { createOrganization, createPartner, createSite, setupTestEnvironment, type TestEnvironment } from './db-utils';

/**
 * The removal routes under a site (#14786) and for a device selection
 * (#14757): real routes, bearer auth, breeze_app under RLS.
 */

const permissions = [
  { resource: 'devices', action: 'execute' },
  { resource: 'devices', action: 'read' },
];

function call(env: TestEnvironment, path: string, body: unknown) {
  const app = new Hono();
  app.route('/software-inventory', softwareInventoryRemovalRoutes);
  return afterPushes(app.request(`/software-inventory${path}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${env.token}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  }));
}

async function setSiteCeiling(env: TestEnvironment, siteIds: string[] | null): Promise<void> {
  await getTestDb()
    .update(organizationUsers)
    .set({ siteIds })
    .where(and(eq(organizationUsers.userId, env.user.id), eq(organizationUsers.orgId, env.organization.id)));
  await clearPermissionCache(env.user.id);
}

async function device(orgId: string, siteId: string, hostname: string): Promise<string> {
  const [row] = await getTestDb().insert(devices).values({
    orgId, siteId, agentId: `rm-${randomUUID()}`, hostname,
    osType: 'windows', osVersion: '11', architecture: 'amd64', agentVersion: '2.0.0', status: 'online',
  }).returning({ id: devices.id });
  return row!.id;
}

async function install(orgId: string, deviceIds: string[], name: string) {
  await getTestDb().insert(softwareInventory).values(deviceIds.map((deviceId) => ({
    orgId, deviceId, name, vendor: 'Example', version: '1.0',
  })));
}

async function seed() {
  const sfx = randomUUID().slice(0, 8);
  const env = await setupTestEnvironment({ scope: 'organization', rolePermissions: permissions, sessionWithSecondFactor: true });
  const orgId = env.organization.id;
  const siteA = env.site.id;
  const siteB = (await createSite({ orgId, name: `Removal site B ${sfx}` })).id;
  const title = `Site App ${sfx}`;
  const a1 = await device(orgId, siteA, `site-a1-${sfx}`);
  const a2 = await device(orgId, siteA, `site-a2-${sfx}`);
  const b1 = await device(orgId, siteB, `site-b1-${sfx}`);
  await install(orgId, [a1, a2, b1], title);
  // A site of another organization, of another partner.
  const otherPartner = await createPartner();
  const otherOrg = (await createOrganization({ partnerId: otherPartner.id }))!;
  const foreignSite = (await createSite({ orgId: otherOrg.id })).id;
  return { env, orgId, siteA, siteB, foreignSite, title, ids: { a1, a2, b1 }, sfx };
}

const runCount = async (orgId: string) =>
  (await getTestDb().select({ id: softwareRemovalRuns.id }).from(softwareRemovalRuns).where(eq(softwareRemovalRuns.orgId, orgId))).length;

describe('the removal routes under a site (#14786)', () => {
  it('the preview covers only devices whose current site is the requested one, and offers no keep removing', async () => {
    const f = await seed();
    const res = await call(f.env, '/remove/preview', { orgId: f.orgId, name: f.title, siteId: f.siteB });
    expect(res.status, await res.clone().text()).toBe(200);
    const body = await res.json() as SoftwareRemovalPreview;
    expect(body.orgs).toHaveLength(1);
    expect(body.orgs[0]!.deviceIds).toEqual([f.ids.b1]);
    expect(body.orgs[0]!.samples.map((s) => s.deviceId)).toEqual([f.ids.b1]);
    expect(body.totalDevices).toBe(1);
    // Keep removing is an organization setting: no coverage under a site.
    expect(body.orgs[0]).not.toHaveProperty('keepRemovingCoverage');

    // The site is read on the device now: moving a device into site B brings it in.
    await getTestDb().update(devices).set({ siteId: f.siteB }).where(eq(devices.id, f.ids.a2));
    const moved = await (await call(f.env, '/remove/preview', { orgId: f.orgId, name: f.title, siteId: f.siteB })).json() as SoftwareRemovalPreview;
    expect(new Set(moved.orgs[0]!.deviceIds)).toEqual(new Set([f.ids.b1, f.ids.a2]));

    // Without a site the organization-wide preview is unchanged and carries the coverage.
    const whole = await (await call(f.env, '/remove/preview', { orgId: f.orgId, name: f.title })).json() as SoftwareRemovalPreview;
    expect(whole.totalDevices).toBe(3);
    expect(whole.orgs[0]!.keepRemovingCoverage).toBeDefined();
  });

  it('a site outside the caller\'s sites is refused with 403, one of another organization with 404, on all three routes', async () => {
    const f = await seed();
    const titles = [{ name: f.title }];

    for (const [path, extra] of [
      ['/remove/preview', { name: f.title }],
      ['/remove', { name: f.title, deviceIds: [f.ids.b1] }],
      ['/removals/summary', { titles }],
    ] as const) {
      const foreign = await call(f.env, path, { ...extra, siteId: f.foreignSite });
      expect(foreign.status, `${path} foreign`).toBe(404);
      expect(await foreign.json(), `${path} foreign`).toMatchObject({ code: 'SOFTWARE_REMOVAL_SITE_NOT_FOUND' });

      const unknown = await call(f.env, path, { ...extra, siteId: randomUUID() });
      expect(unknown.status, `${path} unknown`).toBe(404);
    }

    await setSiteCeiling(f.env, [f.siteA]);
    for (const [path, extra] of [
      ['/remove/preview', { name: f.title }],
      ['/remove', { name: f.title, deviceIds: [f.ids.b1] }],
      ['/removals/summary', { titles }],
    ] as const) {
      const denied = await call(f.env, path, { ...extra, siteId: f.siteB });
      expect(denied.status, `${path} denied`).toBe(403);
      expect(await denied.json(), `${path} denied`).toMatchObject({ code: 'SOFTWARE_REMOVAL_SITE_DENIED' });
    }
    // The site the caller may manage is answered.
    const own = await call(f.env, '/remove/preview', { name: f.title, siteId: f.siteA });
    expect(own.status).toBe(200);
    expect(new Set(((await own.json()) as SoftwareRemovalPreview).orgs[0]!.deviceIds)).toEqual(new Set([f.ids.a1, f.ids.a2]));

    expect(await runCount(f.orgId)).toBe(0);
  });

  it('a caller limited to site A gets site A\'s summary under site A', async () => {
    const f = await seed();
    const started = await call(f.env, '/remove', { orgId: f.orgId, name: f.title, deviceIds: [f.ids.a1, f.ids.b1] });
    expect(started.status, await started.clone().text()).toBe(200);
    await setSiteCeiling(f.env, [f.siteA]);
    const res = await call(f.env, '/removals/summary', { siteId: f.siteA, titles: [{ name: f.title }] });
    expect(res.status, await res.clone().text()).toBe(200);
    const data = ((await res.json()) as { data: SoftwareRemovalSummary }).data[softwareRemovalTitleKey(f.title, null)]!;
    expect(data.counts).toEqual({ queued: 1 });
    expect(data.activeRunIds).toEqual([]);
  });

  it('the summary says whether the caller may change keep removing: not a caller limited to sites', async () => {
    const f = await seed();
    const body = { orgId: f.orgId, titles: [{ name: f.title }] };
    expect(await (await call(f.env, '/removals/summary', body)).json()).toMatchObject({ keepRemovingAllowed: true });
    await setSiteCeiling(f.env, [f.siteA]);
    expect(await (await call(f.env, '/removals/summary', body)).json()).toMatchObject({ keepRemovingAllowed: false });
    // The route it describes refuses the same caller.
    const refused = await call(f.env, '/keep-removing', { orgId: f.orgId, titles: [{ name: f.title }] });
    expect(refused.status).toBe(403);
  });

  it('a partner caller naming one organization and a site of another is refused with 404, not read in either', async () => {
    const sfx = randomUUID().slice(0, 8);
    const env = await setupTestEnvironment({ scope: 'partner', rolePermissions: permissions, sessionWithSecondFactor: true });
    const second = (await createOrganization({ partnerId: env.partner.id, name: `Second ${sfx}` }))!;
    const secondSite = (await createSite({ orgId: second.id })).id;
    const title = `Partner App ${sfx}`;
    const d = await device(second.id, secondSite, `partner-${sfx}`);
    await install(second.id, [d], title);

    for (const [path, extra] of [
      ['/remove/preview', { name: title }],
      ['/remove', { name: title, deviceIds: [d] }],
      ['/removals/summary', { titles: [{ name: title }] }],
    ] as const) {
      const res = await call(env, path, { ...extra, orgId: env.organization.id, siteId: secondSite });
      expect(res.status, path).toBe(404);
      expect(await res.json(), path).toMatchObject({ code: 'SOFTWARE_REMOVAL_SITE_NOT_FOUND' });
    }
    // Without the organization the site picks its own.
    const own = await (await call(env, '/remove/preview', { name: title, siteId: secondSite })).json() as SoftwareRemovalPreview;
    expect(own.orgs.map((o) => [o.orgId, o.deviceIds])).toEqual([[second.id, [d]]]);
    expect(await runCount(second.id)).toBe(0);
  });

  it('remove under a site refuses a posted device of another site and writes nothing; one of the site runs', async () => {
    const f = await seed();
    const refused = await call(f.env, '/remove', { orgId: f.orgId, name: f.title, siteId: f.siteB, deviceIds: [f.ids.b1, f.ids.a1] });
    expect(refused.status).toBe(403);
    expect(await refused.json()).toMatchObject({ code: 'SOFTWARE_REMOVAL_OUTSIDE_SITES' });
    expect(await runCount(f.orgId)).toBe(0);

    const ok = await call(f.env, '/remove', { orgId: f.orgId, name: f.title, siteId: f.siteB, deviceIds: [f.ids.b1] });
    expect(ok.status, await ok.clone().text()).toBe(200);
    expect(await ok.json()).toMatchObject({ runs: [{ orgId: f.orgId, queued: 1, skipped: 0 }], dropped: 0 });
    const commands = await getTestDb().select({ deviceId: deviceCommands.deviceId }).from(deviceCommands)
      .where(and(inArray(deviceCommands.deviceId, [f.ids.a1, f.ids.a2, f.ids.b1]), eq(deviceCommands.type, 'software_uninstall')));
    expect(commands.map((c) => c.deviceId)).toEqual([f.ids.b1]);
  });

  it('the summary under a site counts only targets whose device is in that site', async () => {
    const f = await seed();
    const started = await call(f.env, '/remove', { orgId: f.orgId, name: f.title, deviceIds: [f.ids.a1, f.ids.a2, f.ids.b1] });
    expect(started.status, await started.clone().text()).toBe(200);
    const runId = ((await started.json()) as { runs: Array<{ runId: string }> }).runs[0]!.runId;
    const key = softwareRemovalTitleKey(f.title, null);

    const whole = (await (await call(f.env, '/removals/summary', { orgId: f.orgId, titles: [{ name: f.title }] })).json()) as { data: SoftwareRemovalSummary };
    expect(whole.data[key]).toMatchObject({ activeRunIds: [runId], counts: { queued: 3 } });

    const res = await call(f.env, '/removals/summary', { orgId: f.orgId, siteId: f.siteB, titles: [{ name: f.title }] });
    expect(res.status, await res.clone().text()).toBe(200);
    const underB = ((await res.json()) as { data: SoftwareRemovalSummary }).data[key]!;
    expect(underB.counts).toEqual({ queued: 1 });
    // The run also reaches site A, so it is not offered to stop from site B.
    expect(underB.activeRunIds).toEqual([]);

    // A run wholly inside site B is.
    const second = `${f.title} two`;
    await install(f.orgId, [f.ids.b1], second);
    const inB = await call(f.env, '/remove', { orgId: f.orgId, name: second, siteId: f.siteB, deviceIds: [f.ids.b1] });
    const inBRun = ((await inB.json()) as { runs: Array<{ runId: string }> }).runs[0]!.runId;
    const both = ((await (await call(f.env, '/removals/summary', { siteId: f.siteB, titles: [{ name: second }] })).json()) as { data: SoftwareRemovalSummary }).data;
    expect(both[softwareRemovalTitleKey(second, null)]).toMatchObject({ activeRunIds: [inBRun], counts: { queued: 1 } });
  });
});

describe('what the summary says about stopped, returned and automatic removals (#14796)', () => {
  const read = async (f: Awaited<ReturnType<typeof seed>>, title = f.title, extra: Record<string, unknown> = {}) => {
    const res = await call(f.env, '/removals/summary', { orgId: f.orgId, titles: [{ name: title, vendor: 'Example' }], ...extra });
    expect(res.status, await res.clone().text()).toBe(200);
    return ((await res.json()) as { data: SoftwareRemovalSummary }).data[softwareRemovalTitleKey(title, 'Example')]!;
  };
  const run = async (orgId: string, title: string, status: 'running' | 'completed' | 'stopped',
    targets: Record<string, string>, createdAt = new Date()): Promise<void> => {
    const [row] = await getTestDb().insert(softwareRemovalRuns).values({
      orgId, softwareName: title, vendor: 'Example', devicesTargeted: Object.keys(targets).length, status, createdAt,
    }).returning({ id: softwareRemovalRuns.id });
    await getTestDb().insert(softwareRemovalRunTargets).values(Object.entries(targets).map(([deviceId, state]) => ({
      runId: row!.id, orgId, targetDeviceUuid: deviceId, status: state as never,
      completedAt: ['queued', 'running'].includes(state) ? null : new Date(),
    })));
  };

  it('keeps counting a stopped removal\'s unsettled devices until they settle, apart from a running one\'s', async () => {
    const f = await seed();
    await run(f.orgId, f.title, 'stopped', { [f.ids.a1]: 'uninstalled', [f.ids.a2]: 'running', [f.ids.b1]: 'cancelled' });
    expect(await read(f)).toMatchObject({ activeRunIds: [], counts: {}, stoppedCounts: { uninstalled: 1, running: 1 } });

    // Settled: nothing left to say.
    await getTestDb().update(softwareRemovalRunTargets).set({ status: 'removed' }).where(eq(softwareRemovalRunTargets.targetDeviceUuid, f.ids.a2));
    expect((await read(f)).stoppedCounts).toEqual({ uninstalled: 1 });

    // A caller limited to site B sees none of site A's.
    await setSiteCeiling(f.env, [f.siteB]);
    expect((await read(f)).stoppedCounts).toEqual({});
    await setSiteCeiling(f.env, null);

    // An earlier removal of the same device does not take it over, a later one does.
    await run(f.orgId, f.title, 'completed', { [f.ids.a1]: 'failed' }, new Date(Date.now() - 3600_000));
    expect((await read(f)).stoppedCounts).toEqual({ uninstalled: 1 });
    await run(f.orgId, f.title, 'running', { [f.ids.a1]: 'queued' }, new Date(Date.now() + 1000));
    expect(await read(f)).toMatchObject({ counts: { queued: 1 }, stoppedCounts: {} });
  });

  it('no longer waits for a stopped removal\'s device that was decommissioned or left the organization', async () => {
    const partner = await setupTestEnvironment({ scope: 'partner', rolePermissions: permissions, sessionWithSecondFactor: true });
    const second = (await createOrganization({ partnerId: partner.partner.id }))!;
    const moved = await device(second.id, (await createSite({ orgId: second.id })).id, `moved-${randomUUID().slice(0, 8)}`);
    const movedTitle = `Moved App ${randomUUID().slice(0, 8)}`;
    await run(partner.organization.id, movedTitle, 'stopped', { [moved]: 'uninstalled' });
    const res = await call(partner, '/removals/summary', { titles: [{ name: movedTitle, vendor: 'Example' }] });
    expect(((await res.json()) as { data: SoftwareRemovalSummary }).data[softwareRemovalTitleKey(movedTitle, 'Example')]!.stoppedCounts).toEqual({});

    const f = await seed();
    await run(f.orgId, f.title, 'stopped', { [f.ids.a1]: 'uninstalled', [f.ids.a2]: 'uninstalled' });
    await getTestDb().update(devices).set({ status: 'decommissioned' }).where(eq(devices.id, f.ids.a1));
    expect((await read(f)).stoppedCounts).toEqual({ uninstalled: 1 });
  });

  it('keeps counting a completed removal\'s devices that wait for inventory until they settle (#14840)', async () => {
    const f = await seed();
    await run(f.orgId, f.title, 'completed', { [f.ids.a1]: 'uninstalled', [f.ids.a2]: 'removed', [f.ids.b1]: 'uninstalled' });
    expect(await read(f)).toMatchObject({ activeRunIds: [], counts: {}, stoppedCounts: {}, finishedCounts: { uninstalled: 2 } });

    // Each caller sees the devices whose current site is theirs, wherever they were when the removal ran.
    await setSiteCeiling(f.env, [f.siteB]);
    expect((await read(f)).finishedCounts).toEqual({ uninstalled: 1 });
    await getTestDb().update(devices).set({ siteId: f.siteB }).where(eq(devices.id, f.ids.a1));
    expect((await read(f)).finishedCounts).toEqual({ uninstalled: 2 });
    await setSiteCeiling(f.env, null);

    // A day later it still waits.
    await getTestDb().update(softwareRemovalRunTargets).set({ completedAt: new Date(Date.now() - 25 * 3600_000) })
      .where(eq(softwareRemovalRunTargets.targetDeviceUuid, f.ids.a1));
    expect((await read(f)).finishedCounts).toEqual({ uninstalled: 2 });

    // Settled, decommissioned, or taken over by a later removal: no longer waiting.
    await getTestDb().update(softwareRemovalRunTargets).set({ status: 'removed' }).where(eq(softwareRemovalRunTargets.targetDeviceUuid, f.ids.a1));
    expect((await read(f)).finishedCounts).toEqual({ uninstalled: 1 });
    await getTestDb().update(devices).set({ status: 'decommissioned' }).where(eq(devices.id, f.ids.b1));
    expect((await read(f)).finishedCounts).toEqual({});
    await getTestDb().update(devices).set({ status: 'online' }).where(eq(devices.id, f.ids.b1));
    await run(f.orgId, f.title, 'running', { [f.ids.b1]: 'queued' }, new Date(Date.now() + 1000));
    expect(await read(f)).toMatchObject({ counts: { queued: 1 }, finishedCounts: {} });
  });

  it('no longer waits for a completed removal\'s device that left the organization (#14840)', async () => {
    const partner = await setupTestEnvironment({ scope: 'partner', rolePermissions: permissions, sessionWithSecondFactor: true });
    const second = (await createOrganization({ partnerId: partner.partner.id }))!;
    const sfx = randomUUID().slice(0, 8);
    const stays = await device(partner.organization.id, partner.site.id, `stays-${sfx}`);
    const moved = await device(second.id, (await createSite({ orgId: second.id })).id, `gone-${sfx}`);
    const name = `Finished App ${sfx}`;
    await run(partner.organization.id, name, 'completed', { [stays]: 'uninstalled', [moved]: 'uninstalled' });
    const res = await call(partner, '/removals/summary', { titles: [{ name, vendor: 'Example' }] });
    expect(((await res.json()) as { data: SoftwareRemovalSummary }).data[softwareRemovalTitleKey(name, 'Example')]!.finishedCounts).toEqual({ uninstalled: 1 });
  });

  it('counts a removed device that reports the title again as found again', async () => {
    const f = await seed();
    await run(f.orgId, f.title, 'running', { [f.ids.a1]: 'removed', [f.ids.a2]: 'removed', [f.ids.b1]: 'queued' });
    await getTestDb().delete(softwareInventory).where(eq(softwareInventory.deviceId, f.ids.a2));
    expect((await read(f)).counts).toEqual({ found_again: 1, removed: 1, queued: 1 });
    // Removed again by a later run: the device is that run's, as in the drawer.
    await run(f.orgId, f.title, 'running', { [f.ids.a1]: 'queued' }, new Date(Date.now() + 1000));
    expect((await read(f)).counts).toEqual({ removed: 1, queued: 2 });
  });

  it('counts the title\'s automatic uninstalls by state, for the current site of each device only', async () => {
    const f = await seed();
    const other = `${f.title} other`;
    const third = await device(f.orgId, f.siteA, `site-a3-${f.sfx}`);
    const fourth = await device(f.orgId, f.siteA, `site-a4-${f.sfx}`);
    const old = await device(f.orgId, f.siteA, `site-a5-${f.sfx}`);
    const person = await device(f.orgId, f.siteA, `site-a6-${f.sfx}`);
    const vendor2 = await device(f.orgId, f.siteA, `site-a7-${f.sfx}`);
    await install(f.orgId, [third, fourth, old, person], f.title);
    await getTestDb().insert(softwareInventory).values({ orgId: f.orgId, deviceId: vendor2, name: f.title, vendor: 'Somebody Else' });
    await install(f.orgId, [f.ids.a1], other);
    const [policy] = await getTestDb().insert(softwarePolicies).values({
      orgId: f.orgId, name: `Blocklist ${f.sfx}`, mode: 'blocklist', rules: { software: [{ name: f.title }] },
    }).returning({ id: softwarePolicies.id });
    const command = async (deviceId: string, status: string, name = f.title, extra: Partial<typeof deviceCommands.$inferInsert> = {}) => {
      const [row] = await getTestDb().insert(deviceCommands).values({
        deviceId, type: 'software_uninstall', status, submittedOrgId: f.orgId,
        payload: { name, policyId: policy!.id, source: 'software_policy' }, ...extra,
      }).returning({ id: deviceCommands.id });
      return row!.id;
    };
    const failure = async (deviceId: string, commandId: string, status: string, failedAt = new Date()) => {
      await getTestDb().insert(softwareComplianceStatus).values({
        deviceId, policyId: policy!.id, status: 'violation', lastChecked: new Date(),
        remediationStatus: status === 'gave_up' ? 'gave_up' : 'failed',
        remediationErrors: [{ commandId, softwareName: f.title, message: 'no', status: status === 'gave_up' ? 'failed' : status, failedAt: failedAt.toISOString() }] as never,
      });
    };
    await command(f.ids.a1, 'pending');
    // Two versions of the title on one device are one device.
    await command(f.ids.a1, 'pending');
    await command(f.ids.a2, 'sent');
    await command(f.ids.b1, 'pending');
    await failure(third, await command(third, 'failed'), 'gave_up');
    await failure(fourth, await command(fourth, 'cancelled'), 'cancelled');
    await failure(old, await command(old, 'failed'), 'failed', new Date(Date.now() - 25 * 3600_000));
    // Not automatic uninstalls of this title: a person's, a removal run's, another title's, another vendor's.
    await command(person, 'pending', f.title, { createdBy: f.env.user.id });
    await command(person, 'pending', f.title, { payload: { name: f.title, source: 'software_inventory' } });
    await command(f.ids.a1, 'pending', other);
    await command(vendor2, 'pending');

    expect(await read(f)).toMatchObject({ counts: {}, automatic: { queued: 2, running: 1, failed: 1 } });
    expect((await read(f, other)).automatic).toEqual({ queued: 1 });
    expect((await read(f, f.title, { siteId: f.siteB })).automatic).toEqual({ queued: 1 });

    await setSiteCeiling(f.env, [f.siteA]);
    expect((await read(f)).automatic).toEqual({ queued: 1, running: 1, failed: 1 });
    // The CURRENT site decides: the device moves out of the caller's site.
    await getTestDb().update(devices).set({ siteId: f.siteB }).where(eq(devices.id, f.ids.a2));
    expect((await read(f)).automatic).toEqual({ queued: 1, failed: 1 });
    await setSiteCeiling(f.env, []);
    expect((await read(f)).automatic).toEqual({});
    await setSiteCeiling(f.env, null);
    // The drawer lists no decommissioned device.
    await getTestDb().update(devices).set({ status: 'decommissioned' }).where(inArray(devices.id, [f.ids.b1, third]));
    expect((await read(f)).automatic).toEqual({ queued: 1, running: 1 });
  });

  it('counts automatic uninstalls of the organization asked for only, never one queued in another organization', async () => {
    const sfx = randomUUID().slice(0, 8);
    const env = await setupTestEnvironment({ scope: 'partner', rolePermissions: permissions, sessionWithSecondFactor: true });
    const orgA = env.organization.id;
    const orgB = (await createOrganization({ partnerId: env.partner.id, name: `Second ${sfx}` }))!.id;
    const siteB = (await createSite({ orgId: orgB })).id;
    const title = `Auto App ${sfx}`;
    const queuedA = await device(orgA, env.site.id, `auto-a-${sfx}`);
    const queuedB = await device(orgB, siteB, `auto-b-${sfx}`);
    // Now in A; their uninstalls date from their time in B.
    const movedOpen = await device(orgA, env.site.id, `auto-c-${sfx}`);
    const movedFailed = await device(orgA, env.site.id, `auto-d-${sfx}`);
    // A verified manual remediation that failed, and an old error on a row that is settled.
    const personFailed = await device(orgA, env.site.id, `auto-e-${sfx}`);
    const settled = await device(orgA, env.site.id, `auto-f-${sfx}`);
    await install(orgA, [queuedA, movedOpen, movedFailed, personFailed, settled], title);
    await install(orgB, [queuedB], title);
    const [policy] = await getTestDb().insert(softwarePolicies).values({
      orgId: orgA, name: `Blocklist ${sfx}`, mode: 'blocklist', rules: { software: [{ name: title }] },
    }).returning({ id: softwarePolicies.id });
    const command = async (deviceId: string, status: string, submittedOrgId: string, createdBy: string | null = null) => {
      const [row] = await getTestDb().insert(deviceCommands).values({
        deviceId, type: 'software_uninstall', status, submittedOrgId, createdBy,
        payload: { name: title, policyId: policy!.id, source: 'software_policy' },
      }).returning({ id: deviceCommands.id });
      return row!.id;
    };
    const failure = async (deviceId: string, commandId: string, remediationStatus = 'failed') => {
      await getTestDb().insert(softwareComplianceStatus).values({
        deviceId, policyId: policy!.id, status: 'violation', lastChecked: new Date(), remediationStatus,
        remediationErrors: [{ commandId, softwareName: title, message: 'no', status: 'failed', failedAt: new Date().toISOString() }] as never,
      });
    };
    await command(queuedA, 'pending', orgA);
    // Running wins over queued on one device (two versions).
    await command(queuedA, 'sent', orgA);
    await command(queuedB, 'pending', orgB);
    await command(movedOpen, 'pending', orgB);
    await failure(movedFailed, await command(movedFailed, 'failed', orgB));
    await failure(personFailed, await command(personFailed, 'failed', orgA, env.user.id));
    await failure(settled, await command(settled, 'failed', orgA), 'none');

    const automatic = async (orgId?: string) => {
      const res = await call(env, '/removals/summary', { ...(orgId ? { orgId } : {}), titles: [{ name: title, vendor: 'Example' }] });
      expect(res.status, await res.clone().text()).toBe(200);
      return ((await res.json()) as { data: SoftwareRemovalSummary }).data[softwareRemovalTitleKey(title, 'Example')]!.automatic;
    };
    expect(await automatic(orgA)).toEqual({ running: 1 });
    expect(await automatic(orgB)).toEqual({ queued: 1 });
    expect(await automatic()).toEqual({ queued: 1, running: 1 });
  });

  it('says which titles removal refuses', async () => {
    const f = await seed();
    const res = await call(f.env, '/removals/summary', {
      orgId: f.orgId, titles: [{ name: 'Breeze Agent' }, { name: 'Breeze Helper', vendor: 'X' }, { name: 'Tool *' }, { name: f.title }],
    });
    const data = ((await res.json()) as { data: SoftwareRemovalSummary }).data;
    expect(data[softwareRemovalTitleKey('Breeze Agent')]!.refusal).toBe('protected');
    expect(data[softwareRemovalTitleKey('Breeze Helper', 'X')]!.refusal).toBe('protected');
    expect(data[softwareRemovalTitleKey('Tool *')]!.refusal).toBe('wildcard');
    expect(data[softwareRemovalTitleKey(f.title)]!.refusal).toBeNull();
  });
});

describe('the preview of a device selection (#14757)', () => {
  it('answers for exactly the posted devices, including one past the first devices by hostname', async () => {
    const f = await seed();
    // More devices with the title than one removal covers, seeded by SQL; hostnames sort before the late one.
    const extra = SOFTWARE_REMOVAL_MAX_DEVICES + 5;
    await getTestDb().execute(sql`
      WITH made AS (
        INSERT INTO devices (org_id, site_id, agent_id, hostname, os_type, os_version, architecture, agent_version, status)
        SELECT ${f.orgId}::uuid, ${f.siteA}::uuid, 'bulk-' || ${f.sfx} || '-' || n, 'aaa-' || lpad(n::text, 5, '0'),
               'windows', '11', 'amd64', '2.0.0', 'online'
        FROM generate_series(1, ${extra}) AS n
        RETURNING id
      )
      INSERT INTO software_inventory (org_id, device_id, name, vendor, version)
      SELECT ${f.orgId}::uuid, made.id, ${f.title}, 'Example', '1.0' FROM made`);
    const late = await device(f.orgId, f.siteA, `zzz-late-${f.sfx}`);
    await install(f.orgId, [late], f.title);

    const whole = await (await call(f.env, '/remove/preview', { orgId: f.orgId, name: f.title })).json() as SoftwareRemovalPreview;
    expect(whole.capped).toBe(true);
    expect(whole.orgs[0]!.deviceIds).not.toContain(late);

    const res = await call(f.env, '/remove/preview', { orgId: f.orgId, name: f.title, deviceIds: [late, f.ids.b1] });
    expect(res.status, await res.clone().text()).toBe(200);
    const body = await res.json() as SoftwareRemovalPreview;
    expect(new Set(body.orgs[0]!.deviceIds)).toEqual(new Set([late, f.ids.b1]));
    expect(body.totalDevices).toBe(2);
    expect(body.capped).toBe(false);
    expect(body.selection).toEqual({ skipped: {}, dropped: 0 });
  });

  it('reports posted devices outside the caller\'s reach as skipped and never adds one', async () => {
    const f = await seed();
    await setSiteCeiling(f.env, [f.siteA]);
    const noTitle = await device(f.orgId, f.siteA, `site-a-none-${f.sfx}`);
    const res = await call(f.env, '/remove/preview', {
      orgId: f.orgId, name: f.title, deviceIds: [f.ids.a1, f.ids.b1, noTitle, randomUUID()],
    });
    expect(res.status, await res.clone().text()).toBe(200);
    const body = await res.json() as SoftwareRemovalPreview;
    expect(body.orgs.flatMap((o) => o.deviceIds)).toEqual([f.ids.a1]);
    // Site B's device and an unknown id are outside the caller's sites; the device without the title is dropped.
    expect(body.selection).toEqual({ skipped: { outside_sites: 2 }, dropped: 1 });

    // Under a site the same holds for a device of another site.
    await setSiteCeiling(f.env, null);
    const underA = await (await call(f.env, '/remove/preview', { name: f.title, siteId: f.siteA, deviceIds: [f.ids.a1, f.ids.b1] })).json() as SoftwareRemovalPreview;
    expect(underA.orgs.flatMap((o) => o.deviceIds)).toEqual([f.ids.a1]);
    expect(underA.selection).toEqual({ skipped: { outside_sites: 1 }, dropped: 0 });
  });

  it('refuses more device ids than one removal covers', async () => {
    const f = await seed();
    const ids = Array.from({ length: SOFTWARE_REMOVAL_MAX_DEVICES + 1 }, () => randomUUID());
    const res = await call(f.env, '/remove/preview', { orgId: f.orgId, name: f.title, deviceIds: ids });
    expect(res.status).toBe(400);
  });
});
