/** W3: real request-role RLS, JWT authorization, assignment and delete-lock regressions. */
import './setup';

import { randomUUID } from 'node:crypto';
import { afterAll, describe, expect, it } from 'vitest';
import { eq, inArray } from 'drizzle-orm';
import { Hono } from 'hono';
import { db, withSystemDbAccessContext } from '../../db';
import {
  configurationPolicies, configPolicyAssignments, deviceGroups, deviceGroupMemberships,
  groupMembershipLog, organizations, partnerUsers,
} from '../../db/schema';
import { groupRoutes } from '../../routes/groups';
import { configPolicyRoutes } from '../../routes/configurationPolicies';
import { createAccessToken } from '../../services/jwt';
import { shutdownPartnerGroupEvaluationJobs } from '../../jobs/partnerGroupEvaluationJobs';
import { shutdownPeripheralJobs } from '../../jobs/peripheralJobs';
import { closeRedis } from '../../services/redis';
import { evaluatePartnerGroupForOrg } from '../../services/partnerGroupEvaluation';
import { resolveAssignmentDevices } from '../../services/configPolicyAssignmentDevices';
import type { FilterConditionGroup } from '../../services/filterEngine';
import {
  assignUserToOrganization, assignUserToPartner, createOrganization, createRole,
  createSite, createUser, grantRolePermissions, setupTestEnvironment,
} from './db-utils';
import { seedDevice, seedGroup } from './partnerDeviceGroupEvaluation.helpers';

const runDb = it.runIf(!!process.env.DATABASE_URL);
afterAll(async () => {
  await shutdownPartnerGroupEvaluationJobs();
  await shutdownPeripheralJobs();
  await closeRedis();
});
const FILTER: FilterConditionGroup = {
  operator: 'AND', conditions: [{ field: 'architecture', operator: 'equals', value: 'x64' }],
};

function makeApp() {
  const app = new Hono();
  app.route('/groups', groupRoutes);
  app.route('/configuration-policies', configPolicyRoutes);
  return app;
}

