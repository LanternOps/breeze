/**
 * Deleting a device group removes the policy assignments on it, so its devices
 * follow the next policy in line. That needs what removing each assignment
 * needs, on every way to delete a group. Real PostgreSQL, the production auth
 * middleware and the unprivileged application role; a refusal leaves the group,
 * its members and its assignments as they were.
 *
 * Run (needs `pnpm test-stack up`):
 *   cd apps/api && npx vitest run --config vitest.integration.config.ts --maxWorkers 1 \
 *     src/__tests__/integration/deviceGroupDeleteHandoff.integration.test.ts
 */
import './setup';
import { and, eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';

import {
  configPolicyAssignments, configPolicyFeatureLinks, configurationPolicies, deviceGroupMemberships, deviceGroups, softwarePolicies,
} from '../../db/schema';
import { authMiddleware, type AuthContext } from '../../middleware/auth';
import { groupsRoutes as devicesGroupsRoutes } from '../../routes/devices/groups';
import { groupRoutes } from '../../routes/groups';
import type { AiTool } from '../../services/aiTools';
import { registerFleetTools } from '../../services/aiToolsFleet';
import { createDevice, setupTestEnvironment, type TestEnvironment } from './db-utils';
import { getTestDb } from './setup';

const WRITE = ['read', 'write', 'delete'].map((action) => ({ resource: 'devices', action }));
const EXECUTE = [...WRITE, { resource: 'devices', action: 'execute' }];
const UNINSTALLS = { enforceMode: true, remediationOptions: { autoUninstall: true } };
const REPORTS = { enforceMode: false, remediationOptions: null };

const tools = new Map<string, AiTool>();
registerFleetTools(tools);
const app = new Hono();
app.route('/groups', groupRoutes);
app.route('/devices', devicesGroupsRoutes);
// The assistant's tool, called with the session that the middleware resolved.
app.delete('/assistant/:id', authMiddleware, async (c) => c.text(await tools.get('manage_groups')!.handler(
  { action: 'delete', groupId: c.req.param('id') }, c.get('auth') as AuthContext,
)));

const person = (rolePermissions: typeof WRITE, over: { scope?: 'organization' | 'partner'; sessionWithSecondFactor?: boolean } = {}) =>
  setupTestEnvironment({ scope: 'organization', rolePermissions, sessionWithSecondFactor: true, ...over });

/** Ways to delete a group: the status and code each answers with. */
const DOORS = {
  '/groups/:id': '/groups',
  '/devices/groups/:id': '/devices/groups',
  'the assistant': '/assistant',
} as const;
type Door = keyof typeof DOORS;
async function remove(door: Door, env: TestEnvironment, groupId: string) {
  const res = await app.request(`${DOORS[door]}/${groupId}`, { method: 'DELETE', headers: { Authorization: `Bearer ${env.token}` } });
  const text = await res.text();
  let body: { code?: string; error?: string } = {};
  try { body = JSON.parse(text); } catch { /* the middleware answers in plain text */ }
  return { ok: res.status === 200 && !body.error, status: res.status, code: body.code, text };
}

type Owner = { orgId: string } | { partnerId: string };
/** An active configuration policy that links a software policy of this kind. */
async function policy(owner: Owner, kind: typeof UNINSTALLS | typeof REPORTS) {
  const [software] = await getTestDb().insert(softwarePolicies)
    .values({ name: 'List', mode: 'blocklist', rules: { software: [{ name: 'Zoom' }] }, ...owner, ...kind } as typeof softwarePolicies.$inferInsert)
    .returning();
  const [config] = await getTestDb().insert(configurationPolicies).values({ name: 'Policy', status: 'active', ...owner }).returning();
  await getTestDb().insert(configPolicyFeatureLinks)
    .values({ configPolicyId: config!.id, featureType: 'software_policy', featurePolicyId: software!.id });
  return config!.id;
}
const assign = (configPolicyId: string, level: 'partner' | 'organization' | 'device_group', targetId: string, priority = 0) =>
  getTestDb().insert(configPolicyAssignments).values({ configPolicyId, level, targetId, priority });

/** A group with one device in it. */
async function groupWithDevice(env: TestEnvironment, owner: Owner = { orgId: env.organization.id }) {
  const device = await createDevice({ orgId: env.organization.id, siteId: env.site.id });
  const [group] = await getTestDb().insert(deviceGroups).values({ name: 'Front desk', type: 'static', ...owner }).returning();
  await getTestDb().insert(deviceGroupMemberships).values({ groupId: group!.id, deviceId: device.id, orgId: env.organization.id });
  return group!.id;
}
async function stateOf(groupId: string) {
  return {
    groups: (await getTestDb().select().from(deviceGroups).where(eq(deviceGroups.id, groupId))).length,
    members: (await getTestDb().select().from(deviceGroupMemberships).where(eq(deviceGroupMemberships.groupId, groupId))).length,
    assignments: (await getTestDb().select().from(configPolicyAssignments)
      .where(and(eq(configPolicyAssignments.level, 'device_group'), eq(configPolicyAssignments.targetId, groupId)))).length,
  };
}
const GONE = { groups: 0, members: 0, assignments: 0 };

/** The group's policy only reports; the organization's uninstalls software by itself. */
async function handsOver(env: TestEnvironment) {
  const groupId = await groupWithDevice(env);
  const owner = { orgId: env.organization.id };
  await assign(await policy(owner, UNINSTALLS), 'organization', env.organization.id);
  await assign(await policy(owner, REPORTS), 'device_group', groupId);
  return groupId;
}

describe.each(Object.keys(DOORS) as Door[])('%s: a delete that hands devices to a policy that uninstalls by itself', (door) => {
  it('needs devices.execute, and changes nothing without it', async () => {
    const env = await person(WRITE);
    const groupId = await handsOver(env);
    const res = await remove(door, env, groupId);
    expect(res.ok, res.text).toBe(false);
    if (door !== 'the assistant') expect(res.status).toBe(403);
    expect(res.code).toBe('ARM_REMOVE_EXECUTE_DENIED');
    expect(await stateOf(groupId)).toEqual({ groups: 1, members: 1, assignments: 1 });
  });

  it('needs MFA', async () => {
    const env = await person(EXECUTE, { sessionWithSecondFactor: false });
    const groupId = await handsOver(env);
    const res = await remove(door, env, groupId);
    expect(res.ok, res.text).toBe(false);
    if (door !== 'the assistant') expect(res.status).toBe(403);
    expect(res.text).toContain('MFA');
    expect(await stateOf(groupId)).toEqual({ groups: 1, members: 1, assignments: 1 });
  });

  it('is done with both', async () => {
    const env = await person(EXECUTE);
    const groupId = await handsOver(env);
    const res = await remove(door, env, groupId);
    expect(res.ok, res.text).toBe(true);
    expect(await stateOf(groupId)).toEqual(GONE);
  });

  it('devices.write is enough when nothing is handed over', async () => {
    const env = await person(WRITE);
    const owner = { orgId: env.organization.id };
    const bare = await groupWithDevice(env);
    // The policy that uninstalls is on the group itself, in second place: both
    // assignments go with the group.
    const both = await groupWithDevice(env);
    await assign(await policy(owner, REPORTS), 'device_group', both, 0);
    await assign(await policy(owner, UNINSTALLS), 'device_group', both, 1);
    // The next policy in line only reports.
    const harmless = await groupWithDevice(env);
    await assign(await policy(owner, REPORTS), 'organization', env.organization.id);
    await assign(await policy(owner, REPORTS), 'device_group', harmless);
    for (const groupId of [bare, both, harmless]) {
      const res = await remove(door, env, groupId);
      expect(res.ok, res.text).toBe(true);
      expect(await stateOf(groupId)).toEqual(GONE);
    }
  });
});

describe.each(Object.keys(DOORS) as Door[])('%s: a group that carries an assignment the caller cannot remove', (door) => {
  it('stays as it is, and the answer names no policy, partner or group', async () => {
    const env = await person(EXECUTE);
    const groupId = await groupWithDevice(env);
    await assign(await policy({ partnerId: env.partner.id }, REPORTS), 'device_group', groupId, 0);
    await assign(await policy({ orgId: env.organization.id }, REPORTS), 'device_group', groupId, 1);
    const res = await remove(door, env, groupId);
    expect(res.ok, res.text).toBe(false);
    if (door !== 'the assistant') expect(res.status, res.text).toBe(409);
    expect(JSON.parse(res.text)).toEqual({ error: expect.stringMatching(/not deleted/), code: door === 'the assistant' ? 'HAS_OTHER_ASSIGNMENTS' : 'GROUP_HAS_OTHER_ASSIGNMENTS' });
    for (const text of [env.partner.name, env.partner.id, 'Policy', 'Front desk', groupId]) expect(res.text).not.toContain(text);
    expect(await stateOf(groupId)).toEqual({ groups: 1, members: 1, assignments: 2 });
  });

  it('is deleted by a person who may remove it', async () => {
    const env = await person(EXECUTE, { scope: 'partner' });
    const groupId = await groupWithDevice(env);
    await assign(await policy({ partnerId: env.partner.id }, REPORTS), 'device_group', groupId);
    const res = await remove(door, env, groupId);
    expect(res.ok, res.text).toBe(true);
    expect(await stateOf(groupId)).toEqual(GONE);
  });
});

describe('DELETE /groups/:id', () => {
  it('judges every assignment on the group', async () => {
    const env = await person(WRITE);
    const groupId = await groupWithDevice(env);
    const owner = { orgId: env.organization.id };
    await assign(await policy(owner, UNINSTALLS), 'organization', env.organization.id);
    const [empty] = await getTestDb().insert(configurationPolicies).values({ name: 'Empty', status: 'active', ...owner }).returning();
    await assign(empty!.id, 'device_group', groupId, 0);
    await assign(await policy(owner, REPORTS), 'device_group', groupId, 1);
    expect((await remove('/groups/:id', env, groupId)).code).toBe('ARM_REMOVE_EXECUTE_DENIED');
    expect(await stateOf(groupId)).toEqual({ groups: 1, members: 1, assignments: 2 });
  });

  it('a policy with privileged access settings on the group needs pam.manage_policy, as removing the assignment does', async () => {
    for (const [permissions, code] of [
      [EXECUTE, 'PAM_MANAGE_POLICY_REQUIRED'],
      [[...WRITE, { resource: 'pam', action: 'manage_policy' }], undefined],
    ] as const) {
      const env = await person([...permissions]);
      const groupId = await groupWithDevice(env);
      const [config] = await getTestDb().insert(configurationPolicies)
        .values({ name: 'PAM', status: 'active', orgId: env.organization.id }).returning();
      await getTestDb().insert(configPolicyFeatureLinks)
        .values({ configPolicyId: config!.id, featureType: 'pam', inlineSettings: { uacInterceptionEnabled: true } });
      await assign(config!.id, 'device_group', groupId);
      const res = await remove('/groups/:id', env, groupId);
      expect(res.code, res.text).toBe(code);
      expect(await stateOf(groupId)).toEqual(code ? { groups: 1, members: 1, assignments: 1 } : GONE);
    }
  });

  it('a group of the whole partner follows the same rule, for the devices of its organizations', async () => {
    for (const [permissions, code] of [[WRITE, 'ARM_REMOVE_EXECUTE_DENIED'], [EXECUTE, undefined]] as const) {
      const env = await person([...permissions], { scope: 'partner' });
      const owner = { partnerId: env.partner.id };
      const groupId = await groupWithDevice(env, owner);
      await assign(await policy({ orgId: env.organization.id }, UNINSTALLS), 'organization', env.organization.id);
      await assign(await policy(owner, REPORTS), 'device_group', groupId);
      const res = await remove('/groups/:id', env, groupId);
      expect(res.code, res.text).toBe(code);
      expect(await stateOf(groupId)).toEqual(code ? { groups: 1, members: 1, assignments: 1 } : GONE);
    }
  });

  it('of the whole partner is noted on the policies that were assigned to it', async () => {
    const env = await person([...EXECUTE], { scope: 'partner' });
    const owner = { partnerId: env.partner.id };
    const groupId = await groupWithDevice(env, owner);
    const policyId = await policy(owner, REPORTS);
    await assign(policyId, 'device_group', groupId);
    const before = new Date(Date.now() - 3_600_000);
    await getTestDb().update(configurationPolicies).set({ updatedAt: before }).where(eq(configurationPolicies.id, policyId));
    expect((await remove('/groups/:id', env, groupId)).code).toBeUndefined();
    const [row] = await getTestDb().select({ at: configurationPolicies.updatedAt }).from(configurationPolicies).where(eq(configurationPolicies.id, policyId));
    expect(row!.at.getTime()).toBeGreaterThan(before.getTime());
  });
});
