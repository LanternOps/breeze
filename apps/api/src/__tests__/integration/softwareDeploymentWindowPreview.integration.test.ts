/**
 * `POST /software/deployments/window-preview` (#15459) against real PostgreSQL
 * (breeze_app, forced RLS) and the real auth middleware: the counts hold the
 * devices that a create with the same targets reaches for this caller, and the
 * refusals are the create's own.
 */
import './setup';
import { randomUUID } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';
import type { PolicyWindowCounts, PolicyWindowPreview } from '@breeze/shared';
import { deviceGroupMemberships, deviceGroups, organizationUsers, softwareDeployments } from '../../db/schema';
import { softwareRoutes } from '../../routes/software';
import { createAccessToken } from '../../services/jwt';
import {
  assignUserToOrganization, assignUserToPartner, createDevice, createOrganization, createPartner, createRole, createSite, createUser, grantRolePermissions,
} from './db-utils';
import { createWindowPolicy, openWindowSettings, seedWindowOrganizations } from './policyWindowDeployment.fixtures';
import { getTestDb } from './setup';

const runDb = it.runIf(!!process.env.DATABASE_URL);
const BASE = '/api/v1/software/deployments';
const app = new Hono().route('/api/v1/software', softwareRoutes);
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

const once = (fromNowMs: number, over: Record<string, unknown> = {}) => ({
  recurrence: 'once' as const, durationHours: 4, timezone: 'UTC', windowStart: new Date(Date.now() + fromNowMs).toISOString().slice(0, 19), ...over,
});
const isoOf = (settings: { windowStart?: string | null }) => `${settings.windowStart}.000Z`;

