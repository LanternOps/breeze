import './setup';

import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { Hono } from 'hono';
import {
  SOFTWARE_REMOVAL_MAX_DEVICES,
  softwareRemovalTitleKey,
  type SoftwareRemovalPreview,
  type SoftwareRemovalSummary,
} from '@breeze/shared';
import { deviceCommands, devices, organizationUsers, softwareInventory, softwareRemovalRuns } from '../../db/schema';
import { softwareInventoryRemovalRoutes } from '../../routes/softwareInventoryRemoval';
import { clearPermissionCache } from '../../services/permissions';
import { getTestDb } from './setup';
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
  return app.request(`/software-inventory${path}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${env.token}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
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
