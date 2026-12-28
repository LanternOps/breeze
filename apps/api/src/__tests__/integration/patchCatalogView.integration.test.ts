/**
 * The patches page reads the catalog one page at a time: GET /patches and
 * GET /update-rings/:id/patches search, filter, sort and page on the server
 * (routes/patches/list.ts `catalogViewTerms`).
 *
 * Against real Postgres as the app role with RLS on: organization, site limit,
 * sort, search and paging together, for the plain catalog and for a ring, and
 * that a caller who sends none of the new parameters gets the answer it had.
 *
 * Prerequisites:
 *   pnpm test-stack up
 * Run:
 *   cd apps/api && npx vitest run --config vitest.integration.config.ts \
 *     src/__tests__/integration/patchCatalogView.integration.test.ts
 */
import './setup';

import { randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { getTestDb } from './setup';
import {
  configPolicyAssignments, configPolicyFeatureLinks, configPolicyPatchSettings, configurationPolicies,
  devicePatches, devices, organizationUsers, patchApprovals, patches, patchPolicies, users,
} from '../../db/schema';
import { createAccessToken } from '../../services/jwt';
import { clearPermissionCache } from '../../services/permissions';
import {
  assignUserToOrganization, createDevice, createIntegrationTestClient, createOrganization, createRole, createSite, createUser, grantRolePermissions,
} from './db-utils';
import { buildUserApp } from './patchPerTenantFixtures';

type Row = { id: string; title: string; os: string; severity: string; source: string; approvalStatus: string; approvedByRing?: boolean; releaseDate: string | null };
type Body = { data: Row[]; counts: Record<string, number>; pagination: { page: number; limit: number; total: number; catalogTotal?: number } };
type Named = Record<'alpha' | 'beta' | 'gamma' | 'delta' | 'epsilon' | 'zeta', string>;

const app = buildUserApp();
let tokens: { partner: string; org: string; site: string; other: string; system: string };
let p: Named;
let foreign: string;
let hidden: string;
let orgA: string;
let ringId: string;

const get = (token: string, path: string) => app.request(path, { headers: { Authorization: `Bearer ${token}` } });
const query = (params: Record<string, unknown>) =>
  new URLSearchParams(Object.entries(params).map(([k, v]) => [k, typeof v === 'string' ? v : JSON.stringify(v)])).toString();
async function read(token: string, path: string, params: Record<string, unknown> = {}): Promise<Body> {
  const res = await get(token, `${path}?${query(params)}`);
  expect(res.status, await res.clone().text()).toBe(200);
  return (await res.json()) as Body;
}
const view = (token: string, params: Record<string, unknown> = {}) => read(token, '/patches', { view: 'catalog', limit: 200, ...params });
const ringView = (token: string, params: Record<string, unknown> = {}) => read(token, `/update-rings/${ringId}/patches`, { view: 'catalog', limit: 200, ...params });
/** The rows by the names of the fixture, in list order. */
const names = (body: Body): string[] => {
  const byId = new Map([...Object.entries(p), ['foreign', foreign], ['hidden', hidden]].map(([name, id]) => [id, name]));
  return body.data.map((row) => byId.get(row.id) ?? row.id);
};
const is = (field: string, value: string) => ({ field, operator: 'equals', value });
const and = (...conditions: unknown[]) => ({ operator: 'AND', conditions });

beforeEach(async () => {
  const db = getTestDb();
  const mine = await createIntegrationTestClient(app, { scope: 'partner' });
  const other = await createIntegrationTestClient(app, { scope: 'partner' });
  const system = await createIntegrationTestClient(app, { scope: 'system' });
  await db.update(users).set({ isPlatformAdmin: true }).where(eq(users.id, system.env.user.id));
  const partnerId = mine.env.partner.id;
  orgA = mine.env.organization.id;
  const siteA1 = mine.env.site.id;
  const siteA2 = (await createSite({ orgId: orgA })).id;
  const orgB = (await createOrganization({ partnerId })).id;
  const siteB = (await createSite({ orgId: orgB })).id;

  const a1 = (await createDevice({ orgId: orgA, siteId: siteA1 })).id;
  const a2 = (await createDevice({ orgId: orgA, siteId: siteA2 })).id;
  const b = (await createDevice({ orgId: orgB, siteId: siteB })).id;
  const c = (await createDevice({ orgId: other.env.organization.id, siteId: other.env.site.id })).id;
  const support = (await createDevice({ orgId: orgA, siteId: siteA1 })).id;
  await db.update(devices).set({ isEphemeral: true }).where(eq(devices.id, support));
  await db.update(devices).set({ osType: 'windows' }).where(eq(devices.id, a1));
  await db.update(devices).set({ osType: 'macos' }).where(eq(devices.id, a2));
  await db.update(devices).set({ osType: 'linux' }).where(eq(devices.id, b));

  const orgUser = async (siteIds: string[] | null) => {
    const user = await createUser({ partnerId, orgId: orgA, email: `pv-${randomUUID()}@example.test` });
    const role = await createRole({ scope: 'organization', orgId: orgA, partnerId });
    await grantRolePermissions(role!.id, [{ resource: '*', action: '*' }]);
    await assignUserToOrganization(user.id, orgA, role!.id);
    if (siteIds) {
      await db.update(organizationUsers).set({ siteIds }).where(eq(organizationUsers.userId, user.id));
      await clearPermissionCache(user.id);
    }
    return createAccessToken({ sub: user.id, email: user.email, roleId: role!.id, orgId: orgA, partnerId, scope: 'organization', mfa: false, aep: 1, mep: 1, sid: randomUUID() });
  };
  tokens = { partner: mine.token, org: await orgUser(null), site: await orgUser([siteA1]), other: other.token, system: system.token };

  const patch = async (values: Partial<typeof patches.$inferInsert>) => {
    const [row] = await db.insert(patches).values({
      source: 'microsoft', externalId: randomUUID(), title: 'Shared title', severity: 'unknown', requiresReboot: false, ...values,
    }).returning({ id: patches.id });
    return row!.id;
  };
  const report = (deviceId: string, orgId: string, patchId: string, values: Partial<typeof devicePatches.$inferInsert>) =>
    db.insert(devicePatches).values({ deviceId, orgId, patchId, status: 'pending', lastCheckedAt: new Date('2026-11-01T00:00:00Z'), ...values });

  p = {
    alpha: await patch({ cveIds: ['CVE-2026-1111'] }),
    beta: await patch({}),
    gamma: await patch({ source: 'third_party' }),
    delta: await patch({ source: 'third_party' }),
    epsilon: await patch({ source: 'linux' }),
    zeta: await patch({ source: 'custom' }),
  };
  foreign = await patch({ title: 'Foreign update' });
  hidden = await patch({ title: 'Hidden update' });

  await report(a1, orgA, p.alpha, { reportedTitle: 'alpha 100% update', reportedPackageId: 'KB5001', reportedVendor: 'Contoso', reportedReleaseDate: '2026-03-01', reportedSeverity: 'low', reportedCategory: 'security' });
  // Another partner's newer report of the same row: its words are never searched for this one.
  await report(c, other.env.organization.id, p.alpha, { reportedTitle: 'Foreign words', reportedVendor: 'Foreign vendor', reportedSeverity: 'critical', lastCheckedAt: new Date('2027-01-01T00:00:00Z') });
  await report(a1, orgA, p.beta, { reportedTitle: 'Beta update', reportedPackageId: 'KB5002', reportedReleaseDate: '2026-01-01', reportedSeverity: 'critical', reportedCategory: 'security' });
  await report(a2, orgA, p.gamma, { reportedTitle: 'gamma app_x', reportedVendor: 'contoso tools' });
  await report(a1, orgA, p.delta, { reportedTitle: 'Delta app-x', reportedSeverity: 'important', reportedCategory: 'application' });
  await report(b, orgB, p.epsilon, { reportedTitle: 'epsilon \\ package', reportedReleaseDate: '2026-02-01' });
  await report(b, orgB, p.zeta, { reportedTitle: 'Zeta', reportedSeverity: 'critical', reportedCategory: 'security', status: 'installed' });
  await report(c, other.env.organization.id, foreign, {});
  await report(support, orgA, hidden, {});

  const [ring] = await db.insert(patchPolicies).values({
    partnerId, kind: 'ring', name: `ring-${randomUUID().slice(0, 8)}`, enabled: true, deferralDays: 0,
    autoApprove: { enabled: true, severities: ['critical'], deferralDays: 0 },
  }).returning({ id: patchPolicies.id });
  ringId = ring!.id;
  const [policy] = await db.insert(configurationPolicies).values({ partnerId, orgId: null, name: 'patching', status: 'active' }).returning({ id: configurationPolicies.id });
  const [link] = await db.insert(configPolicyFeatureLinks).values({ configPolicyId: policy!.id, featureType: 'patch', featurePolicyId: ringId }).returning({ id: configPolicyFeatureLinks.id });
  await db.insert(configPolicyPatchSettings).values({ featureLinkId: link!.id, sources: ['os', 'third_party'], scheduleFrequency: 'daily', scheduleTime: '02:00', rebootPolicy: 'never' });
  await db.insert(configPolicyAssignments).values({ configPolicyId: policy!.id, level: 'partner', targetId: partnerId });

  await db.insert(patchApprovals).values([
    { partnerId, patchId: p.alpha, ringId: null, status: 'approved' },
    { partnerId, patchId: p.gamma, ringId: null, status: 'rejected' },
    { partnerId, patchId: p.delta, ringId: null, status: 'deferred', deferUntil: new Date(Date.now() + 86_400_000) },
    // Another partner's decision about a row both see.
    { partnerId: other.env.partner.id, patchId: p.beta, ringId: null, status: 'rejected' },
  ]);
});

describe('GET /patches as a catalog view', () => {
  it('shows each caller its own rows and totals, sorted, searched and paged together', async () => {
    expect(names(await view(tokens.partner, { sortBy: 'title' }))).toEqual(['alpha', 'beta', 'delta', 'epsilon', 'gamma', 'zeta']);
    expect(names(await view(tokens.org, { sortBy: 'title' }))).toEqual(['alpha', 'beta', 'delta', 'gamma']);
    expect(names(await view(tokens.partner, { sortBy: 'title', orgId: orgA }))).toEqual(['alpha', 'beta', 'delta', 'gamma']);
    expect(names(await view(tokens.site, { sortBy: 'title' }))).toEqual(['alpha', 'beta', 'delta']);

    // "update" is in alpha and beta of this site; page 2 of size 1, Z to A.
    const second = await view(tokens.site, { search: 'UPDATE', sortBy: 'title', sortDir: 'desc', limit: 1, page: 2 });
    expect(names(second)).toEqual(['alpha']);
    expect(second.pagination).toEqual({ page: 2, limit: 1, total: 2, catalogTotal: 3 });
    expect(second.counts).toEqual({ microsoft: 2, apple: 0, linux: 0, third_party: 0, custom: 0 });
    // A page past the last one has no rows and still says how many there are.
    const past = await view(tokens.site, { search: 'update', limit: 1, page: 9 });
    expect(past.data).toEqual([]);
    expect(past.pagination.total).toBe(2);
  });

  it('shows a system user every row, or those of the organization it asks for, and an unknown system last', async () => {
    // The catalog is shared and holds rows of other tests too: these two are found by their title.
    const mark = randomUUID();
    const unreported = async (source: 'third_party' | 'linux') => (await getTestDb().insert(patches).values({
      source, externalId: randomUUID(), title: `Unreported ${mark}`, severity: 'unknown', requiresReboot: false,
    }).returning({ id: patches.id }))[0]!.id;
    const [unknown, linux] = [await unreported('third_party'), await unreported('linux')];
    for (const sortDir of ['asc', 'desc']) {
      const all = await view(tokens.system, { search: mark, sortBy: 'os', sortDir });
      expect(all.data.map((row) => [row.id, row.os]), sortDir).toEqual([[linux, 'linux'], [unknown, 'unknown']]);
      expect(all.pagination.total).toBe(2);
      expect(all.pagination.catalogTotal).toBeGreaterThanOrEqual(10);
    }
    expect((await view(tokens.partner, { search: mark })).pagination.total).toBe(0);

    const ofA = await view(tokens.system, { orgId: orgA, filter: and(is('source', 'third_party')), sortBy: 'os' });
    expect([...names(ofA)].sort()).toEqual(['delta', 'gamma']);
    expect(ofA.pagination.total).toBe(2);
  });

  it('searches title, KB number, vendor and CVE, in the caller\'s own words, and reads % _ and \\ as letters', async () => {
    const found = async (search: string, token = tokens.partner) => names(await view(token, { search, sortBy: 'title' }));
    expect(await found('kb5002')).toEqual(['beta']);
    expect(await found('CONTOSO')).toEqual(['alpha', 'gamma']);
    expect(await found('contoso', tokens.site)).toEqual(['alpha']);
    expect(await found('cve-2026-1111')).toEqual(['alpha']);
    expect(await found('100%')).toEqual(['alpha']);
    expect(await found('%')).toEqual(['alpha']);
    expect(await found('app_x')).toEqual(['gamma']);
    expect(await found('\\')).toEqual(['epsilon']);
    expect(await found('foreign')).toEqual([]);
    expect(await found('hidden')).toEqual([]);
  });

  it('sorts by every column in both directions, with missing values last', async () => {
    const sorted = async (sortBy: string, sortDir: string) => names(await view(tokens.partner, { sortBy, sortDir }));
    const known = async (sortBy: string, count: number) => [(await sorted(sortBy, 'asc')).slice(0, count), (await sorted(sortBy, 'desc')).slice(0, count)];
    expect(await known('releaseDate', 3)).toEqual([['beta', 'epsilon', 'alpha'], ['alpha', 'epsilon', 'beta']]);
    const [severest, mildest] = await known('severity', 4);
    expect(new Set(severest!.slice(0, 2))).toEqual(new Set(['beta', 'zeta']));
    expect(severest!.slice(2)).toEqual(['delta', 'alpha']);
    expect(mildest!.slice(0, 2)).toEqual(['alpha', 'delta']);

    const os = async (dir: string) => (await view(tokens.partner, { sortBy: 'os', sortDir: dir })).data.map((row) => row.os);
    expect(await os('asc')).toEqual(['linux', 'linux', 'macos', 'windows', 'windows', 'windows']);
    expect(await os('desc')).toEqual(['windows', 'windows', 'windows', 'macos', 'linux', 'linux']);
    const status = (await view(tokens.partner, { sortBy: 'approvalStatus' })).data.map((row) => row.approvalStatus);
    expect(status).toEqual(['pending', 'pending', 'pending', 'deferred', 'approved', 'rejected']);
  });

  it('a walk of pages meets every row once, also where all rows tie', async () => {
    for (const sortBy of ['createdAt', 'source', 'os', 'severity', 'approvalStatus', 'releaseDate']) {
      const walked: string[] = [];
      for (let page = 1; page <= 3; page++) walked.push(...names(await view(tokens.partner, { sortBy, limit: 2, page })));
      expect([...walked].sort(), sortBy).toEqual(Object.keys(p).sort());
    }
  });

  it('filters on the values the rows show, with groups, and never by another partner\'s decision', async () => {
    const left = async (filter: unknown, token = tokens.partner) => names(await view(token, { filter, sortBy: 'title' }));
    expect(await left(and(is('approvalStatus', 'pending')))).toEqual(['beta', 'epsilon', 'zeta']);
    expect(await left(and(is('approvalStatus', 'rejected')))).toEqual(['gamma']);
    expect(await left(and(is('os', 'macos')))).toEqual(['gamma']);
    expect(await left(and({ field: 'severity', operator: 'notIn', value: ['unknown', 'low'] }))).toEqual(['beta', 'delta', 'zeta']);
    const either = { operator: 'OR', conditions: [is('severity', 'critical'), and(is('source', 'third_party'), is('approvalStatus', 'deferred'))] };
    expect(await left(either)).toEqual(['beta', 'delta', 'zeta']);
    // An organization user reads the partner's decisions for its own organization.
    const ofSite = await view(tokens.site, { filter: either, sortBy: 'title', orgId: orgA });
    expect(names(ofSite)).toEqual(['beta', 'delta']);
  });

  it('counts for each source the rows that choosing it shows, beside the rest of the filter', async () => {
    const pending = is('approvalStatus', 'pending');
    const linux = await view(tokens.partner, { filter: and(pending, is('source', 'linux')) });
    expect(names(linux)).toEqual(['epsilon']);
    expect(linux.pagination.total).toBe(1);
    expect(linux.counts).toEqual({ microsoft: 1, apple: 0, linux: 1, third_party: 0, custom: 1 });
    for (const [source, count] of Object.entries(linux.counts)) {
      expect((await view(tokens.partner, { filter: and(pending, is('source', source)) })).pagination.total, source).toBe(count);
    }
    // "Is not" is no choice of a source: it stays beside the one a press chooses.
    const not = await view(tokens.partner, { filter: and({ field: 'source', operator: 'notEquals', value: 'custom' }) });
    expect(not.counts).toEqual({ microsoft: 2, apple: 0, linux: 1, third_party: 2, custom: 0 });
  });

  it('answers a caller without the new parameters as before', async () => {
    const plain = await read(tokens.partner, '/patches', { limit: 200 });
    expect(plain.pagination).toEqual({ page: 1, limit: 200, total: 6 });
    const rows = (body: Body) => new Map(body.data.map((row) => [row.id, row]));
    expect(rows(plain)).toEqual(rows(await view(tokens.partner)));
    expect(plain.data.map((row) => row.id)).toEqual((await view(tokens.partner)).data.map((row) => row.id));
    expect((await read(tokens.partner, '/patches', { sortBy: 'title', severity: 'critical' })).pagination).toEqual({ page: 1, limit: 50, total: 2 });
  });
});

describe('GET /update-rings/:id/patches as a catalog view', () => {
  it('counts a patch the ring approves by itself as approved, in the filter and in the sort', async () => {
    const approved = await ringView(tokens.partner, { filter: and(is('approvalStatus', 'approved')), sortBy: 'title' });
    // alpha by a person, beta by the ring; zeta is installed everywhere, so nothing is left to approve.
    expect(names(approved)).toEqual(['alpha', 'beta']);
    expect(approved.data.map((row) => [row.approvalStatus, row.approvedByRing])).toEqual([['approved', false], ['pending', true]]);
    expect(names(await ringView(tokens.partner, { sortBy: 'approvalStatus' })).slice(-3).sort()).toEqual(['alpha', 'beta', 'gamma']);
    expect(names(await ringView(tokens.partner, { filter: and(is('approvalStatus', 'pending')), sortBy: 'title' }))).toEqual(['epsilon', 'zeta']);
  });

  it('searches, sorts and pages the rows of the organization in view', async () => {
    const page = await ringView(tokens.partner, { search: 'contoso', sortBy: 'title', limit: 1, page: 2, orgId: orgA });
    expect(names(page)).toEqual(['gamma']);
    expect(page.pagination).toEqual({ page: 2, limit: 1, total: 2, catalogTotal: 4 });
    expect(page.counts).toEqual({ microsoft: 1, apple: 0, linux: 0, third_party: 1, custom: 0 });
    expect(names(await ringView(tokens.partner, { search: 'foreign' }))).toEqual([]);
    expect((await ringView(tokens.partner, { sortBy: 'os', sortDir: 'desc' })).data.map((row) => row.os)).toEqual(['windows', 'windows', 'windows', 'macos', 'linux', 'linux']);
  });

  it('keeps the held patches only when they are asked for, and does not know another partner\'s ring', async () => {
    // The ring waits seven days after the release, and this one has no date.
    const db = getTestDb();
    await db.update(patchPolicies).set({ deferralDays: 7, autoApprove: { enabled: true, severities: ['critical'], deferralDays: 7 } }).where(eq(patchPolicies.id, ringId));
    const [undated] = await db.insert(patches).values({ source: 'microsoft', externalId: randomUUID(), title: 'Undated', severity: 'critical', requiresReboot: false }).returning({ id: patches.id });
    const [device] = await db.select().from(devicePatches).where(eq(devicePatches.patchId, p.beta));
    await db.insert(devicePatches).values({ deviceId: device!.deviceId, orgId: orgA, patchId: undated!.id, status: 'pending', reportedSeverity: 'critical', reportedCategory: 'security', lastCheckedAt: new Date() });

    const counted = (await (await get(tokens.partner, '/update-rings/held-indefinitely')).json()) as { data: Array<{ ringId: string; patchCount: number }> };
    const held = await ringView(tokens.partner, { held: 'indefinitely', sortBy: 'title' });
    expect(names(held)).toEqual([undated!.id]);
    expect((await ringView(tokens.partner)).pagination.catalogTotal).toBe(7);
    expect(held.pagination.catalogTotal).toBe(counted.data.find((row) => row.ringId === ringId)!.patchCount);
    expect((await get(tokens.other, `/update-rings/${ringId}/patches?view=catalog`)).status).toBe(404);
  });

  it('answers a caller without the new parameters as before', async () => {
    const plain = await read(tokens.partner, `/update-rings/${ringId}/patches`, { limit: 200 });
    expect(plain.pagination).toEqual({ page: 1, limit: 200, total: 6 });
    const now = await ringView(tokens.partner);
    expect(now.data.map((row) => row.id)).toEqual(plain.data.map((row) => row.id));
    expect(plain.data[0]).not.toHaveProperty('vendor');
  });
});

describe('GET /patches/:id/devices', () => {
  it('names each device with its display name, site and organization, inside the site limit', async () => {
    const res = await get(tokens.site, `/patches/${p.alpha}/devices`);
    const body = (await res.json()) as { data: Array<Record<string, unknown>> };
    const [device] = await getTestDb().select().from(devices).where(eq(devices.id, body.data[0]!.deviceId as string));
    expect(body.data).toEqual([expect.objectContaining({
      hostname: device!.hostname, displayName: device!.displayName, siteId: device!.siteId, siteName: expect.any(String), orgId: orgA, orgName: expect.any(String),
    })]);
    expect((await get(tokens.site, `/patches/${p.gamma}/devices`)).status).toBe(404);
  });
});