async function caller(input: { scope: 'organization' | 'partner'; partnerId: string; orgId: string; siteIds?: string[]; permissions?: Array<{ resource: string; action: string }>; mfa?: boolean }) {
  const { scope, partnerId, orgId } = input;
  const own = scope === 'organization' ? { orgId } : { partnerId };
  const user = await createUser({ partnerId, orgId: scope === 'organization' ? orgId : null });
  const role = await createRole({ scope, ...own });
  await grantRolePermissions(role.id, input.permissions ?? [{ resource: '*', action: '*' }]);
  if (scope === 'organization') {
    await assignUserToOrganization(user.id, orgId, role.id);
    if (input.siteIds) await getTestDb().update(organizationUsers).set({ siteIds: input.siteIds }).where(eq(organizationUsers.userId, user.id));
  } else {
    await assignUserToPartner(user.id, partnerId, role.id, 'all');
  }
  const token = await createAccessToken({
    sub: user.id, email: user.email, roleId: role.id, orgId: scope === 'organization' ? orgId : null, partnerId, scope,
    mfa: input.mfa ?? true, aep: 1, mep: 1, sid: randomUUID(),
  });
  const post = async (path: string, body: unknown) => {
    const res = await app.request(path, {
      method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    const text = await res.text();
    return { status: res.status, body: (text.startsWith('{') ? JSON.parse(text) : { error: text }) as Record<string, unknown> };
  };
  return {
    preview: (target: unknown, asOrg?: string) => post(`${BASE}/window-preview${asOrg ? `?orgId=${asOrg}` : ''}`, target),
    create: (target: object, versionId: string, asOrg?: string) => post(`${BASE}${asOrg ? `?orgId=${asOrg}` : ''}`, {
      name: 'as previewed', softwareVersionId: versionId, deploymentType: 'install',
      scheduleType: 'scheduled', scheduledAt: new Date(Date.now() + DAY).toISOString(), ...target,
    }),
  };
}
const countsOf = ({ status, body }: { status: number; body: Record<string, unknown> }): PolicyWindowCounts => {
  expect(status, JSON.stringify(body)).toBe(200);
  const { organizations } = body as unknown as PolicyWindowPreview;
  expect(organizations).toHaveLength(1);
  return organizations[0]!.counts;
};

/**
 * One organization of two sites. Site A: open now, tomorrow (suppresses
 * patching), in 40 days, no window. Site B: in 5 days, no window.
 */
async function mixedFleet() {
  const partnerId = (await createPartner()).id;
  const orgId = (await createOrganization({ partnerId })).id;
  const [siteA, siteB] = [(await createSite({ orgId })).id, (await createSite({ orgId })).id];
  const device = async (siteId: string, settings?: Parameters<typeof createWindowPolicy>[0]['settings']) => {
    const { id } = await createDevice({ orgId, siteId });
    if (settings) await createWindowPolicy({ owner: { orgId }, target: { level: 'device', id }, settings });
    return id;
  };
  const tomorrow = once(DAY, { timezone: 'UTC', suppressPatching: true });
  const inFiveDays = once(5 * DAY);
  const a = {
    open: await device(siteA, openWindowSettings()), tomorrow: await device(siteA, tomorrow),
    late: await device(siteA, once(40 * DAY)), none: await device(siteA),
  };
  const b = { later: await device(siteB, inFiveDays), none: await device(siteB) };
  const [group] = await getTestDb().insert(deviceGroups)
    .values({ orgId, name: `both sites ${randomUUID().slice(0, 8)}`, type: 'static' }).returning({ id: deviceGroups.id });
  await getTestDb().insert(deviceGroupMemberships).values([...Object.values(a), ...Object.values(b)]
    .map((deviceId) => ({ deviceId, groupId: group!.id, orgId, addedBy: 'manual' as const })));
  return { partnerId, orgId, siteA, siteB, a, b, groupId: group!.id, tomorrow: isoOf(tomorrow), inFiveDays: isoOf(inFiveDays) };
}

const BY_FILTER = { targetType: 'filter', targetFilter: { operator: 'AND', conditions: [{ field: 'status', operator: 'in', value: ['online', 'offline'] }] } };

describe('window preview', () => {
  runDb('counts a mixed fleet, and only the caller\'s site for groups, filter and all', async () => {
    const fleet = await mixedFleet();
    const everyone = await caller({ scope: 'organization', ...fleet });
    const siteA = await caller({ scope: 'organization', ...fleet, siteIds: [fleet.siteA] });
    for (const target of [{ targetType: 'all' }, { targetType: 'groups', targetIds: [fleet.groupId] }, BY_FILTER]) {
      expect(countsOf(await everyone.preview(target)), JSON.stringify(target)).toEqual({
        devices: 6, withWindow: 3, openNow: 1, withoutWindow: { none: 2, opensTooLate: 1 }, suppressPatching: 1,
        nextOpening: { at: fleet.tomorrow, timezone: 'UTC' }, lastDeviceOpening: { at: fleet.inFiveDays, timezone: 'UTC' },
      });
      expect(countsOf(await siteA.preview(target)), JSON.stringify(target)).toEqual({
        devices: 4, withWindow: 2, openNow: 1, withoutWindow: { none: 1, opensTooLate: 1 }, suppressPatching: 1,
        nextOpening: { at: fleet.tomorrow, timezone: 'UTC' }, lastDeviceOpening: { at: fleet.tomorrow, timezone: 'UTC' },
      });
    }
  });

  runDb('gives the refusals of the create', async () => {
    const { partnerId, first, second } = await seedWindowOrganizations();
    const [own, otherSite] = [
      (await createDevice({ orgId: first.orgId, siteId: first.siteIds[0] })).id, (await createDevice({ orgId: first.orgId, siteId: first.siteIds[1] })).id,
    ];
    const stranger = (await createDevice({ orgId: second.orgId, siteId: second.siteIds[0] })).id;
    const siteA = await caller({ scope: 'organization', partnerId, orgId: first.orgId, siteIds: [first.siteIds[0]] });
    const partner = await caller({ scope: 'partner', partnerId, orgId: first.orgId });
    const foreignOrg = (await createOrganization({ partnerId: (await createPartner()).id })).id;

    const cases = [
      [siteA, { targetType: 'devices', targetIds: [own, otherSite] }, undefined, 403],
      [siteA, { targetType: 'all' }, second.orgId, 403],
      [siteA, { targetType: 'devices', targetIds: [stranger] }, undefined, 400],
      [siteA, { targetType: 'sites', targetIds: [first.siteIds[0]] }, undefined, 400],
      [partner, { targetType: 'all' }, undefined, 400],
      [partner, { targetType: 'all' }, foreignOrg, 403],
      [partner, { targetType: 'filter', targetFilter: { operator: 'AND', conditions: [{ field: 'nope', operator: 'equals', value: 'x' }] } }, second.orgId, 400],
    ] as const;
    for (const [who, target, asOrg, status] of cases) {
      const preview = await who.preview(target, asOrg);
      expect(preview.status, JSON.stringify(target)).toBe(status);
      expect(preview).toEqual(await who.create(target, first.versionId, asOrg));
    }
    // A device of another organization among the named ones is left out, never counted.
    expect(countsOf(await partner.preview({ targetType: 'devices', targetIds: [own, stranger] }, first.orgId)).devices).toBe(1);
  });

  runDb('counts the organization that a partner user names, and writes no row', async () => {
    const { partnerId, first, second } = await seedWindowOrganizations();
    await createDevice({ orgId: first.orgId, siteId: first.siteIds[0] });
    for (const siteId of second.siteIds) await createDevice({ orgId: second.orgId, siteId });
    const partner = await caller({ scope: 'partner', partnerId, orgId: first.orgId });

    const answer = await partner.preview({ targetType: 'all' }, second.orgId);
    expect(countsOf(answer)).toMatchObject({ devices: 2, withWindow: 2, openNow: 2, nextOpening: null, lastDeviceOpening: null });
    expect(answer.body).toMatchObject({ organizations: [{ orgId: second.orgId }] });

    const written = await getTestDb().execute<{ n: number }>(sql`
      SELECT (SELECT count(*) FROM software_deployments) + (SELECT count(*) FROM deployment_results) + (SELECT count(*) FROM device_commands) AS n`);
    expect(Number(written[0]!.n)).toBe(0);
  });

  runDb('reaches the devices that the create writes rows for', async () => {
    const { partnerId, first } = await seedWindowOrganizations();
    for (const siteId of [first.siteIds[0], first.siteIds[0], first.siteIds[1]]) await createDevice({ orgId: first.orgId, siteId });
    const siteA = await caller({ scope: 'organization', partnerId, orgId: first.orgId, siteIds: [first.siteIds[0]] });

    const { devices } = countsOf(await siteA.preview({ targetType: 'all' }));
    const created = await siteA.create({ targetType: 'all' }, first.versionId);
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const [deployment] = await getTestDb().select({ id: softwareDeployments.id }).from(softwareDeployments).where(eq(softwareDeployments.orgId, first.orgId));
    const rows = await getTestDb().execute<{ n: number }>(sql`SELECT count(*) AS n FROM deployment_results WHERE deployment_id = ${deployment!.id}::uuid`);
    expect([devices, Number(rows[0]!.n)]).toEqual([2, 2]);
  });

  runDb('needs devices:execute and MFA', async () => {
    const { partnerId, first } = await seedWindowOrganizations();
    await createDevice({ orgId: first.orgId, siteId: first.siteIds[0] });
    const reader = await caller({ scope: 'organization', partnerId, orgId: first.orgId, permissions: [{ resource: 'devices', action: 'read' }] });
    const noMfa = await caller({ scope: 'organization', partnerId, orgId: first.orgId, mfa: false });
    const executor = await caller({ scope: 'organization', partnerId, orgId: first.orgId, permissions: [{ resource: 'devices', action: 'execute' }] });
    expect((await reader.preview({ targetType: 'all' })).status).toBe(403);
    expect((await noMfa.preview({ targetType: 'all' })).status).toBe(403);
    expect((await executor.preview({ targetType: 'all' })).status).toBe(200);
  });
});