function request(app: Hono, token: string, path: string, method = 'GET', body?: unknown) {
  return app.request(path, {
    method,
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

async function tokenFor(
  partnerId: string,
  options: { orgId?: string; orgAccess?: 'all' | 'selected' | 'none'; orgIds?: string[]; readOnly?: boolean } = {},
) {
  const scope = options.orgId ? 'organization' : 'partner';
  const user = await createUser({ partnerId, orgId: options.orgId, email: `${randomUUID()}@example.com` });
  const role = await createRole({ scope, partnerId, orgId: options.orgId });
  await grantRolePermissions(role.id, options.readOnly
    ? [{ resource: 'devices', action: 'read' }]
    : [{ resource: '*', action: '*' }]);
  if (options.orgId) {
    await assignUserToOrganization(user.id, options.orgId, role.id);
  } else {
    const membership = await assignUserToPartner(user.id, partnerId, role.id, options.orgAccess ?? 'all');
    if (options.orgIds) {
      await withSystemDbAccessContext(() => db.update(partnerUsers)
        .set({ orgIds: options.orgIds }).where(eq(partnerUsers.id, membership.id)));
    }
  }
  // Match a web organization session: partnerId is deliberately NULL in the JWT.
  return createAccessToken({
    sub: user.id, email: user.email, roleId: role.id, scope,
    orgId: options.orgId ?? null, partnerId: options.orgId ? null : partnerId,
    mfa: true, aep: 1, mep: 1, sid: randomUUID(),
  });
}

async function populatedFixture() {
  const env = await setupTestEnvironment({ scope: 'partner' });
  const otherOrg = await createOrganization({ partnerId: env.partner.id });
  const otherSite = await createSite({ orgId: otherOrg.id });
  const ownDeviceId = await seedDevice(env.organization.id, env.site.id);
  const otherDeviceId = await seedDevice(otherOrg.id, otherSite.id);
  const group = await seedGroup(env.partner.id, FILTER);
  for (const orgId of [env.organization.id, otherOrg.id]) {
    const result = await evaluatePartnerGroupForOrg(group.id, orgId);
    expect(result.ok).toBe(true);
    expect(result.added).toBe(1);
  }
  return { env, group, otherOrg, ownDeviceId, otherDeviceId };
}

async function assertStatus(response: Response, status: number) {
  const raw = await response.text();
  expect(response.status, raw).toBe(status);
  return JSON.parse(raw);
}

function assertNoFilter(raw: string) {
  expect(raw).not.toContain('architecture');
  expect(raw).not.toContain('x64');
}

async function seedPolicy(owner: { orgId: string } | { partnerId: string }) {
  return withSystemDbAccessContext(async () => {
    const [policy] = await db.insert(configurationPolicies).values({
      ...owner, name: `W3 assignment ${randomUUID()}`, status: 'active',
    }).returning();
    if (!policy) throw new Error('missing configuration policy fixture');
    return policy;
  });
}

describe('partner-owned device group REST API (#10521 W3)', () => {
  runDb('a partner group rule is stored as checked: number ranges keep numbers, 30 February is refused on create and update (#14387)', async () => {
    const env = await setupTestEnvironment({ scope: 'partner' });
    const app = makeApp();
    const all = await tokenFor(env.partner.id);
    const range = (field: string, from: unknown, to: unknown) => ({
      operator: 'AND', conditions: [{ field, operator: 'between', value: { from, to } }],
    });
    const impossible = range('lastSeenAt', '2026-02-30', '2026-04-01T00:00:00.000Z');
    const stored = async (id: string) => (await withSystemDbAccessContext(() => db.select().from(deviceGroups)
      .where(eq(deviceGroups.id, id))))[0];
    const refused = async (res: Response) => {
      const text = await res.text();
      expect(res.status, text).toBe(400);
      expect(text).toContain('2026-02-30');
    };

    const base = { ownerScope: 'partner', name: 'Partner range', type: 'dynamic' };
    await refused(await request(app, all, `/groups?orgId=${env.organization.id}`, 'POST', { ...base, filterConditions: impossible }));
    const created = await assertStatus(await request(app, all, `/groups?orgId=${env.organization.id}`, 'POST', {
      ...base, filterConditions: range('uptimeSeconds', '10', '90'),
    }), 201);
    expect((await stored(created.data.id))?.filterConditions).toEqual(range('uptimeSeconds', 10, 90));

    await refused(await request(app, all, `/groups/${created.data.id}`, 'PATCH', { filterConditions: impossible }));
    expect(await stored(created.data.id)).toMatchObject({ filterConditions: range('uptimeSeconds', 10, 90), filterRevision: 1 });

    const dates = range('lastSeenAt', '2026-03-02', '2026-04-01T00:00:00.000Z');
    const first = await request(app, all, `/groups/${created.data.id}`, 'PATCH', { filterConditions: dates });
    if (first.status === 409) {
      const unconfirmed = await first.json() as { changes: Array<{ groupId: string; direction: string; revision: number }> };
      const confirmReviewChange = unconfirmed.changes.map(({ groupId, direction, revision }) => ({ groupId, direction, revision }));
      await assertStatus(await request(app, all, `/groups/${created.data.id}`, 'PATCH', { filterConditions: dates, confirmReviewChange }), 200);
    } else {
      expect(first.status, await first.text()).toBe(200);
    }
    expect((await stored(created.data.id))?.filterConditions).toEqual(dates);
  });

  runDb('a rule edited to 30 February is refused and the stored rule kept; a too-deep stored rule takes a valid replacement (#14387)', async () => {
    const env = await setupTestEnvironment({ scope: 'partner' });
    const app = makeApp();
    const all = await tokenFor(env.partner.id);
    // Range texts as a request body sends them and the store keeps them.
    const between = (from: string) => ({
      operator: 'AND', conditions: [{ field: 'lastSeenAt', operator: 'between', value: { from, to: '2026-04-01' } }],
    }) as unknown as FilterConditionGroup;
    const group = await seedGroup(env.partner.id, between('2026-03-02'));
    const stored = async () => (await withSystemDbAccessContext(() => db.select().from(deviceGroups)
      .where(eq(deviceGroups.id, group.id))))[0];

    // 30 February is a different text, which a date parser rolls to 2 March.
    const refused = await request(app, all, `/groups/${group.id}`, 'PATCH', { filterConditions: between('2026-02-30') });
    const refusedText = await refused.text();
    expect(refused.status, refusedText).toBe(400);
    expect(refusedText).toContain('2026-02-30');
    expect(await stored()).toMatchObject({ filterConditions: between('2026-03-02'), filterRevision: group.filterRevision });

    // The valid rule sent back with a rename still saves.
    await assertStatus(await request(app, all, `/groups/${group.id}`, 'PATCH', {
      name: 'Renamed range', filterConditions: between('2026-03-02'),
    }), 200);

    // A stored rule nested past the bound (and past the depth at which a
    // recursive parse overflows) reads as changed: a valid replacement saves.
    let deep: unknown = { field: 'hostname', operator: 'equals', value: 'x' };
    for (let i = 0; i < 1_000; i++) deep = { operator: 'AND', conditions: [deep] };
    await withSystemDbAccessContext(() => db.update(deviceGroups).set({ filterConditions: deep as FilterConditionGroup })
      .where(eq(deviceGroups.id, group.id)));
    // The replacement passes the rule checks; it moves the group out of
    // review, which the save asks to confirm before it writes.
    const unconfirmed = await assertStatus(await request(app, all, `/groups/${group.id}`, 'PATCH', { filterConditions: FILTER }), 409);
    expect(unconfirmed.code).toBe('GROUP_REVIEW_CHANGE_CONFIRMATION_REQUIRED');
    const confirmReviewChange = (unconfirmed.changes as Array<{ groupId: string; direction: string; revision: number }>)
      .map(({ groupId, direction, revision }) => ({ groupId, direction, revision }));
    await assertStatus(await request(app, all, `/groups/${group.id}`, 'PATCH', { filterConditions: FILTER, confirmReviewChange }), 200);
    expect((await stored())?.filterConditions).toEqual(FILTER);
  });

  runDb('P-all creates with token ownership; P-sel and org admins are denied; filter PATCH increments exactly once', async () => {
    const env = await setupTestEnvironment({ scope: 'partner' });
    const app = makeApp();
    const all = await tokenFor(env.partner.id);
    const selected = await tokenFor(env.partner.id, { orgAccess: 'selected', orgIds: [env.organization.id] });
    const orgAdmin = await tokenFor(env.partner.id, { orgId: env.organization.id });
    const payload = { ownerScope: 'partner', name: 'All x64 devices', type: 'dynamic', filterConditions: FILTER };
    await assertStatus(await request(app, selected, '/groups', 'POST', payload), 403);
    await assertStatus(await request(app, orgAdmin, '/groups', 'POST', payload), 403);
    const created = await assertStatus(await request(app, all, `/groups?orgId=${env.organization.id}`, 'POST', payload), 201);
    expect(created.data).toMatchObject({
      orgId: null, partnerId: env.partner.id, siteId: null, parentId: null,
      ownerScope: 'partner', deviceCount: 0, evaluation: { state: 'pending' },
    });
    const before = await withSystemDbAccessContext(() => db.select().from(deviceGroups)
      .where(eq(deviceGroups.id, created.data.id)));
    expect(before).toHaveLength(1);
    expect(before[0]).toMatchObject({ orgId: null, partnerId: env.partner.id, filterRevision: 1 });
    const changedFilter: FilterConditionGroup = {
      operator: 'AND', conditions: [{ field: 'osType', operator: 'equals', value: 'linux' }],
    };
    await assertStatus(await request(app, all, `/groups/${created.data.id}`, 'PATCH', { filterConditions: changedFilter }), 200);
    const after = await withSystemDbAccessContext(() => db.select().from(deviceGroups)
      .where(eq(deviceGroups.id, created.data.id)));
    expect(after[0]).toMatchObject({ orgId: null, partnerId: env.partner.id, filterRevision: 2, filterConditions: changedFilter });
  });

  runDb('OD5 exposes only name, ownership and own-org membership to web org sessions, with no filter leak', async () => {
    const { env, group, ownDeviceId, otherDeviceId } = await populatedFixture();
    const app = makeApp();
    const reader = await tokenFor(env.partner.id, { orgId: env.organization.id, readOnly: true });
    const orgAdmin = await tokenFor(env.partner.id, { orgId: env.organization.id });
    for (const path of ['/groups?ownerScope=all', `/groups/${group.id}`]) {
      const response = await request(app, reader, path);
      const raw = await response.text();
      expect(response.status, raw).toBe(200);
      assertNoFilter(raw);
      const body = JSON.parse(raw);
      const dto = Array.isArray(body.data) ? body.data.find((row: { id: string }) => row.id === group.id) : body.data;
      expect(dto).toMatchObject({
        id: group.id, name: group.name, ownerScope: 'partner', orgId: null,
        partnerId: env.partner.id, deviceCount: 1, siteId: null, parentId: null,
        filterConditions: null, rules: null, filterFieldsUsed: [], evaluation: null,
      });
      expect(dto).not.toHaveProperty('policy');
    }
    const members = await request(app, reader, `/groups/${group.id}/devices`);
    const rawMembers = await members.text();
    expect(members.status, rawMembers).toBe(200);
    assertNoFilter(rawMembers);
    expect(JSON.parse(rawMembers).data).toEqual([expect.objectContaining({ deviceId: ownDeviceId, orgId: env.organization.id })]);
    expect(rawMembers).not.toContain(otherDeviceId);

    const unknown = await request(app, reader, `/groups/${randomUUID()}`);
    const unknownBody = await unknown.text();
    expect(unknown.status).toBe(404);
    expect(unknownBody).toBe(JSON.stringify({ error: 'Group not found' }));
    for (const [method, suffix, body] of [
      ['PATCH', '', { name: 'forbidden' }], ['DELETE', '', undefined],
      ['POST', '/preview', {}], ['GET', '/membership-log', undefined],
    ] satisfies Array<[string, string, unknown]>) {
      const response = await request(app, orgAdmin, `/groups/${group.id}${suffix}`, method, body);
      expect(response.status).toBe(404);
      expect(await response.text()).toBe(unknownBody);
    }
    for (const method of ['PATCH', 'DELETE']) {
      const response = await request(app, reader, `/groups/${group.id}`, method, { name: 'forbidden' });
      expect(response.status).toBe(404);
      expect(await response.text()).toBe(unknownBody);
    }
    const foreign = await setupTestEnvironment();
    const foreignReader = await tokenFor(foreign.partner.id, { orgId: foreign.organization.id, readOnly: true });
    const foreignKnown = await request(app, foreignReader, `/groups/${group.id}`);
    const foreignUnknown = await request(app, foreignReader, `/groups/${randomUUID()}`);
    expect(foreignKnown.status).toBe(foreignUnknown.status);
    expect(foreignKnown.status).toBe(404);
    expect(await foreignKnown.text()).toBe(await foreignUnknown.text());
    const foreignList = await assertStatus(await request(app, foreignReader, '/groups?ownerScope=all'), 200);
    expect(foreignList.data).not.toEqual(expect.arrayContaining([expect.objectContaining({ id: group.id })]));
  });

  runDb('the list counts a partner-wide group over every accessible org whatever ?orgId the header sends (#14316)', async () => {
    const { env, group, otherOrg } = await populatedFixture();
    const app = makeApp();
    const countFor = async (token: string, orgId: string) => {
      const list = await assertStatus(await request(app, token, `/groups?ownerScope=all&orgId=${orgId}`), 200);
      return list.data.find((row: { id: string }) => row.id === group.id)?.deviceCount;
    };
    const all = await tokenFor(env.partner.id);
    expect(await countFor(all, env.organization.id)).toBe(2);
    expect(await countFor(all, otherOrg.id)).toBe(2);
    const selected = await tokenFor(env.partner.id, { orgAccess: 'selected', orgIds: [env.organization.id] });
    expect(await countFor(selected, env.organization.id)).toBe(1);
    const orgReader = await tokenFor(env.partner.id, { orgId: env.organization.id, readOnly: true });
    expect(await countFor(orgReader, env.organization.id)).toBe(1);
  });

  runDb('P-sel reads definitions but counts, device rows and membership logs stay within selected orgs', async () => {
    const { env, group, ownDeviceId, otherDeviceId } = await populatedFixture();
    const app = makeApp();
    const selected = await tokenFor(env.partner.id, { orgAccess: 'selected', orgIds: [env.organization.id] });
    const detail = await assertStatus(await request(app, selected, `/groups/${group.id}`), 200);
    expect(detail.data).toMatchObject({ deviceCount: 1, filterConditions: FILTER });
    const list = await assertStatus(await request(app, selected, '/groups?ownerScope=partner'), 200);
    expect(list.data).toEqual(expect.arrayContaining([expect.objectContaining({ id: group.id, deviceCount: 1 })]));
    const members = await assertStatus(await request(app, selected, `/groups/${group.id}/devices`), 200);
    expect(members.data).toEqual([expect.objectContaining({ deviceId: ownDeviceId, orgId: env.organization.id })]);
    const logs = await assertStatus(await request(app, selected, `/groups/${group.id}/membership-log`), 200);
    expect(logs.total).toBe(1);
    expect(logs.data).toEqual([expect.objectContaining({ deviceId: ownDeviceId })]);
    expect(JSON.stringify(logs)).not.toContain(otherDeviceId);
    await assertStatus(await request(app, selected, `/groups/${group.id}`, 'PATCH', { name: 'denied' }), 403);
    await assertStatus(await request(app, selected, `/groups/${group.id}`, 'DELETE'), 403);
  });

  runDb('partner preview evaluates selected orgs only for P-sel and both orgs for P-all', async () => {
    const { env, group, otherOrg, ownDeviceId, otherDeviceId } = await populatedFixture();
    const app = makeApp();
    const selected = await tokenFor(env.partner.id, { orgAccess: 'selected', orgIds: [env.organization.id] });
    const all = await tokenFor(env.partner.id);
    const selectedResponse = await request(app, selected, `/groups/${group.id}/preview`, 'POST', {});
    const selectedRaw = await selectedResponse.text();
    expect(selectedResponse.status, selectedRaw).toBe(200);
    const selectedPreview = JSON.parse(selectedRaw).data;
    expect(selectedPreview).toMatchObject({ totalCount: 1, partial: false, evaluatedOrgs: 1, totalOrgs: 1 });
    expect(selectedPreview.devices).toEqual([
      expect.objectContaining({ id: ownDeviceId, orgId: env.organization.id }),
    ]);
    expect(selectedRaw).not.toContain(otherDeviceId);
    expect(selectedRaw).not.toContain(otherOrg.id);

    const allPreview = await assertStatus(await request(app, all, `/groups/${group.id}/preview`, 'POST', {}), 200);
    expect(allPreview.data).toMatchObject({ totalCount: 2, partial: false, evaluatedOrgs: 2, totalOrgs: 2 });
    expect(allPreview.data.devices).toHaveLength(2);
    expect(allPreview.data.devices).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: ownDeviceId, orgId: env.organization.id }),
      expect.objectContaining({ id: otherDeviceId, orgId: otherOrg.id }),
    ]));
  });

  runDb('P-other cannot distinguish a partner group from an unknown id on any read or write surface', async () => {
    const { group } = await populatedFixture();
    const foreign = await setupTestEnvironment({ scope: 'partner' });
    const foreignGroup = await seedGroup(foreign.partner.id, FILTER);
    const foreignToken = await tokenFor(foreign.partner.id);
    const app = makeApp();
    const before = await withSystemDbAccessContext(() => db.select().from(deviceGroups)
      .where(eq(deviceGroups.id, group.id)));
    expect(before).toHaveLength(1);
    const unknownId = randomUUID();
    for (const [method, suffix, body] of [
      ['GET', '', undefined], ['GET', '/devices', undefined],
      ['GET', '/membership-log', undefined], ['POST', '/preview', {}],
      ['PATCH', '', { name: 'Cross-partner change denied' }], ['DELETE', '', undefined],
    ] satisfies Array<[string, string, unknown]>) {
      const known = await request(app, foreignToken, `/groups/${group.id}${suffix}`, method, body);
      const unknown = await request(app, foreignToken, `/groups/${unknownId}${suffix}`, method, body);
      const knownBody = await known.text();
      const unknownBody = await unknown.text();
      expect(known.status, `${method} ${suffix}: ${knownBody}`).toBe(404);
      expect(known.status).toBe(unknown.status);
      expect(knownBody).toBe(unknownBody);
      expect(knownBody).toBe(JSON.stringify({ error: 'Group not found' }));
    }
    for (const ownerScope of ['partner', 'all']) {
      const listResponse = await request(app, foreignToken, `/groups?ownerScope=${ownerScope}`);
      const rawList = await listResponse.text();
      expect(listResponse.status, rawList).toBe(200);
      expect(rawList).not.toContain(group.id);
      expect(JSON.parse(rawList).data).toEqual(expect.arrayContaining([
        expect.objectContaining({ id: foreignGroup.id }),
      ]));
    }
    const after = await withSystemDbAccessContext(() => db.select().from(deviceGroups)
      .where(eq(deviceGroups.id, group.id)));
    expect(after).toEqual(before);
  });

  runDb('a read-only P-all user cannot PATCH or DELETE a readable partner group', async () => {
    const { env, group } = await populatedFixture();
    const reader = await tokenFor(env.partner.id, { orgAccess: 'all', readOnly: true });
    const app = makeApp();
    const before = await withSystemDbAccessContext(() => db.select().from(deviceGroups)
      .where(eq(deviceGroups.id, group.id)));
    expect(before).toHaveLength(1);
    const readable = await assertStatus(await request(app, reader, `/groups/${group.id}`), 200);
    expect(readable.data.id).toBe(group.id);
    const patch = await request(app, reader, `/groups/${group.id}`, 'PATCH', { name: 'Read-only change denied' });
    expect(patch.status, await patch.text()).toBe(403);
    const deleted = await request(app, reader, `/groups/${group.id}`, 'DELETE');
    expect(deleted.status, await deleted.text()).toBe(403);
    const after = await withSystemDbAccessContext(() => db.select().from(deviceGroups)
      .where(eq(deviceGroups.id, group.id)));
    expect(after).toEqual(before);
  });

  runDb('a partner-B policy targeting partner A’s group is indistinguishable from an unknown target and creates no assignment', async () => {
    const { group } = await populatedFixture();
    const foreign = await setupTestEnvironment({ scope: 'partner' });
    const foreignPolicy = await seedPolicy({ partnerId: foreign.partner.id });
    const foreignToken = await tokenFor(foreign.partner.id);
    const app = makeApp();
    const path = `/configuration-policies/${foreignPolicy.id}/assignments`;
    const known = await request(app, foreignToken, path, 'POST', { level: 'device_group', targetId: group.id });
    const unknown = await request(app, foreignToken, path, 'POST', { level: 'device_group', targetId: randomUUID() });
    const knownBody = await known.text();
    const unknownBody = await unknown.text();
    expect(known.status, knownBody).toBe(403);
    expect(known.status).toBe(unknown.status);
    expect(knownBody).toBe(unknownBody);
    const assignments = await withSystemDbAccessContext(() => db.select().from(configPolicyAssignments)
      .where(eq(configPolicyAssignments.configPolicyId, foreignPolicy.id)));
    expect(assignments).toHaveLength(0);
  });

  runDb('deletes five member orgs including a suspended org, with a lower UUID non-member org and three assignments, atomically', async () => {
    const env = await setupTestEnvironment({ scope: 'partner' });
    const lowOrgId = `00000000-0000-4000-8000-${randomUUID().slice(-12)}`;
    await withSystemDbAccessContext(() => db.insert(organizations).values({
      id: lowOrgId, partnerId: env.partner.id, name: 'Lowest UUID non-member org',
      slug: `low-${randomUUID()}`, status: 'active', type: 'customer', currencyCode: 'USD',
    }));
    // Assignment exports touch this low org even though membership deletion does not.
    const orgIds = [env.organization.id];
    await seedDevice(env.organization.id, env.site.id);
    for (let index = 0; index < 4; index++) {
      const org = await createOrganization({ partnerId: env.partner.id });
      const site = await createSite({ orgId: org.id });
      await seedDevice(org.id, site.id);
      orgIds.push(org.id);
    }
    for (const orgId of orgIds) expect(orgId > lowOrgId).toBe(true);
    expect(orgIds).not.toContain(lowOrgId);
    const suspendedOrgId = orgIds[4];
    if (!suspendedOrgId) throw new Error('missing suspended org');
    const group = await seedGroup(env.partner.id, FILTER);
    for (const orgId of orgIds) {
      const result = await evaluatePartnerGroupForOrg(group.id, orgId);
      expect(result.added).toBe(1);
    }
    const policyIds: string[] = [];
    // Separate fixture transactions avoid creating a lock-order failure in the seed itself.
    for (let index = 0; index < 3; index++) {
      const policy = await seedPolicy({ partnerId: env.partner.id });
      policyIds.push(policy.id);
      await withSystemDbAccessContext(() => db.insert(configPolicyAssignments).values({
        configPolicyId: policy.id, level: 'device_group', targetId: group.id, priority: 4,
      }));
    }
    await withSystemDbAccessContext(() => db.update(organizations).set({ status: 'suspended' })
      .where(eq(organizations.id, suspendedOrgId)));
    const before = await withSystemDbAccessContext(async () => ({
      memberships: await db.select().from(deviceGroupMemberships).where(eq(deviceGroupMemberships.groupId, group.id)),
      logs: await db.select().from(groupMembershipLog).where(eq(groupMembershipLog.groupId, group.id)),
      assignments: await db.select().from(configPolicyAssignments).where(inArray(configPolicyAssignments.configPolicyId, policyIds)),
    }));
    expect(before.memberships).toHaveLength(5);
    expect(before.memberships.map(row => row.orgId).sort()).toEqual([...orgIds].sort());
    expect(before.memberships.some(row => row.orgId === lowOrgId)).toBe(false);
    expect(before.logs).toHaveLength(5);
    expect(before.assignments).toHaveLength(3);
    const all = await tokenFor(env.partner.id);
    // Real route + breeze_app connection: any P0001 ascending-order or 23503 FK abort is a 500 here.
    await assertStatus(await request(makeApp(), all, `/groups/${group.id}`, 'DELETE'), 200);
    await withSystemDbAccessContext(async () => {
      expect(await db.select().from(deviceGroups).where(eq(deviceGroups.id, group.id))).toHaveLength(0);
      expect(await db.select().from(deviceGroupMemberships).where(eq(deviceGroupMemberships.groupId, group.id))).toHaveLength(0);
      expect(await db.select().from(groupMembershipLog).where(eq(groupMembershipLog.groupId, group.id))).toHaveLength(0);
      expect(await db.select().from(configPolicyAssignments).where(inArray(configPolicyAssignments.configPolicyId, policyIds))).toHaveLength(0);
    });
  });

  runDb('deletes a partner group with members and no assignments despite a lower non-member org', async () => {
    const { env, group, otherOrg } = await populatedFixture();
    const lowOrgId = `00000000-0000-4000-8000-${randomUUID().slice(-12)}`;
    await withSystemDbAccessContext(() => db.insert(organizations).values({
      id: lowOrgId, partnerId: env.partner.id, name: 'Non-member org without assignments',
      slug: `low-${randomUUID()}`, status: 'active', type: 'customer', currencyCode: 'USD',
    }));
    for (const orgId of [env.organization.id, otherOrg.id]) expect(orgId > lowOrgId).toBe(true);
    const assignments = await withSystemDbAccessContext(() => db.select().from(configPolicyAssignments)
      .where(eq(configPolicyAssignments.targetId, group.id)));
    expect(assignments).toHaveLength(0);
    const all = await tokenFor(env.partner.id);
    await assertStatus(await request(makeApp(), all, `/groups/${group.id}`, 'DELETE'), 200);
    await withSystemDbAccessContext(async () => {
      expect(await db.select().from(deviceGroups).where(eq(deviceGroups.id, group.id))).toHaveLength(0);
      expect(await db.select().from(deviceGroupMemberships).where(eq(deviceGroupMemberships.groupId, group.id))).toHaveLength(0);
      expect(await db.select().from(groupMembershipLog).where(eq(groupMembershipLog.groupId, group.id))).toHaveLength(0);
    });
  });

  runDb('partner policy assignment reaches two orgs; an org policy cannot target the partner group', async () => {
    const { env, group, ownDeviceId, otherDeviceId } = await populatedFixture();
    const all = await tokenFor(env.partner.id);
    const partnerPolicy = await seedPolicy({ partnerId: env.partner.id });
    const app = makeApp();
    const assignment = await assertStatus(await request(app, all,
      `/configuration-policies/${partnerPolicy.id}/assignments`, 'POST',
      { level: 'device_group', targetId: group.id }), 201);
    expect(assignment).toMatchObject({ configPolicyId: partnerPolicy.id, level: 'device_group', targetId: group.id });
    const expanded = await withSystemDbAccessContext(() => resolveAssignmentDevices(
      { level: 'device_group', targetId: group.id, roleFilter: null, osFilter: null },
      { policyOrgId: null, policyPartnerId: env.partner.id },
      { refusedGroups: 'resolve', auditAction: 'test.partner_group_expansion' },
    ));
    expect(expanded.deviceIds.sort()).toEqual([ownDeviceId, otherDeviceId].sort());
    const orgPolicy = await seedPolicy({ orgId: env.organization.id });
    const refused = await assertStatus(await request(app, all,
      `/configuration-policies/${orgPolicy.id}/assignments`, 'POST',
      { level: 'device_group', targetId: group.id }), 400);
    expect(refused).toEqual({
      error: 'Partner-wide device groups can only be targeted by partner-wide policies',
      code: 'PARTNER_GROUP_TARGET_UNSUPPORTED',
    });
  });

  runDb('org-group PATCH refuses filter references to a partner group', async () => {
    const env = await setupTestEnvironment({ scope: 'partner' });
    const group = await seedGroup(env.partner.id, FILTER);
    const all = await tokenFor(env.partner.id);
    const app = makeApp();
    const orgGroup = await assertStatus(await request(app, all, `/groups?orgId=${env.organization.id}`, 'POST', {
      name: 'Organization group', type: 'dynamic', filterConditions: FILTER,
    }), 201);
    const refused = await assertStatus(await request(app, all, `/groups/${orgGroup.data.id}`, 'PATCH', {
      filterConditions: { operator: 'AND', conditions: [{ field: 'groupId', operator: 'equals', value: group.id }] },
    }), 400);
    expect(refused.code).toBe('PARTNER_GROUP_FILTER_UNSUPPORTED');
  });
});
