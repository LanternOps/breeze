/**
 * GET /policies/:id/compliance for a configuration policy of the whole partner,
 * through the real router on real Postgres as breeze_app (RLS enforced).
 *
 * Two partners with two organizations each. For every caller the rows, the
 * numbers and the failing devices must describe the same devices: those of the
 * policy's partner, in the organizations and sites the caller may see.
 *
 * Run:
 *   pnpm test-stack up   # worktree root
 *   cd apps/api && npx vitest run --config vitest.integration.config.ts \
 *     src/__tests__/integration/policyCompliancePartnerWide.integration.test.ts
 */
import './setup';
import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';
import {
  automationPolicyCompliance,
  configPolicyAssignments,
  configPolicyComplianceRules,
  configPolicyFeatureLinks,
  configurationPolicies,
  organizationUsers,
  partnerUsers,
  users,
} from '../../db/schema';
import { configPolicyRoutes } from '../../routes/configurationPolicies';
import { policyRoutes } from '../../routes/policyManagement';
import { createAccessToken } from '../../services/jwt';
import { getTestDb } from './setup';
import {
  assignUserToOrganization,
  assignUserToPartner,
  createDevice,
  createOrganization,
  createPartner,
  createRole,
  createSite,
  createUser,
  grantRolePermissions,
} from './db-utils';

const app = new Hono()
  .route('/api/v1/policies', policyRoutes)
  .route('/api/v1/configuration-policies', configPolicyRoutes);

type Status = 'compliant' | 'non_compliant' | 'pending' | 'error';

async function member(
  scope: 'partner' | 'organization' | 'system',
  partnerId: string,
  orgId: string | null,
  limit: { orgIds?: string[]; siteIds?: string[] } = {},
): Promise<string> {
  const user = await createUser({ partnerId, orgId, email: `${randomUUID()}@example.com` });
  const role = await createRole({
    scope,
    partnerId: scope === 'partner' ? partnerId : undefined,
    orgId: scope === 'organization' ? orgId! : undefined,
    name: `Role ${randomUUID().slice(0, 8)}`,
  });
  await grantRolePermissions(role.id, [{ resource: '*', action: '*' }]);
  if (scope === 'partner') {
    await assignUserToPartner(user.id, partnerId, role.id, limit.orgIds ? 'selected' : 'all');
    if (limit.orgIds) {
      await getTestDb().update(partnerUsers).set({ orgIds: limit.orgIds }).where(eq(partnerUsers.userId, user.id));
    }
  } else if (scope === 'organization') {
    await assignUserToOrganization(user.id, orgId!, role.id);
    if (limit.siteIds) {
      await getTestDb().update(organizationUsers).set({ siteIds: limit.siteIds }).where(eq(organizationUsers.userId, user.id));
    }
  }
  if (scope === 'system') await getTestDb().update(users).set({ isPlatformAdmin: true }).where(eq(users.id, user.id));
  return createAccessToken({
    sub: user.id, email: user.email, roleId: role.id, orgId, partnerId: scope === 'system' ? null : partnerId, scope,
    mfa: false, aep: 1, mep: 1, sid: randomUUID(),
  });
}

