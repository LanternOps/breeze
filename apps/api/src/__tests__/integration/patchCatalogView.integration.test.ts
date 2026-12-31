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
import { eq, sql } from 'drizzle-orm';
import { getTestDb } from './setup';
import {
  configPolicyAssignments, configPolicyFeatureLinks, configPolicyPatchSettings, configurationPolicies,
  devicePatches, devices, organizationUsers, patchApprovals, patches, patchPolicies, patchVersionHolds, users,
} from '../../db/schema';
import { createAccessToken } from '../../services/jwt';
import { clearPermissionCache } from '../../services/permissions';
import { getOrCreateUnassignedPoolOrg } from '../../services/unassignedPool/poolOrg';
import {
  assignUserToOrganization, createDevice, createIntegrationTestClient, createOrganization, createRole, createSite, createUser, grantRolePermissions,
} from './db-utils';
import { buildUserApp } from './patchPerTenantFixtures';

type Row = { id: string; title: string; os: string; severity: string; source: string; approvalStatus: string; approvedByRing?: boolean; releaseDate: string | null };
type Selected = { id: string; title: string; source: string; version: string | null; externalId: string; approvalStatus: string; deferUntil: string | null; approvedByRing?: boolean };
type Selection = { data: Selected[]; total: number; truncated: boolean };
type Body = { data: Row[]; counts: Record<string, number>; pagination: { page: number; limit: number; total: number; catalogTotal?: number } };
type Named = Record<'alpha' | 'beta' | 'gamma' | 'delta' | 'epsilon' | 'zeta', string>;

const app = buildUserApp();
let tokens: { partner: string; org: string; site: string; other: string; system: string };
let p: Named;
let foreign: string;
let hidden: string;
let orgA: string;
let ringId: string;
let partner: string;
/** The devices of the caller's first organization, by its two sites. */
let a1: string;
let siteA1: string;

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
async function selection(token: string, params: Record<string, unknown> = {}, path = '/patches'): Promise<Selection> {
  return (await read(token, path, { view: 'catalog', rows: 'selection', ...params })) as unknown as Selection;
}
const ringSelection = (token: string, params: Record<string, unknown> = {}) => selection(token, params, `/update-rings/${ringId}/patches`);
/** The rows by the names of the fixture, in list order. */
const names = (body: { data: Array<{ id: string }> }): string[] => {
  const byId = new Map([...Object.entries(p), ['foreign', foreign], ['hidden', hidden]].map(([name, id]) => [id, name]));
  return body.data.map((row) => byId.get(row.id) ?? row.id);
};
const is = (field: string, value: string) => ({ field, operator: 'equals', value });
const and = (...conditions: unknown[]) => ({ operator: 'AND', conditions });

const patch = async (values: Partial<typeof patches.$inferInsert>) => {
  const [row] = await getTestDb().insert(patches).values({
    source: 'microsoft', externalId: randomUUID(), title: 'Shared title', severity: 'unknown', requiresReboot: false, ...values,
  }).returning({ id: patches.id });
  return row!.id;
};
const report = (deviceId: string, orgId: string, patchId: string, values: Partial<typeof devicePatches.$inferInsert>) =>
  getTestDb().insert(devicePatches).values({ deviceId, orgId, patchId, status: 'pending', lastCheckedAt: new Date('2026-11-01T00:00:00Z'), ...values });

