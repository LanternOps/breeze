/**
 * What the group delete confirmation says about a device group (#14313):
 * the policies assigned to it and the automations and other groups' rules that
 * name it, against real Postgres as `breeze_app` through the real auth
 * middleware and request RLS context.
 */
import './setup';

import { randomUUID } from 'node:crypto';
import { Hono } from 'hono';
import { eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';

import { getTestDb } from './setup';
import {
  assignUserToOrganization,
  assignUserToPartner,
  createRole,
  createUser,
  grantRolePermissions,
} from './db-utils';
import { seedTwoPartners } from './deviceListQuery.fixtures';
import { automations, configPolicyAssignments, configurationPolicies, deviceGroups, organizationUsers, partnerUsers } from '../../db/schema';
import { createAccessToken } from '../../services/jwt';
import { groupRoutes } from '../../routes/groups';

const runDb = it.runIf(!!process.env.DATABASE_URL);
const app = new Hono().route('/device-groups', groupRoutes);

type Permission = { resource: string; action: string };
type UsageList = { count: number; items: Array<{ id: string; name: string }> };
type UsageBody = { data: { policies: UsageList; automations?: UsageList; groups: UsageList } };

interface Caller {
  request(method: string, path: string, body?: unknown): Promise<Response>;
}

function callerFor(token: string): Caller {
  return {
    request: async (method, path, body) => app.request(path, {
      method,
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    }),
  };
}

async function token(userId: string, email: string, roleId: string, scope: 'partner' | 'organization', partnerId: string, orgId: string | null) {
  return createAccessToken({
    sub: userId, email, roleId, orgId, partnerId, scope, mfa: true, aep: 1, mep: 1, sid: randomUUID(),
  });
}

const ALL: Permission[] = [{ resource: '*', action: '*' }];

async function orgCaller(partnerId: string, orgId: string, options: { siteIds?: string[]; permissions?: Permission[] } = {}): Promise<Caller> {
  const user = await createUser({ partnerId, orgId, email: `gu-org-${randomUUID()}@example.com` });
  const role = await createRole({ scope: 'organization', orgId });
  await grantRolePermissions(role.id, options.permissions ?? ALL);
  await assignUserToOrganization(user.id, orgId, role.id);
  if (options.siteIds) await getTestDb().update(organizationUsers).set({ siteIds: options.siteIds }).where(eq(organizationUsers.userId, user.id));
  return callerFor(await token(user.id, user.email, role.id, 'organization', partnerId, orgId));
}

async function partnerCaller(partnerId: string, selectedOrgIds?: string[]): Promise<Caller> {
  const user = await createUser({ partnerId, email: `gu-partner-${randomUUID()}@example.com` });
  const role = await createRole({ scope: 'partner', partnerId });
  await grantRolePermissions(role.id, ALL);
  await assignUserToPartner(user.id, partnerId, role.id, selectedOrgIds ? 'selected' : 'all');
  if (selectedOrgIds) await getTestDb().update(partnerUsers).set({ orgIds: selectedOrgIds }).where(eq(partnerUsers.userId, user.id));
  return callerFor(await token(user.id, user.email, role.id, 'partner', partnerId, null));
}

async function group(values: { orgId: string | null; partnerId?: string | null; siteId?: string | null; name: string; type?: 'static' | 'dynamic'; filterConditions?: unknown }): Promise<string> {
  const [row] = await getTestDb().insert(deviceGroups).values(values).returning({ id: deviceGroups.id });
  return row!.id;
}

async function usage(caller: Caller, groupId: string): Promise<UsageBody['data']> {
  const res = await caller.request('GET', `/device-groups/${groupId}/usage`);
  if (res.status !== 200) throw new Error(`usage: ${res.status} ${await res.text()}`);
  return (await res.json() as UsageBody).data;
}

type Owner = { orgId: string | null; partnerId: string | null };

async function automation(owner: Owner, name: string, conditions: unknown, extra: Partial<typeof automations.$inferInsert> = {}) {
  await getTestDb().insert(automations).values({
    ...owner, name, trigger: { type: 'manual' }, conditions, actions: [], ...extra,
  });
}

async function policy(owner: Owner, name: string, groupId: string) {
  const [row] = await getTestDb().insert(configurationPolicies).values({ ...owner, name }).returning({ id: configurationPolicies.id });
  await getTestDb().insert(configPolicyAssignments).values({ configPolicyId: row!.id, level: 'device_group', targetId: groupId });
}

const notIn = (groupId: string) => ({ operator: 'AND', conditions: [{ field: 'groupId', operator: 'notEquals', value: groupId }] });
const names = (list: UsageList | undefined) => list?.items.map((item) => item.name);

describe('what uses a device group (#14313)', () => {
  runDb('policies, automations and group rules of the organization; nothing for a group that is not used', async () => {
    const f = await seedTwoPartners();
    const org = { orgId: f.p1.orgA, partnerId: null };
    const kiosks = await group({ orgId: f.p1.orgA, name: 'Kiosks' });
    const other = await group({ orgId: f.p1.orgA, name: 'Other' });
    await group({ orgId: f.p1.orgA, name: 'All but kiosks', type: 'dynamic', filterConditions: notIn(kiosks) });
    await policy(org, 'Kiosk policy', kiosks);
    await automation(org, 'By group', { type: 'groups', groupIds: [other, kiosks] });
    await automation(org, 'By filter', { type: 'filter', filter: notIn(kiosks) });
    await automation(org, 'Other only', { type: 'groups', groupIds: [other] });
    await automation(org, 'Retired', { type: 'groups', groupIds: [kiosks] }, { retiredAt: new Date(), retiredReason: 'operator_retired' });

    for (const reader of [await orgCaller(f.p1.id, f.p1.orgA), await partnerCaller(f.p1.id)]) {
      const data = await usage(reader, kiosks);
      expect(names(data.policies)).toEqual(['Kiosk policy']);
      expect(names(data.automations)).toEqual(['By filter', 'By group']);
      expect(names(data.groups)).toEqual(['All but kiosks']);
      const unused = await group({ orgId: f.p1.orgA, name: `Unused ${randomUUID()}` });
      const empty = { count: 0, items: [] };
      expect(await usage(reader, unused)).toEqual({ policies: empty, automations: empty, groups: empty });
    }
    expect((await (await orgCaller(f.p1.id, f.p1.orgB)).request('GET', `/device-groups/${kiosks}/usage`)).status).toBe(404);
  });

  runDb('a person who cannot read automations gets no automation count', async () => {
    const f = await seedTwoPartners();
    const kiosks = await group({ orgId: f.p1.orgA, name: 'Kiosks' });
    await automation({ orgId: f.p1.orgA, partnerId: null }, 'By group', { type: 'groups', groupIds: [kiosks] });
    const reader = await orgCaller(f.p1.id, f.p1.orgA, { permissions: [{ resource: 'devices', action: 'read' }] });
    expect(await usage(reader, kiosks)).not.toHaveProperty('automations');
  });

  runDb('a site-restricted person sees only what the lists show it', async () => {
    const f = await seedTwoPartners();
    const desk = await group({ orgId: f.p1.orgA, siteId: f.p1.siteA1, name: 'Front desk' });
    const whole = await group({ orgId: f.p1.orgA, name: 'Whole organization' });
    await group({ orgId: f.p1.orgA, name: 'Organization rule', type: 'dynamic', filterConditions: notIn(desk) });
    await group({ orgId: f.p1.orgA, siteId: f.p1.siteA1, name: 'Site rule', type: 'dynamic', filterConditions: notIn(desk) });
    const org = { orgId: f.p1.orgA, partnerId: null };
    await automation(org, 'Desk only', { type: 'groups', groupIds: [desk] });
    await automation(org, 'Desk and all', { type: 'groups', groupIds: [desk, whole] });

    const data = await usage(await orgCaller(f.p1.id, f.p1.orgA, { siteIds: [f.p1.siteA1] }), desk);
    expect(names(data.groups)).toEqual(['Site rule']);
    expect(names(data.automations)).toEqual(['Desk only']);
  });

  runDb("a partner-wide group: the partner's own and its organizations' uses, never another partner's", async () => {
    const f = await seedTwoPartners();
    const wide = await group({ orgId: null, partnerId: f.p1.id, name: 'All laptops' });
    const target = { type: 'groups', groupIds: [wide] };
    await automation({ orgId: null, partnerId: f.p1.id }, 'Partner automation', target);
    await automation({ orgId: f.p1.orgB, partnerId: null }, 'Org B automation', target);
    await automation({ orgId: null, partnerId: f.p2.id }, 'Other partner', target);
    await policy({ orgId: null, partnerId: f.p1.id }, 'Partner policy', wide);

    const full = await usage(await partnerCaller(f.p1.id), wide);
    expect(names(full.automations)).toEqual(['Org B automation', 'Partner automation']);
    expect(names(full.policies)).toEqual(['Partner policy']);
    const limited = await usage(await partnerCaller(f.p1.id, [f.p1.orgA]), wide);
    expect(names(limited.automations)).toEqual(['Partner automation']);
  });
});