async function seed() {
  const testDb = getTestDb();
  const partnerA = await createPartner({ name: `A ${randomUUID().slice(0, 8)}` });
  const partnerB = await createPartner({ name: `B ${randomUUID().slice(0, 8)}` });
  const a1 = await createOrganization({ partnerId: partnerA.id, name: 'Org A1' });
  const a2 = await createOrganization({ partnerId: partnerA.id, name: 'Org A2' });
  const b1 = await createOrganization({ partnerId: partnerB.id, name: 'Org B1' });
  const b2 = await createOrganization({ partnerId: partnerB.id, name: 'Org B2' });
  const a1Main = await createSite({ orgId: a1.id, name: 'Main' });
  const a1Branch = await createSite({ orgId: a1.id, name: 'Branch' });
  const a2Site = await createSite({ orgId: a2.id });
  const b1Site = await createSite({ orgId: b1.id });
  const b2Site = await createSite({ orgId: b2.id });
  const device = async (hostname: string, orgId: string, siteId: string) =>
    (await createDevice({ orgId, siteId, hostname })).id;
  const d = {
    a1Main: await device('a1-main', a1.id, a1Main.id),
    a1Branch: await device('a1-branch', a1.id, a1Branch.id),
    a1Child: await device('a1-child', a1.id, a1Main.id),
    a2: await device('a2', a2.id, a2Site.id),
    b1: await device('b1', b1.id, b1Site.id),
    b2: await device('b2', b2.id, b2Site.id),
  };

  const policy = async (values: typeof configurationPolicies.$inferInsert) =>
    (await testDb.insert(configurationPolicies).values(values).returning())[0]!;
  const link = async (configPolicyId: string, rule: string | null, enforcementLevel: 'monitor' | 'warn' | 'enforce' = 'monitor') => {
    const [row] = await testDb.insert(configPolicyFeatureLinks)
      .values({ configPolicyId, featureType: 'compliance', inlineSettings: {} }).returning();
    if (rule) await testDb.insert(configPolicyComplianceRules).values({ featureLinkId: row!.id, name: rule, rules: [], enforcementLevel });
    return row!.id;
  };
  const assignToPartner = (configPolicyId: string, partnerId: string) =>
    testDb.insert(configPolicyAssignments).values({ configPolicyId, level: 'partner', targetId: partnerId });

  const wide = await policy({ orgId: null, partnerId: partnerA.id, name: 'Wide' });
  const wideLink = await link(wide.id, 'Disk', 'warn');
  await assignToPartner(wide.id, partnerA.id);
  // Takes its rule from `wide`: its device's result is stored under `wideLink`.
  const orgChild = await policy({ orgId: a1.id, name: 'Child of A1', parentPolicyId: wide.id });
  await testDb.insert(configPolicyAssignments).values({ configPolicyId: orgChild.id, level: 'organization', targetId: a1.id });
  const wideChild = await policy({ orgId: null, partnerId: partnerA.id, name: 'Wide child', parentPolicyId: wide.id });
  await assignToPartner(wideChild.id, partnerA.id);
  // Stricter than the others: neither their rules nor their levels may show elsewhere.
  const strict = await policy({ orgId: a1.id, name: 'Stricter policy of A1' });
  await link(strict.id, 'Disk', 'enforce');
  const unassigned = await policy({ orgId: null, partnerId: partnerA.id, name: 'Unassigned' });
  const unassignedLink = await link(unassigned.id, 'Disk', 'enforce');
  const noRules = await policy({ orgId: null, partnerId: partnerA.id, name: 'No rules' });
  await assignToPartner(noRules.id, partnerA.id);
  const wideB = await policy({ orgId: null, partnerId: partnerB.id, name: 'Wide' });
  const wideBLink = await link(wideB.id, 'Disk', 'enforce');
  await assignToPartner(wideB.id, partnerB.id);

  let minute = 0;
  // The ids grow with each row, and are new for each test.
  const ids = randomUUID();
  const resultId = () => `${ids.slice(0, 24)}${String(minute).padStart(12, '0')}`;
  const result = (configPolicyId: string, configItemName: string, deviceId: string, status: Status) => ({
    id: resultId(), configPolicyId, configItemName, deviceId, status, details: {}, lastCheckedAt: new Date(),
    updatedAt: new Date(Date.UTC(2026, 0, 1, 0, minute++)),
  });
  await testDb.insert(automationPolicyCompliance).values([
    result(wideLink, 'Disk', d.a1Main, 'non_compliant'),
    result(wideLink, 'Disk', d.a1Branch, 'compliant'),
    result(wideLink, 'Disk', d.a1Child, 'pending'),
    result(wideLink, 'Disk', d.a2, 'non_compliant'),
    // A result of a removed rule, and one of a device that is now with another partner.
    result(wideLink, 'Removed', d.a1Branch, 'non_compliant'),
    result(wideLink, 'Disk', d.b1, 'non_compliant'),
    result(unassignedLink, 'Disk', d.a2, 'compliant'),
    result(wideBLink, 'Disk', d.b1, 'non_compliant'),
    result(wideBLink, 'Disk', d.b2, 'compliant'),
  ]);

  const request = async (token: string, policyId: string, query = '') => {
    const res = await app.request(`/api/v1/policies/${policyId}/compliance${query}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    return { status: res.status, body: (await res.json()) as any };
  };
  const opens = async (token: string, policyId: string) =>
    (await app.request(`/api/v1/configuration-policies/${policyId}`, { headers: { Authorization: `Bearer ${token}` } })).status;
  return {
    partnerA, partnerB, a1, a2, b1, b2, a1Main, a1Branch, d,
    wide, wideLink, orgChild, wideChild, unassigned, noRules, wideB, request, opens,
  };
}

type Expected = { devices: string[]; compliant: number; failing: string[]; pending: number };

/** Rows, numbers and failing devices of one answer describe the same devices. */
function expectAnswer(answer: { status: number; body: any }, expected: Expected) {
  expect(answer.status).toBe(200);
  const { body } = answer;
  const total = expected.devices.length;
  expect(body.data.map((r: any) => r.deviceId).sort()).toEqual([...expected.devices].sort());
  expect(body.pagination.total).toBe(total);
  const numbers = { total, compliant: expected.compliant, nonCompliant: expected.failing.length, unknown: expected.pending };
  expect(body.overall).toEqual(numbers);
  expect(body.policies[0].compliance).toEqual(numbers);
  expect(body.totals).toEqual({
    total, compliant: expected.compliant, nonCompliant: expected.failing.length, pending: expected.pending, error: 0,
  });
  expect(body.nonCompliantDevices.map((x: any) => x.deviceId).sort()).toEqual([...expected.failing].sort());
}

describe('compliance of a partner-wide configuration policy (real Postgres)', () => {
  it('covers every organization of the partner for a person with access to all', async () => {
    const s = await seed();
    const token = await member('partner', s.partnerA.id, null);
    const all = await s.request(token, s.wide.id);
    expectAnswer(all, { devices: [s.d.a1Main, s.d.a1Branch, s.d.a1Child, s.d.a2], compliant: 1, failing: [s.d.a1Main, s.d.a2], pending: 1 });
    // Each row, and each failing device, names its organization.
    const orgOf = Object.fromEntries(all.body.data.map((r: any) => [r.deviceId, [r.deviceOrgId, r.deviceOrgName]]));
    expect(orgOf[s.d.a1Main]).toEqual([s.a1.id, 'Org A1']);
    expect(orgOf[s.d.a2]).toEqual([s.a2.id, 'Org A2']);
    expect(all.body.nonCompliantDevices.find((x: any) => x.deviceId === s.d.a2)).toMatchObject({ deviceOrgId: s.a2.id, deviceOrgName: 'Org A2' });
    // The level is this policy's own, not that of a stricter policy of this or another partner.
    expect(all.body.policies[0].enforcementLevel).toBe('warn');
    expect(all.body.hasRules).toBe(true);
    expect(all.body.coverage).toEqual({ organizations: 'partner', rulesFrom: 'policy' });
  });

  it('narrows to the organization of the request', async () => {
    const s = await seed();
    const token = await member('partner', s.partnerA.id, null);
    expectAnswer(await s.request(token, s.wide.id, `?orgId=${s.a2.id}`), { devices: [s.d.a2], compliant: 0, failing: [s.d.a2], pending: 0 });
    expectAnswer(await s.request(token, s.wide.id, `?orgId=${s.a1.id}`), {
      devices: [s.d.a1Main, s.d.a1Branch, s.d.a1Child], compliant: 1, failing: [s.d.a1Main], pending: 1,
    });
    expect((await s.request(token, s.wide.id, `?orgId=${s.b1.id}`)).status).toBe(403);
  });

  it('covers one organization for a person limited to it, at the partner or in the organization', async () => {
    const s = await seed();
    const expected = { devices: [s.d.a1Main, s.d.a1Branch, s.d.a1Child], compliant: 1, failing: [s.d.a1Main], pending: 1 };
    for (const token of [
      await member('partner', s.partnerA.id, null, { orgIds: [s.a1.id] }),
      await member('organization', s.partnerA.id, s.a1.id),
    ]) {
      const answer = await s.request(token, s.wide.id);
      expectAnswer(answer, expected);
      expect(JSON.stringify(answer.body)).not.toContain('Org A2');
      expect(answer.body.data[0].deviceOrgName).toBe('Org A1');
      expect((await s.request(token, s.wide.id, `?orgId=${s.a2.id}`)).status).toBe(403);
    }
  });

  it('covers one site for a person limited to it, and nothing for a person without a site', async () => {
    const s = await seed();
    const branch = await member('organization', s.partnerA.id, s.a1.id, { siteIds: [s.a1Branch.id] });
    expectAnswer(await s.request(branch, s.wide.id), { devices: [s.d.a1Branch], compliant: 1, failing: [], pending: 0 });
    const none = await member('organization', s.partnerA.id, s.a1.id, { siteIds: [] });
    expectAnswer(await s.request(none, s.wide.id), { devices: [], compliant: 0, failing: [], pending: 0 });
  });

  it('keeps to the partner of the policy for a system caller', async () => {
    const s = await seed();
    const token = await member('system', s.partnerA.id, null);
    expectAnswer(await s.request(token, s.wide.id), {
      devices: [s.d.a1Main, s.d.a1Branch, s.d.a1Child, s.d.a2], compliant: 1, failing: [s.d.a1Main, s.d.a2], pending: 1,
    });
    expectAnswer(await s.request(token, s.wide.id, `?orgId=${s.b1.id}`), { devices: [], compliant: 0, failing: [], pending: 0 });
  });

  it('is found by exactly the people who can open the policy', async () => {
    const s = await seed();
    const callers = {
      full: await member('partner', s.partnerA.id, null),
      limited: await member('partner', s.partnerA.id, null, { orgIds: [s.a1.id] }),
      org: await member('organization', s.partnerA.id, s.a1.id),
      otherPartner: await member('partner', s.partnerB.id, null),
      otherOrg: await member('organization', s.partnerB.id, s.b1.id),
    };
    const seen: Record<string, number[]> = {};
    for (const [name, token] of Object.entries(callers)) {
      const row: number[] = [];
      for (const policy of [s.wide, s.unassigned, s.wideB]) {
        const { status, body } = await s.request(token, policy.id);
        expect(status, `${name} ${policy.name}`).toBe(await s.opens(token, policy.id));
        if (status === 404) expect(body).toEqual({ error: 'Policy not found' });
        row.push(status);
      }
      seen[name] = row;
    }
    expect(seen).toEqual({
      full: [200, 200, 404],
      limited: [200, 404, 404],
      org: [200, 404, 404],
      otherPartner: [404, 404, 200],
      otherOrg: [404, 404, 200],
    });
  });

  it('answers 404 for a policy the person cannot read, whatever organization the request names', async () => {
    const s = await seed();
    for (const token of [await member('partner', s.partnerB.id, null), await member('organization', s.partnerB.id, s.b1.id)]) {
      for (const orgId of [s.a1.id, s.b1.id, s.b2.id, randomUUID()]) {
        expect(await s.request(token, s.wide.id, `?orgId=${orgId}`)).toEqual({ status: 404, body: { error: 'Policy not found' } });
      }
    }
    // Of the same partner, but this policy reaches none of the person's organizations.
    for (const token of [await member('partner', s.partnerA.id, null, { orgIds: [s.a1.id] }), await member('organization', s.partnerA.id, s.a1.id)]) {
      for (const orgId of [s.a1.id, s.a2.id, s.b1.id]) {
        expect(await s.request(token, s.unassigned.id, `?orgId=${orgId}`)).toEqual({ status: 404, body: { error: 'Policy not found' } });
      }
    }
  });

  it('answers 400 for an organization that is no id', async () => {
    const s = await seed();
    const token = await member('partner', s.partnerA.id, null);
    expect((await s.request(token, s.wide.id, '?orgId=a1')).status).toBe(400);
  });

  it('gives the enforcement level that the scanner applies', async () => {
    const s = await seed();
    const level = async (token: string, policyId: string) =>
      (await s.request(token, policyId)).body.policies[0].enforcementLevel;
    const people = [
      await member('partner', s.partnerA.id, null),
      await member('organization', s.partnerA.id, s.a1.id),
      await member('organization', s.partnerA.id, s.a1.id, { siteIds: [] }),
    ];
    // The inherited level, not that of a stricter policy of the same organization.
    for (const token of people) expect(await level(token, s.orgChild.id)).toBe('warn');
    // Archiving a parent does not stop the rules its children inherit.
    const setStatus = (id: string, status: 'archived' | 'active') =>
      getTestDb().update(configurationPolicies).set({ status }).where(eq(configurationPolicies.id, id));
    await setStatus(s.wide.id, 'archived');
    for (const token of people) expect(await level(token, s.orgChild.id)).toBe('warn');
    expect(await level(people[0]!, s.wideChild.id)).toBe('warn');
    // No device is evaluated for an archived policy itself.
    expect(await level(people[0]!, s.wide.id)).toBe('monitor');
    // The strictest rule decides, for the policy and for those that inherit it.
    await setStatus(s.wide.id, 'active');
    await getTestDb().insert(configPolicyComplianceRules)
      .values({ featureLinkId: s.wideLink, name: 'Strict rule', rules: [], enforcementLevel: 'enforce' });
    for (const policy of [s.wide.id, s.wideChild.id, s.orgChild.id]) expect(await level(people[0]!, policy)).toBe('enforce');
  });

  it('pages in one order when results were updated at the same time', async () => {
    const s = await seed();
    const testDb = getTestDb();
    await testDb.update(automationPolicyCompliance).set({ updatedAt: new Date('2026-02-01T00:00:00.000Z') })
      .where(eq(automationPolicyCompliance.configPolicyId, s.wideLink));
    const token = await member('partner', s.partnerA.id, null);
    const ids: string[] = [];
    for (const page of [1, 2, 3, 4]) ids.push((await s.request(token, s.wide.id, `?limit=1&page=${page}`)).body.data[0].id);
    expect(new Set(ids).size).toBe(4);
    expect(ids).toEqual([...ids].sort().reverse());
  });

  it('counts the results that could not be evaluated', async () => {
    const s = await seed();
    await getTestDb().update(automationPolicyCompliance).set({ status: 'error' })
      .where(eq(automationPolicyCompliance.deviceId, s.d.a1Child));
    const { body } = await s.request(await member('partner', s.partnerA.id, null), s.wide.id, '?status=error');
    expect(body.data.map((r: any) => r.deviceId)).toEqual([s.d.a1Child]);
    expect(body.totals).toEqual({ total: 4, compliant: 1, nonCompliant: 2, pending: 0, error: 1 });
  });

  it('a child reports the rule it inherits: its own organization, or the partner when it is partner-wide', async () => {
    const s = await seed();
    const token = await member('partner', s.partnerA.id, null);
    const child = await s.request(token, s.orgChild.id);
    expectAnswer(child, { devices: [s.d.a1Main, s.d.a1Branch, s.d.a1Child], compliant: 1, failing: [s.d.a1Main], pending: 1 });
    expect(child.body.coverage).toBeUndefined();
    expect(child.body.data[0]).not.toHaveProperty('deviceOrgId');
    // The request's organization does not change the answer for a policy of one organization.
    expectAnswer(await s.request(token, s.orgChild.id, `?orgId=${s.a2.id}`), {
      devices: [s.d.a1Main, s.d.a1Branch, s.d.a1Child], compliant: 1, failing: [s.d.a1Main], pending: 1,
    });

    const wideChild = await s.request(token, s.wideChild.id);
    expectAnswer(wideChild, { devices: [s.d.a1Main, s.d.a1Branch, s.d.a1Child, s.d.a2], compliant: 1, failing: [s.d.a1Main, s.d.a2], pending: 1 });
    expect(wideChild.body.coverage).toEqual({ organizations: 'partner', rulesFrom: 'parent' });
    expect(wideChild.body.policies[0].enforcementLevel).toBe('warn');
  });

  it('filters the rows by status and keeps the totals of all of them', async () => {
    const s = await seed();
    const token = await member('partner', s.partnerA.id, null);
    const { body } = await s.request(token, s.wide.id, '?status=non_compliant&limit=1');
    expect(body.data).toHaveLength(1);
    expect(body.pagination).toEqual({ page: 1, limit: 1, total: 2 });
    expect(body.overall).toEqual({ total: 2, compliant: 0, nonCompliant: 2, unknown: 0 });
    expect(body.totals).toEqual({ total: 4, compliant: 1, nonCompliant: 2, pending: 1, error: 0 });
    const second = (await s.request(token, s.wide.id, '?status=non_compliant&limit=1&page=2')).body;
    expect([body.data[0].deviceId, second.data[0].deviceId]).toEqual([s.d.a2, s.d.a1Main]);
  });

  it('says that a policy has no rules', async () => {
    const s = await seed();
    const token = await member('partner', s.partnerA.id, null);
    const { status, body } = await s.request(token, s.noRules.id);
    expect(status).toBe(200);
    expect(body.hasRules).toBe(false);
    expect(body.data).toEqual([]);
    expect(body.totals.total).toBe(0);
  });
});
