/**
 * `sort`, `order` and `featureType` of GET /configuration-policies through the real route on real
 * PostgreSQL: what equal names do at the edge of a page, where the policies of the whole partner
 * stand, that the total counts the filtered rows, and that neither says anything about an
 * organization the caller may not see.
 *
 * Run (needs `pnpm test-stack up`):
 *   cd apps/api && npx vitest run --config vitest.integration.config.ts \
 *     src/__tests__/integration/configPolicyListSort.integration.test.ts
 */
import './setup';
import { beforeEach, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { configPolicyAssignments, configPolicyFeatureLinks, configurationPolicies, organizations, partnerUsers } from '../../db/schema';
import { configPolicyRoutes } from '../../routes/configurationPolicies';
import { createAccessToken } from '../../services/jwt';
import {
  assignUserToOrganization, assignUserToPartner, createIntegrationTestClient, createOrganization, createRole, createUser,
  grantRolePermissions, type IntegrationTestClient,
} from './db-utils';
import { getTestDb } from './setup';

const runDb = it.runIf(!!process.env.DATABASE_URL);
/** One moment for every row, so that only the chosen column and the id decide. */
const AT = new Date('2026-10-01T10:00:00.000Z');
const at = (day: number) => new Date(Date.UTC(2026, 9, day));

type Row = { id: string; name: string; access: unknown };
type Answer = { data: Row[]; pagination: { page: number; limit: number; total: number } };
type Get = (query: string) => Promise<Answer>;

const app = new Hono().route('/configuration-policies', configPolicyRoutes);
let admin: IntegrationTestClient;
beforeEach(async () => {
  admin = await createIntegrationTestClient(app, { scope: 'partner', sessionWithSecondFactor: true });
});

const reader = (token: string): Get => async (query) => {
  const res = await app.request(`/configuration-policies?${query}`, { headers: { Authorization: `Bearer ${token}` } });
  expect(res.status, query).toBe(200);
  return await res.json() as Answer;
};
const asAdmin: Get = (query) => reader(admin.token)(query);
const status = async (query: string) => (await admin.get(`/configuration-policies?${query}`)).status;

type NewPolicy = Partial<typeof configurationPolicies.$inferInsert>;
async function policy(name: string, extra: NewPolicy = {}): Promise<string> {
  const mspOwned = extra.orgId === null;
  const [row] = await getTestDb().insert(configurationPolicies).values({
    name, status: 'active', createdAt: AT, updatedAt: AT,
    orgId: admin.env.organization.id, partnerId: mspOwned ? admin.env.partner.id : null, ...extra,
  }).returning({ id: configurationPolicies.id });
  return row!.id;
}
const link = (configPolicyId: string, featureType: 'patch' | 'security') =>
  getTestDb().insert(configPolicyFeatureLinks).values({ configPolicyId, featureType, inlineSettings: {} });
/** The policy of the MSP applies to every organization, so each of them may read it. */
const everywhere = (configPolicyId: string) =>
  getTestDb().insert(configPolicyAssignments).values({ configPolicyId, level: 'partner', targetId: admin.env.partner.id, priority: 0 });

/** Ids of every page of two, in the order they came. */
async function walk(get: Get, query: string): Promise<string[]> {
  const ids: string[] = [];
  for (let page = 1; page <= 10; page += 1) {
    const { data } = await get(`${query}&limit=2&page=${page}`);
    ids.push(...data.map((row) => row.id));
    if (data.length < 2) return ids;
  }
  throw new Error('the pages do not end');
}
/** uuid order of PostgreSQL: the bytes, which is the order of the lower-case text. */
const down = (ids: string[]) => [...ids].sort((a, b) => (a < b ? 1 : -1));
const names = ({ data }: Answer) => data.map((row) => row.name);

const WRITE = [{ resource: 'devices', action: 'read' }, { resource: 'devices', action: 'write' }];
const session = { mfa: true, aep: 1, mep: 1 } as const;

/** Somebody of one organization, and somebody of the MSP who is given only that one. */
async function peopleOf(orgId: string): Promise<Record<'of the organization' | 'of the MSP', Get>> {
  const partnerId = admin.env.partner.id;
  const orgUser = await createUser({ partnerId, orgId, email: `ls-o-${randomUUID().slice(0, 8)}@example.test` });
  const orgRole = await createRole({ scope: 'organization', orgId, partnerId });
  await grantRolePermissions(orgRole.id, WRITE);
  await assignUserToOrganization(orgUser.id, orgId, orgRole.id);
  const mspUser = await createUser({ partnerId, orgId: null, email: `ls-p-${randomUUID().slice(0, 8)}@example.test` });
  const mspRole = await createRole({ scope: 'partner', partnerId });
  await grantRolePermissions(mspRole.id, WRITE);
  await assignUserToPartner(mspUser.id, partnerId, mspRole.id, 'selected');
  await getTestDb().update(partnerUsers).set({ orgIds: [orgId] }).where(eq(partnerUsers.userId, mspUser.id));
  return {
    'of the organization': reader(await createAccessToken({
      sub: orgUser.id, email: orgUser.email, roleId: orgRole.id, scope: 'organization', orgId, partnerId, sid: randomUUID(), ...session,
    })),
    'of the MSP': reader(await createAccessToken({
      sub: mspUser.id, email: mspUser.email, roleId: mspRole.id, scope: 'partner', orgId: null, partnerId, sid: randomUUID(), ...session,
    })),
  };
}

describe('the order of GET /configuration-policies', () => {
  runDb('without sort stays by the last change, newest first, then by id', async () => {
    const same = [await policy('b'), await policy('a'), await policy('c')];
    const newest = await policy('z', { updatedAt: at(20) });
    expect(await walk(asAdmin, 'x=1')).toEqual([newest, ...down(same)]);
    // `order` alone chooses nothing.
    expect(await walk(asAdmin, 'order=asc')).toEqual([newest, ...down(same)]);
  });

  runDb('pages through equal names in both directions without a policy twice or missing', async () => {
    const first = await policy('Antivirus');
    // Upper and lower case do not count, so the five are equal.
    const same = [await policy('baseline'), await policy('Baseline'), await policy('BASELINE'), await policy('baseline'), await policy('Baseline')];
    const last = await policy('workstations');
    expect(await walk(asAdmin, 'sort=name')).toEqual([first, ...down(same), last]);
    expect(await walk(asAdmin, 'sort=name&order=desc')).toEqual([last, ...down(same), first]);
  });

  runDb('sorts by status and by the last change', async () => {
    await policy('inactive', { status: 'inactive', updatedAt: at(3) });
    await policy('archived', { status: 'archived', updatedAt: at(9) });
    await policy('active', { updatedAt: at(5) });
    expect(names(await asAdmin('sort=status'))).toEqual(['active', 'inactive', 'archived']);
    expect(names(await asAdmin('sort=status&order=desc'))).toEqual(['archived', 'inactive', 'active']);
    expect(names(await asAdmin('sort=updatedAt'))).toEqual(['inactive', 'active', 'archived']);
    expect(names(await asAdmin('sort=updatedAt&order=desc'))).toEqual(['archived', 'active', 'inactive']);
  });

  runDb('sorts by the name of the organization, and keeps the policies of the MSP together after all of them', async () => {
    const zebra = await createOrganization({ partnerId: admin.env.partner.id, name: 'Zebra' });
    const apple = await createOrganization({ partnerId: admin.env.partner.id, name: 'apple' });
    const msp = [await policy('msp 1', { orgId: null }), await policy('msp 2', { orgId: null })];
    const z = await policy('z', { orgId: zebra.id });
    const a = [await policy('a1', { orgId: apple.id }), await policy('a2', { orgId: apple.id })];
    expect(await walk(asAdmin, 'sort=owner')).toEqual([...down(a), z, ...down(msp)]);
    expect(await walk(asAdmin, 'sort=owner&order=desc')).toEqual([z, ...down(a), ...down(msp)]);
  });

  runDb('refuses a column, a direction or a feature that is not on the list', async () => {
    expect(await status('sort=description')).toBe(400);
    expect(await status('sort=name&order=up')).toBe(400);
    expect(await status('featureType=patching')).toBe(400);
    // Retired features are in the database still, and in no list.
    expect(await status('featureType=alert_rule')).toBe(400);
  });
});

describe('the feature filter of GET /configuration-policies', () => {
  runDb('finds the policies that set the feature themselves, and the total counts the same rows', async () => {
    const parent = await policy('Parent');
    await link(parent, 'patch');
    const more = [await policy('Patch 1'), await policy('Patch 2')];
    for (const id of more) await link(id, 'patch');
    await link(more[0]!, 'security');
    await policy('Only inherits', { parentPolicyId: parent });
    await link(await policy('Security'), 'security');
    await policy('Empty');

    const page = await asAdmin('featureType=patch&limit=2');
    expect(page.data).toHaveLength(2);
    expect(page.pagination).toEqual({ page: 1, limit: 2, total: 3 });
    expect((await walk(asAdmin, 'featureType=patch&sort=name'))).toEqual([parent, ...more]);
    // With the other filters, not in place of them.
    expect((await asAdmin('featureType=patch&search=patch')).pagination.total).toBe(2);
    expect(names(await asAdmin('featureType=security&sort=name'))).toEqual(['Patch 1', 'Security']);
    expect((await asAdmin('featureType=warranty')).pagination.total).toBe(0);
  });
});

describe('what the order and the filter say to a person of one organization', () => {
  runDb('nothing about another organization: neither its name nor its policies change the answer', async () => {
    const orgA = await createOrganization({ partnerId: admin.env.partner.id, name: 'Middle' });
    const orgB = await createOrganization({ partnerId: admin.env.partner.id, name: 'Aaa first' });
    const own = [await policy('own 1', { orgId: orgA.id }), await policy('own 2', { orgId: orgA.id })];
    const msp = await policy('from the MSP', { orgId: null });
    await everywhere(msp);
    const hidden = [await policy('hidden 1', { orgId: orgB.id }), await policy('hidden 2', { orgId: orgB.id })];
    // Of the MSP, and for the other organization only.
    const hiddenMsp = await policy('for the other one', { orgId: null });
    await getTestDb().insert(configPolicyAssignments).values({ configPolicyId: hiddenMsp, level: 'organization', targetId: orgB.id, priority: 0 });
    for (const id of [...own, msp, ...hidden, hiddenMsp]) await link(id, 'patch');

    const people = await peopleOf(orgA.id);
    for (const [who, get] of Object.entries(people)) {
      for (const query of ['sort=owner', 'sort=owner&order=desc', 'featureType=patch&sort=owner', 'featureType=patch&sort=owner&order=desc']) {
        const expected = [...down(own), msp];
        await getTestDb().update(organizations).set({ name: 'Aaa first' }).where(eq(organizations.id, orgB.id));
        const before = await get(query);
        expect(before.data.map((row) => row.id), `${who} ${query}`).toEqual(expected);
        expect(before.pagination.total, `${who} ${query}`).toBe(3);
        await getTestDb().update(organizations).set({ name: 'Zzz last' }).where(eq(organizations.id, orgB.id));
        expect(await get(query), `${who} ${query}`).toEqual(before);
      }
    }
    // Somebody who may see both finds all six.
    expect((await asAdmin('featureType=patch')).pagination.total).toBe(6);
  });

  runDb('each row says whether this person may change it, as the page of the policy does', async () => {
    const orgA = await createOrganization({ partnerId: admin.env.partner.id, name: 'Middle' });
    const own = await policy('own', { orgId: orgA.id });
    const msp = await policy('from the MSP', { orgId: null });
    await everywhere(msp);
    const people = await peopleOf(orgA.id);
    const accessOf = async (get: Get) => Object.fromEntries((await get('limit=100')).data.map((row) => [row.id, row.access]));
    const yes = { canEdit: true, reason: null };
    expect(await accessOf(people['of the organization'])).toEqual({ [own]: yes, [msp]: { canEdit: false, reason: 'msp_managed_org_user' } });
    expect(await accessOf(people['of the MSP'])).toEqual({ [own]: yes, [msp]: { canEdit: false, reason: 'msp_managed_limited_access' } });
    expect(await accessOf(asAdmin)).toEqual({ [own]: yes, [msp]: yes });
  });
});