beforeEach(async () => {
  const db = getTestDb();
  const mine = await createIntegrationTestClient(app, { scope: 'partner' });
  const other = await createIntegrationTestClient(app, { scope: 'partner' });
  const system = await createIntegrationTestClient(app, { scope: 'system' });
  await db.update(users).set({ isPlatformAdmin: true }).where(eq(users.id, system.env.user.id));
  const partnerId = mine.env.partner.id;
  partner = partnerId;
  orgA = mine.env.organization.id;
  siteA1 = mine.env.site.id;
  const siteA2 = (await createSite({ orgId: orgA })).id;
  const orgB = (await createOrganization({ partnerId })).id;
  const siteB = (await createSite({ orgId: orgB })).id;

  a1 = (await createDevice({ orgId: orgA, siteId: siteA1 })).id;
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

/** Gives the fixture's rows the times of its order, first to last: they are made faster than a clock ticks. */
async function inOrderOfImport() {
  let at = Date.parse('2026-10-01T00:00:00Z');
  for (const id of Object.values(p)) await getTestDb().update(patches).set({ createdAt: new Date(at += 60_000) }).where(eq(patches.id, id));
}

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

  it('searches the external id and the description too, and does not mind spaces around the text', async () => {
    const mark = randomUUID();
    const openssl = await patch({ source: 'linux', externalId: `apt:openssl:${mark}`, title: 'Openssl' });
    await report(a1, orgA, openssl, { reportedTitle: 'Openssl', reportedDescription: `Fixes a handshake ${mark.slice(0, 8)}x` });
    const found = async (search: string) => (await view(tokens.partner, { search })).data.map((row) => row.id);
    for (const text of [`APT:OPENSSL:${mark}`, `  ${mark}  `, `handshake ${mark.slice(0, 8)}x`, `  Fixes a handshake ${mark.slice(0, 8)}X `]) {
      expect(await found(text), text).toEqual([openssl]);
      expect((await ringView(tokens.partner, { search: text })).pagination.total, text).toBe(1);
    }
    expect(await found('Fixes a  handshake')).toEqual([]);
  });

  // What each condition leaves, as the list's own table had it before the server filtered.
  it.each<[string, unknown, string[]]>([
    ['severity is critical', is('severity', 'critical'), ['beta', 'zeta']],
    ['severity is unknown', is('severity', 'unknown'), ['epsilon', 'gamma']],
    ['severity is not critical', { field: 'severity', operator: 'notEquals', value: 'critical' }, ['alpha', 'delta', 'epsilon', 'gamma']],
    ['approval is pending', is('approvalStatus', 'pending'), ['beta', 'epsilon', 'zeta']],
    ['approval is approved', is('approvalStatus', 'approved'), ['alpha']],
    ['approval is any of rejected, deferred', { field: 'approvalStatus', operator: 'in', value: ['rejected', 'deferred'] }, ['delta', 'gamma']],
    ['os is macos', is('os', 'macos'), ['gamma']],
    ['os is unknown', is('os', 'unknown'), []],
    ['os is none of windows, linux', { field: 'os', operator: 'notIn', value: ['windows', 'linux'] }, ['gamma']],
    ['source is third-party', is('source', 'third_party'), ['delta', 'gamma']],
    ['source is custom', is('source', 'custom'), ['zeta']],
    ['two conditions, both', and(is('severity', 'critical'), is('source', 'linux')), []],
    ['two conditions, one of them', { operator: 'OR', conditions: [is('severity', 'critical'), is('source', 'linux')] }, ['beta', 'epsilon', 'zeta']],
    ['a group inside another', and(is('os', 'windows'), { operator: 'OR', conditions: [is('severity', 'critical'), is('approvalStatus', 'deferred')] }), ['beta', 'delta']],
  ])('filters: %s', async (_name, condition, left) => {
    expect(names(await view(tokens.partner, { filter: and(condition), sortBy: 'title' }))).toEqual(left);
    // The ring approves beta by itself; everything else is as in the whole catalog.
    if (!JSON.stringify(condition).includes('approvalStatus')) expect(names(await ringView(tokens.partner, { filter: and(condition), sortBy: 'title' }))).toEqual(left);
  });

  it('narrows the filter by source=, severity= and os= as well', async () => {
    // `os=` reads the systems the catalog names for a patch, not the one a device reported.
    await getTestDb().update(patches).set({ osTypes: ['windows'] }).where(eq(patches.id, p.beta));
    await getTestDb().update(patches).set({ osTypes: ['linux'] }).where(eq(patches.id, p.epsilon));
    const pending = and(is('approvalStatus', 'pending'));
    const left = async (params: Record<string, unknown>) => names(await view(tokens.partner, { filter: pending, sortBy: 'title', ...params }));
    expect(await left({ os: 'windows' })).toEqual(['beta']);
    expect(await left({ source: 'linux' })).toEqual(['epsilon']);
    expect(await left({ source: 'linux', os: 'windows' })).toEqual([]);
    expect(await left({ severity: 'critical' })).toEqual(['beta', 'zeta']);
    expect(await left({ source: 'custom', filter: and(is('source', 'linux')) })).toEqual([]);
    // As beside a source of the filter: the numbers are those of choosing another one.
    const chosen = await view(tokens.partner, { filter: pending, source: 'linux' });
    expect(chosen.pagination.total).toBe(1);
    expect(chosen.counts).toEqual({ microsoft: 1, apple: 0, linux: 1, third_party: 0, custom: 1 });
  });

  it('does not list what only a parked device reported, nor its words', async () => {
    const pool = await getOrCreateUnassignedPoolOrg(partner);
    const parked = await getTestDb().transaction(async (tx) => {
      await tx.execute(sql`SELECT set_config('breeze.parked_device_admission', 'enrollment', true)`);
      const [device] = await tx.insert(devices).values({
        orgId: pool.orgId, siteId: pool.siteId, agentId: randomUUID(), hostname: 'parked', osType: 'windows', osVersion: '11', architecture: 'amd64', agentVersion: '1.0.0',
      }).returning({ id: devices.id });
      return device!.id;
    });
    const mark = randomUUID();
    const only = await patch({ title: `Parked ${mark}` });
    await report(parked, pool.orgId, only, {});
    await report(parked, pool.orgId, p.beta, { reportedTitle: `Words ${mark}`, lastCheckedAt: new Date('2027-01-01T00:00:00Z') });
    for (const list of [view, ringView]) {
      expect((await list(tokens.partner, { search: mark })).data).toEqual([]);
      expect((await list(tokens.partner)).pagination.catalogTotal).toBe(6);
    }
    for (const list of [selection, ringSelection]) expect((await list(tokens.partner)).total).toBe(6);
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

  it('needed=true leaves the patches a device still needs, in the plain list, a selection and a ring (#15179)', async () => {
    // Zeta is installed on its one device; another partner's pending row does not count here.
    await report(a1, orgA, foreign, { status: 'installed' });
    const byTitle = { needed: 'true', sortBy: 'title' };
    const shown = await view(tokens.partner, byTitle);
    expect(names(shown)).toEqual(['alpha', 'beta', 'delta', 'epsilon', 'gamma']);
    expect(shown.pagination).toMatchObject({ total: 5, catalogTotal: 7 });
    expect(shown.data.every((row) => (row as Row & { outstandingDeviceCount: number }).outstandingDeviceCount > 0)).toBe(true);
    expect(shown.counts.custom).toBe(0);
    expect(names(await selection(tokens.partner, byTitle))).toEqual(names(shown));
    expect(names(await ringView(tokens.partner, byTitle))).toEqual(names(shown));
    expect(names(await view(tokens.site, byTitle))).toEqual(['alpha', 'beta', 'delta']);
    // A system user sees them all: the other partner's device needs the foreign one.
    expect(names(await view(tokens.system, { needed: 'true' })).sort()).toEqual(['alpha', 'beta', 'delta', 'epsilon', 'foreign', 'gamma']);

    await getTestDb().update(devices).set({ status: 'decommissioned' }).where(eq(devices.id, a1));
    expect(names(await view(tokens.partner, byTitle))).toEqual(['epsilon', 'gamma']);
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
    await inOrderOfImport();
    const plain = await read(tokens.partner, '/patches', { limit: 200 });
    expect(plain.pagination).toEqual({ page: 1, limit: 200, total: 6 });
    expect(plain.counts).toEqual({ microsoft: 2, apple: 0, linux: 1, third_party: 2, custom: 1 });
    // Newest first, each row with the values it always had.
    expect(plain.data.map((row) => [row.id, row.title, row.severity, row.os, row.approvalStatus, row.releaseDate])).toEqual([
      [p.zeta, 'Zeta', 'critical', 'linux', 'pending', null],
      [p.epsilon, 'epsilon \\ package', 'unknown', 'linux', 'pending', '2026-02-01'],
      [p.delta, 'Delta app-x', 'important', 'windows', 'deferred', null],
      [p.gamma, 'gamma app_x', 'unknown', 'macos', 'rejected', null],
      [p.beta, 'Beta update', 'critical', 'windows', 'pending', '2026-01-01'],
      [p.alpha, 'alpha 100% update', 'low', 'windows', 'approved', '2026-03-01'],
    ]);
    expect(Object.keys(plain.data[0]!).sort()).toEqual([
      'approvalStatus', 'category', 'createdAt', 'cveIds', 'deferUntil', 'description', 'downloadSizeMb', 'externalId', 'id', 'inferredOs', 'installFailure',
      'os', 'osTypes', 'outstandingDeviceCount', 'packageId', 'releaseDate', 'requiresReboot', 'severity', 'severitySource', 'source', 'title', 'vendor', 'version',
    ]);
    expect((await read(tokens.partner, '/patches', { sortBy: 'title', severity: 'critical' })).pagination).toEqual({ page: 1, limit: 50, total: 2 });
  });
});

describe('rows=selection', () => {
  it('gives every matching patch at once, with what a selection needs, to each caller its own', async () => {
    const all = await selection(tokens.partner, { sortBy: 'title' });
    expect(names(all)).toEqual(['alpha', 'beta', 'delta', 'epsilon', 'gamma', 'zeta']);
    expect([all.total, all.truncated]).toEqual([6, false]);
    expect(Object.keys(all.data[0]!).sort()).toEqual(['approvalStatus', 'deferUntil', 'externalId', 'id', 'source', 'title', 'version']);
    expect(all.data.map((row) => row.approvalStatus)).toEqual(['approved', 'pending', 'deferred', 'pending', 'rejected', 'pending']);
    expect(all.data[2]!.deferUntil).toEqual(expect.any(String));
    expect(all.data[0]!.title).toBe('alpha 100% update');

    expect(names(await selection(tokens.org, { sortBy: 'title' }))).toEqual(['alpha', 'beta', 'delta', 'gamma']);
    expect(names(await selection(tokens.partner, { sortBy: 'title', orgId: orgA }))).toEqual(['alpha', 'beta', 'delta', 'gamma']);
    expect(names(await selection(tokens.site, { sortBy: 'title' }))).toEqual(['alpha', 'beta', 'delta']);
    expect(names(await selection(tokens.other, { sortBy: 'title' })).sort()).toEqual(['alpha', 'foreign']);
    const ofA = { orgId: orgA, sortBy: 'title' };
    expect(names(await selection(tokens.system, ofA))).toEqual(names(await view(tokens.system, ofA)));
    expect((await selection(tokens.system, ofA)).total).toBeGreaterThanOrEqual(4);
    expect((await get(tokens.org, `/patches?view=catalog&rows=selection&orgId=${randomUUID()}`)).status).toBe(403);
  });

  it('takes the search and the filter as the page does, a choice of sources too', async () => {
    for (const params of [
      { search: 'update' },
      { filter: and(is('approvalStatus', 'pending')) },
      { filter: and(is('source', 'third_party')) },
      { filter: and(is('approvalStatus', 'pending'), is('source', 'linux')), search: ' EPSILON ' },
      { source: 'microsoft', severity: 'critical' },
    ]) {
      for (const [list, chosen] of [[view, selection], [ringView, ringSelection]] as const) {
        const page = await list(tokens.partner, { sortBy: 'title', ...params });
        const picked = await chosen(tokens.partner, { sortBy: 'title', ...params });
        expect(names(picked), JSON.stringify(params)).toEqual(names(page));
        expect(names(picked).length, JSON.stringify(params)).toBeGreaterThan(0);
        expect(picked.data.map((row) => [row.title, row.approvalStatus, row.approvedByRing])).toEqual(page.data.map((row) => [row.title, row.approvalStatus, row.approvedByRing]));
      }
    }
  });

  it('says in a ring what the ring approves, and keeps to the held patches when asked', async () => {
    const all = await ringSelection(tokens.partner, { sortBy: 'title' });
    expect(all.data.map((row) => [row.approvalStatus, row.approvedByRing])).toEqual([
      ['approved', false], ['pending', true], ['deferred', false], ['pending', false], ['rejected', false], ['pending', false],
    ]);
    expect((await ringSelection(tokens.partner, { held: 'indefinitely' })).data).toEqual([]);
    expect((await get(tokens.other, `/update-rings/${ringId}/patches?view=catalog&rows=selection`)).status).toBe(404);
  });
});

describe('GET /update-rings/:id/patches as a catalog view', () => {
  const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000);
  const decide = (patchId: string, status: 'approved' | 'rejected' | 'deferred', at: Date, over: Partial<typeof patchApprovals.$inferInsert> = {}) =>
    getTestDb().insert(patchApprovals).values({ partnerId: partner, patchId, ringId: null, status, updatedAt: at, ...over });
  const statuses = (body: { data: Selected[] | Row[] }) => Object.fromEntries((body.data as Row[]).map((row, i) => [names(body)[i]!, row.approvalStatus]));

  it('lets the newer one win of a decision for the ring and one for the whole partner', async () => {
    const other = (await getTestDb().insert(patchPolicies).values({ partnerId: partner, kind: 'ring', name: 'other', enabled: true, deferralDays: 0 }).returning({ id: patchPolicies.id }))[0]!.id;
    await getTestDb().delete(patchApprovals).where(eq(patchApprovals.partnerId, partner));
    // Declined for the partner, then approved in this ring; and the other way round.
    await decide(p.alpha, 'rejected', ago(20));
    await decide(p.alpha, 'approved', ago(10), { ringId });
    await decide(p.gamma, 'approved', ago(20), { ringId });
    await decide(p.gamma, 'rejected', ago(10));
    // What another ring decided is not this one's.
    await decide(p.epsilon, 'approved', ago(5), { ringId: other });
    const filtered = async (status: string) => names(await ringView(tokens.partner, { filter: and(is('approvalStatus', status)), sortBy: 'title' }));
    // beta and delta by the ring itself.
    expect(await filtered('approved')).toEqual(['alpha', 'beta', 'delta']);
    expect(await filtered('rejected')).toEqual(['gamma']);
    expect(await filtered('pending')).toEqual(['epsilon', 'zeta']);
    const said = { alpha: 'approved', beta: 'pending', delta: 'pending', epsilon: 'pending', gamma: 'rejected', zeta: 'pending' };
    expect(statuses(await ringSelection(tokens.partner))).toEqual(said);
    expect(statuses(await ringView(tokens.partner))).toEqual(said);
  });

  it('counts a deferral that is over for nothing: the decision before it, or the ring, decides again', async () => {
    await decide(p.beta, 'deferred', ago(5), { deferUntil: ago(1) });
    await decide(p.epsilon, 'approved', ago(20));
    await decide(p.epsilon, 'deferred', ago(5), { ringId, deferUntil: ago(1) });
    expect(names(await ringView(tokens.partner, { filter: and(is('approvalStatus', 'deferred')) }))).toEqual(['delta']);
    expect(names(await ringView(tokens.partner, { filter: and(is('approvalStatus', 'approved')), sortBy: 'title' }))).toEqual(['alpha', 'beta', 'epsilon']);
    const picked = await ringSelection(tokens.partner, { sortBy: 'title' });
    expect(picked.data.map((row) => [row.approvalStatus, row.approvedByRing, row.deferUntil !== null])).toEqual([
      ['approved', false, false], ['pending', true, false], ['deferred', false, true], ['approved', false, false], ['rejected', false, false], ['pending', false, false],
    ]);
  });

  it('does not count a version that is held as approved by the ring', async () => {
    const vendor = `Vendor${randomUUID().slice(0, 8)}`;
    const app = async (name: string) => {
      const id = await patch({ source: 'third_party', externalId: `winget:${vendor}.${name}`, title: name });
      await report(a1, orgA, id, { reportedTitle: name, reportedPackageId: `${vendor}.${name}`, availableVersion: '2.0', reportedSeverity: 'critical', reportedCategory: 'application' });
      return id;
    };
    const [free, held] = [await app('Free'), await app('Held')];
    await getTestDb().insert(patchVersionHolds).values({
      partnerId: partner, source: 'winget', packageId: `${vendor}.Held`, version: '2.0', origin: 'manual', reasonCode: 'manual', state: 'held',
    });
    const approved = names(await ringView(tokens.partner, { filter: and(is('approvalStatus', 'approved')) }));
    expect(approved).toContain(free);
    expect(approved).not.toContain(held);
    expect(names(await ringView(tokens.partner, { filter: and(is('approvalStatus', 'pending')) }))).toContain(held);
    const picked = new Map((await ringSelection(tokens.partner)).data.map((row) => [row.id, row]));
    expect([picked.get(free)!.approvedByRing, picked.get(held)!.approvedByRing]).toEqual([true, false]);
    expect(picked.get(held)).toMatchObject({ title: 'Held', version: '2.0', source: 'third_party' });
  });

  it('takes the words of the ring\'s devices first, then of the caller\'s other devices', async () => {
    // Only the first organization is in the ring now.
    await getTestDb().update(configPolicyAssignments).set({ level: 'organization', targetId: orgA }).where(eq(configPolicyAssignments.targetId, partner));
    const [b] = await getTestDb().select().from(devicePatches).where(eq(devicePatches.patchId, p.epsilon));
    await report(b!.deviceId, b!.orgId, p.alpha, { reportedTitle: 'Newer words elsewhere', reportedSeverity: 'critical', lastCheckedAt: new Date('2027-01-01T00:00:00Z') });
    const rows = new Map((await ringView(tokens.partner)).data.map((row) => [row.id, row]));
    expect([rows.get(p.alpha)!.title, rows.get(p.alpha)!.severity]).toEqual(['alpha 100% update', 'low']);
    // No device of the ring reported it: the title is the caller's own, the severity is not the ring's to say.
    expect([rows.get(p.epsilon)!.title, rows.get(p.zeta)!.severity]).toEqual(['epsilon \\ package', 'unknown']);
    expect(names(await ringView(tokens.partner, { sortBy: 'title' }))).toEqual(['alpha', 'beta', 'delta', 'epsilon', 'gamma', 'zeta']);
    expect(names(await ringView(tokens.partner, { search: 'elsewhere' }))).toEqual([]);
    expect(names(await ringView(tokens.partner, { search: 'epsilon' }))).toEqual(['epsilon']);
    expect(names(await ringView(tokens.partner, { filter: and(is('severity', 'critical')) }))).toEqual(['beta']);
    // The operating system is that of the caller's device that reported last.
    expect(rows.get(p.alpha)!.os).toBe('linux');
    expect(names(await ringView(tokens.partner, { filter: and(is('os', 'linux')), sortBy: 'title' }))).toEqual(['alpha', 'epsilon', 'zeta']);
  });

  it('shows a system user also the rows that no device reported', async () => {
    const mark = randomUUID();
    const lone = await patch({ title: `Lone ${mark}` });
    expect((await ringView(tokens.system, { search: mark })).data.map((row) => row.id)).toEqual([lone]);
    expect((await ringView(tokens.partner, { search: mark })).data).toEqual([]);
  });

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
    await inOrderOfImport();
    const path = `/update-rings/${ringId}/patches`;
    const plain = await read(tokens.partner, path, { limit: 200 });
    expect(plain.pagination).toEqual({ page: 1, limit: 200, total: 6 });
    expect(plain.counts).toEqual({ microsoft: 2, apple: 0, linux: 1, third_party: 2, custom: 1 });
    expect(plain.data.map((row) => [row.id, row.title, row.severity, row.os, row.approvalStatus, row.approvedByRing, row.releaseDate])).toEqual([
      [p.zeta, 'Zeta', 'critical', 'linux', 'pending', false, null],
      [p.epsilon, 'epsilon \\ package', 'unknown', 'linux', 'pending', false, '2026-02-01'],
      [p.delta, 'Delta app-x', 'important', 'windows', 'deferred', false, null],
      [p.gamma, 'gamma app_x', 'unknown', 'macos', 'rejected', false, null],
      [p.beta, 'Beta update', 'critical', 'windows', 'pending', true, '2026-01-01'],
      [p.alpha, 'alpha 100% update', 'low', 'windows', 'approved', false, '2026-03-01'],
    ]);
    expect(Object.keys(plain.data[0]!).sort()).toEqual([
      'approvalScope', 'approvalStatus', 'approvedByRing', 'category', 'createdAt', 'cveIds', 'deferUntil', 'description', 'downloadSizeMb', 'externalId', 'id',
      'inferredOs', 'os', 'osTypes', 'outstandingDeviceCount', 'packageId', 'releaseDate', 'requiresReboot', 'severity', 'severitySource', 'source', 'title', 'version',
    ]);
    // It took no order, search or filter before, and does not mind one now.
    for (const sent of [{ sortBy: 'title' }, { sortBy: 'devices', sortDir: 'up' }, { search: 'beta' }, { filter: '{' }, { rows: 'selection' }, { view: 'all' }]) {
      const answer = await read(tokens.partner, path, { limit: 200, ...sent });
      expect(answer, JSON.stringify(sent)).toEqual(plain);
    }
    expect((await get(tokens.partner, `${path}?view=catalog&sortBy=devices`)).status).toBe(400);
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
