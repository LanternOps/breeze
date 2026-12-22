/**
 * #14795: the approval of an assistant software removal (`manage_software_inventory` action `remove`) lists the
 * devices it pins, by name, for the person reading it.
 *
 * Real Postgres, real intent (`createActionIntent`), real approvals routes. The names are resolved from the pinned
 * `deviceIds` at READ time under the reader's own access, judged on each device's CURRENT site:
 *
 *   1. an approver with access to every site reads every pinned device by name (display name, else hostname),
 *      with the organization; a pinned device that no longer exists is counted, never named;
 *   2. the same approver, once limited to one site, reads only that site's devices by name; a device on another
 *      site is counted as one they cannot view and its name appears nowhere in the list;
 *   3. a device moved to a site the approver can read is named again (current site, not a stored copy);
 *   3b. an approver without `devices.read` reads counts only;
 *   4. `GET /approvals/:id` and the mobile mount (`/mobile/approvals`, the same router) return the same list;
 *   5. the chat card's list (`resolveCallerRemovalDeviceList`) follows the chat caller's reach the same way:
 *      their site allowlist and exact-device ceiling, on the device's current site.
 */
import './setup';
import { randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import { and, eq, inArray } from 'drizzle-orm';
import { Hono } from 'hono';

import { devices, organizationUsers, permissions, rolePermissions } from '../../db/schema';
import { getTestDb } from './setup';
import { createActionIntent } from '../../services/actionIntents/intentService';
import { clearPermissionCache, PERMISSIONS } from '../../services/permissions';
import { buildOrgAccessClosures, type AuthContext } from '../../middleware/auth';
import { createAccessToken, type TokenPayload } from '../../services/jwt';
import {
  assignUserToOrganization, createOrganization, createPartner, createRole, createSite, createUser,
  grantRolePermissions,
} from './db-utils';
import { approvalRoutes } from '../../routes/approvals';
import { resolveCallerRemovalDeviceList } from '../../services/approvals/removalDeviceList';

const runDb = it.runIf(!!process.env.DATABASE_URL);

interface Fixture {
  partnerId: string; orgId: string; orgName: string; siteA: string; siteB: string; tag: string;
  a1: string; a2: string; b1: string; gone: string;
  user: { id: string; email: string; roleId: string };
}

async function seedDevice(orgId: string, siteId: string, hostname: string, displayName: string | null = null) {
  const [row] = await getTestDb().insert(devices).values({
    orgId, siteId, agentId: `swad-${randomUUID()}`, hostname, displayName,
    osType: 'windows', osVersion: '11', architecture: 'x86_64', agentVersion: '1.0.0', status: 'online',
  }).returning({ id: devices.id });
  return row!.id;
}

async function seedFixture(): Promise<Fixture> {
  const partner = await createPartner();
  const org = await createOrganization({ partnerId: partner.id });
  const siteA = (await createSite({ orgId: org.id }))!.id;
  const siteB = (await createSite({ orgId: org.id }))!.id;
  const tag = randomUUID().slice(0, 8);
  const a1 = await seedDevice(org.id, siteA, `swad-a1-${tag}`, `Front desk ${tag}`);
  const a2 = await seedDevice(org.id, siteA, `swad-a2-${tag}`);
  const b1 = await seedDevice(org.id, siteB, `swad-b1-${tag}`, `Warehouse ${tag}`);
  const gone = await seedDevice(org.id, siteA, `swad-gone-${tag}`);
  const role = await createRole({ scope: 'organization', orgId: org.id });
  await grantRolePermissions(role.id, [PERMISSIONS.DEVICES_READ, PERMISSIONS.DEVICES_WRITE, PERMISSIONS.DEVICES_EXECUTE]);
  const user = await createUser({ partnerId: partner.id, orgId: org.id, email: `swad-${randomUUID()}@example.test` });
  await assignUserToOrganization(user.id, org.id, role.id);
  await clearPermissionCache(user.id);
  return {
    partnerId: partner.id, orgId: org.id, orgName: org.name, siteA, siteB, tag, a1, a2, b1, gone,
    user: { id: user.id, email: user.email, roleId: role.id },
  };
}

function authFor(f: Fixture): AuthContext {
  const { orgCondition, canAccessOrg } = buildOrgAccessClosures([f.orgId]);
  return {
    principal: { kind: 'user_session' },
    user: { id: f.user.id, email: f.user.email, name: 'Test User', isPlatformAdmin: false },
    token: {
      sub: f.user.id, email: f.user.email, roleId: f.user.roleId, orgId: f.orgId, partnerId: f.partnerId,
      scope: 'organization', type: 'access', mfa: true,
    },
    partnerId: f.partnerId, orgId: f.orgId, scope: 'organization',
    accessibleOrgIds: [f.orgId], orgCondition, canAccessOrg,
    aiOrigin: { kind: 'ai_assistant', sessionId: randomUUID() },
  } as unknown as AuthContext;
}

async function get(f: Fixture, path: string, mount = '/approvals'): Promise<Response> {
  const payload: Omit<TokenPayload, 'type'> = {
    sub: f.user.id, email: f.user.email, roleId: f.user.roleId, orgId: f.orgId, partnerId: f.partnerId,
    scope: 'organization', mfa: true, aep: 1, mep: 1, sid: randomUUID(),
  };
  const token = await createAccessToken(payload);
  const app = new Hono();
  app.route(mount, approvalRoutes);
  return app.request(`${mount}${path}`, { headers: { Authorization: `Bearer ${token}` } });
}

async function pendingRow(f: Fixture, approvalId: string, mount = '/approvals') {
  const res = await get(f, '/pending', mount);
  expect(res.status, await res.clone().text()).toBe(200);
  const body = await res.json() as { approvals: Array<Record<string, unknown>> };
  const row = body.approvals.find((a) => a.id === approvalId);
  expect(row, 'the removal approval is in the pending list').toBeDefined();
  return row!;
}

async function limitToSites(f: Fixture, siteIds: string[] | null) {
  await getTestDb().update(organizationUsers).set({ siteIds }).where(eq(organizationUsers.userId, f.user.id));
  await clearPermissionCache(f.user.id);
}

let f: Fixture;
let approvalId: string;
beforeEach(async () => {
  f = await seedFixture();
  const snapshot = await createActionIntent(authFor(f), {
    toolName: 'manage_software_inventory',
    input: { action: 'remove', orgId: f.orgId, softwareName: 'Zoom', deviceIds: [f.b1, f.a2, f.a1, f.gone] },
    source: 'chat',
  });
  expect(snapshot.status).toBe('pending_approval');
  approvalId = snapshot.requesterApprovalRequestId!;
  expect(approvalId).toBeTruthy();
  // The pinned device that no longer exists: deleted after the approval was raised.
  await getTestDb().delete(devices).where(eq(devices.id, f.gone));
});

const names = (list: unknown) => ((list as { devices: Array<{ displayName: string | null; hostname: string }> }).devices)
  .map((d) => d.displayName ?? d.hostname);

describe('removal approval device list (#14795, real Postgres)', () => {
  runDb('an approver with every site reads every pinned device by name; a deleted device is counted', async () => {
    const row = await pendingRow(f, approvalId);
    const list = row.targetDeviceList as Record<string, unknown>;
    expect(list).toMatchObject({ orgName: f.orgName, total: 4, notViewable: 0, notFound: 1 });
    expect((list.devices as Array<{ id: string }>).map((d) => d.id).sort()).toEqual([f.a1, f.a2, f.b1].sort());
    // Display name first, hostname when there is none.
    expect(names(list).sort()).toEqual([`Front desk ${f.tag}`, `Warehouse ${f.tag}`, `swad-a2-${f.tag}`].sort());
  });

  runDb('an approver limited to one site gets counts, not names, for a device on another site', async () => {
    await limitToSites(f, [f.siteA]);
    const row = await pendingRow(f, approvalId);
    const list = row.targetDeviceList as Record<string, unknown>;
    expect(list).toMatchObject({ total: 4, notViewable: 1, notFound: 1 });
    expect((list.devices as Array<{ id: string }>).map((d) => d.id).sort()).toEqual([f.a1, f.a2].sort());
    const serialized = JSON.stringify(list);
    expect(serialized).not.toContain(f.b1);
    expect(serialized).not.toContain('swad-b1-');
    expect(serialized).not.toContain('Warehouse');

    // Judged on the CURRENT site: moving b1 into site A makes it nameable on the next read.
    await getTestDb().update(devices).set({ siteId: f.siteA }).where(eq(devices.id, f.b1));
    const moved = (await pendingRow(f, approvalId)).targetDeviceList as Record<string, unknown>;
    expect(moved).toMatchObject({ total: 4, notViewable: 0, notFound: 1 });
    expect((moved.devices as Array<{ id: string }>).map((d) => d.id)).toContain(f.b1);
  });

  runDb('an approver without devices.read gets counts only', async () => {
    await getTestDb().delete(rolePermissions).where(and(
      eq(rolePermissions.roleId, f.user.roleId),
      inArray(rolePermissions.permissionId, getTestDb().select({ id: permissions.id }).from(permissions)
        .where(and(eq(permissions.resource, PERMISSIONS.DEVICES_READ.resource), eq(permissions.action, PERMISSIONS.DEVICES_READ.action)))),
    ));
    await clearPermissionCache(f.user.id);
    const list = (await pendingRow(f, approvalId)).targetDeviceList;
    expect(list).toMatchObject({ devices: [], total: 4, notViewable: 3, notFound: 1 });
  });

  runDb('GET /approvals/:id and the mobile mount return the same list', async () => {
    await limitToSites(f, [f.siteA]);
    const listed = (await pendingRow(f, approvalId)).targetDeviceList;
    const res = await get(f, `/${approvalId}`);
    expect(res.status, await res.clone().text()).toBe(200);
    const one = (await res.json() as { approval: Record<string, unknown> }).approval;
    expect(one.targetDeviceList).toEqual(listed);
    const mobile = (await pendingRow(f, approvalId, '/mobile/approvals')).targetDeviceList;
    expect(mobile).toEqual(listed);
  });

  runDb('the chat card list follows the chat caller\'s site allowlist and device ceiling', async () => {
    const input = { action: 'remove', orgId: f.orgId, softwareName: 'Zoom', deviceIds: [f.b1, f.a2, f.a1, f.gone] };
    const { canAccessOrg } = buildOrgAccessClosures([f.orgId]);
    const ids = (list: Awaited<ReturnType<typeof resolveCallerRemovalDeviceList>>) => list!.devices.map((d) => d.id).sort();

    const all = await resolveCallerRemovalDeviceList('manage_software_inventory', input, f.orgId, { canAccessOrg });
    expect(all).toMatchObject({ orgName: f.orgName, total: 4, notViewable: 0, notFound: 1 });
    expect(ids(all)).toEqual([f.a1, f.a2, f.b1].sort());

    const siteA = await resolveCallerRemovalDeviceList('manage_software_inventory', input, f.orgId, {
      canAccessOrg, allowedSiteIds: [f.siteA],
    });
    expect(siteA).toMatchObject({ total: 4, notViewable: 1, notFound: 1 });
    expect(ids(siteA)).toEqual([f.a1, f.a2].sort());
    expect(JSON.stringify(siteA)).not.toContain('Warehouse');

    const oneDevice = await resolveCallerRemovalDeviceList('manage_software_inventory', input, f.orgId, {
      canAccessOrg, allowedDeviceIds: [f.a2],
    });
    expect(oneDevice).toMatchObject({ total: 4, notViewable: 2, notFound: 1 });
    expect(ids(oneDevice)).toEqual([f.a2]);

    const otherOrg = buildOrgAccessClosures([randomUUID()]);
    const outside = await resolveCallerRemovalDeviceList('manage_software_inventory', input, f.orgId, {
      canAccessOrg: otherOrg.canAccessOrg,
    });
    expect(outside).toMatchObject({ devices: [], total: 4, notViewable: 3, notFound: 1 });

    expect(await resolveCallerRemovalDeviceList('manage_software_inventory', { ...input, action: 'clear' }, f.orgId, { canAccessOrg }))
      .toBeNull();
  });
});
