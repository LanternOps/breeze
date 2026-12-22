/**
 * The review of a reviewed device group in the device list (feature #13852
 * W3a5, #14079) against real Postgres as `breeze_app`, through the real auth
 * middleware and request RLS context:
 *
 *  - the `admission` projection of `POST /devices/query` (args `{ groupId }`)
 *    and its `admission.state` filter agree with `GET /groups/:id/admissions`,
 *    state by state, for every caller who may read that list;
 *  - a group the caller has no review list for (unknown, another tenant's, a
 *    partner-wide group for an organization user, outside the caller's sites,
 *    not reviewed) gives every row no state, and one answer for all of them;
 *  - `group-admit` and `group-dismiss` resolve "all matching" to the devices in
 *    a state the decision applies to, at most the decision route's cap, with
 *    the group revision the set was resolved at;
 *  - the decision itself stays with `POST /groups/:id/admissions`.
 *
 * Run:
 *   pnpm test-stack up
 *   npx vitest run --config vitest.integration.config.ts src/__tests__/integration/deviceListAdmissionProjection.integration.test.ts
 */
import './setup';
import { getTestDb } from './setup';
import { randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import { Hono } from 'hono';
import { eq, sql } from 'drizzle-orm';
import { GROUP_ADMISSION_STATES, MAX_GROUP_ADMISSION_DEVICE_IDS, type GroupAdmissionState } from '@breeze/shared';
import { organizationUsers, partnerUsers } from '../../db/schema';
import { deviceRoutes } from '../../routes/devices';
import { groupRoutes } from '../../routes/groups';
import { createAccessToken } from '../../services/jwt';
import { assignUserToOrganization, assignUserToPartner, createRole, createUser, grantRolePermissions } from './db-utils';
import { insertDevices, insertManualAssets, insertNetworkAssets, listQuery, seedTwoPartners, type TwoPartners } from './deviceListQuery.fixtures';

const app = new Hono().route('/devices', deviceRoutes).route('/groups', groupRoutes);

const HOST_RULE = { operator: 'AND', conditions: [{ field: 'hostname', operator: 'startsWith', value: 'kiosk-' }] };
const OS_RULE = { operator: 'AND', conditions: [{ field: 'osType', operator: 'equals', value: 'linux' }] };

type Perm = { resource: string; action: string };
const READ: Perm = { resource: 'devices', action: 'read' };
const WRITE: Perm = { resource: 'devices', action: 'write' };
const EXECUTE: Perm = { resource: 'devices', action: 'execute' };
const REVIEWER = [READ, WRITE, EXECUTE];

interface Actor { userId: string; token: string }

async function partnerActor(partnerId: string, opts: { orgIds?: string[]; perms?: Perm[]; mfa?: boolean } = {}): Promise<Actor> {
  const user = await createUser({ partnerId, email: `adm-partner-${randomUUID()}@example.com`, name: 'Partner reviewer' });
  const role = await createRole({ scope: 'partner', partnerId, name: `adm ${randomUUID().slice(0, 8)}` });
  await grantRolePermissions(role.id, opts.perms ?? REVIEWER);
  await assignUserToPartner(user.id, partnerId, role.id, opts.orgIds ? 'selected' : 'all');
  if (opts.orgIds) await getTestDb().update(partnerUsers).set({ orgIds: opts.orgIds }).where(eq(partnerUsers.userId, user.id));
  const token = await createAccessToken({
    sub: user.id, email: user.email, roleId: role.id, orgId: null, partnerId, scope: 'partner', mfa: opts.mfa ?? true, aep: 1, mep: 1, sid: randomUUID(),
  });
  return { userId: user.id, token };
}

async function orgActor(partnerId: string, orgId: string, opts: { siteIds?: string[]; perms?: Perm[]; mfa?: boolean } = {}): Promise<Actor> {
  const user = await createUser({ partnerId, orgId, email: `adm-org-${randomUUID()}@example.com`, name: 'Org reviewer' });
  const role = await createRole({ scope: 'organization', orgId, partnerId, name: `adm ${randomUUID().slice(0, 8)}` });
  await grantRolePermissions(role.id, opts.perms ?? REVIEWER);
  await assignUserToOrganization(user.id, orgId, role.id);
  if (opts.siteIds) await getTestDb().update(organizationUsers).set({ siteIds: opts.siteIds }).where(eq(organizationUsers.userId, user.id));
  const token = await createAccessToken({
    sub: user.id, email: user.email, roleId: role.id, orgId, partnerId, scope: 'organization', mfa: opts.mfa ?? true, aep: 1, mep: 1, sid: randomUUID(),
  });
  return { userId: user.id, token };
}

const call = (actor: Actor, method: 'GET' | 'POST', path: string, body?: unknown) => app.request(path, {
  method,
  headers: { Authorization: `Bearer ${actor.token}`, 'Content-Type': 'application/json' },
  body: body === undefined ? undefined : JSON.stringify(body),
});

async function group(owner: { orgId: string } | { partnerId: string }, rule: unknown = HOST_RULE, opts: { fields?: string[]; siteId?: string } = {}) {
  const fields = opts.fields ?? ['hostname'];
  const [row] = await getTestDb().execute<{ id: string; filter_revision: number }>(sql`
    INSERT INTO device_groups (org_id, partner_id, site_id, name, type, filter_conditions, filter_fields_used)
    VALUES (${'orgId' in owner ? owner.orgId : null}::uuid, ${'partnerId' in owner ? owner.partnerId : null}::uuid, ${opts.siteId ?? null}::uuid,
            ${`review-${randomUUID().slice(0, 8)}`}, 'dynamic', ${JSON.stringify(rule)}::jsonb, ${`{${fields.join(',')}}`}::text[])
    RETURNING id, filter_revision
  `);
  return { id: row!.id, revision: row!.filter_revision };
}

async function member(groupId: string, deviceId: string, orgId: string, how: 'rule' | 'pinned' | 'manual' = 'rule') {
  await getTestDb().execute(sql`
    INSERT INTO device_group_memberships (device_id, group_id, org_id, added_by, is_pinned)
    VALUES (${deviceId}::uuid, ${groupId}::uuid, ${orgId}::uuid, ${how === 'rule' ? 'dynamic_rule' : 'manual'}, ${how === 'pinned'})
  `);
}

async function decided(groupId: string, deviceId: string, orgId: string, state: 'admitted' | 'dismissed', opts: { by?: string; kept?: boolean } = {}) {
  await getTestDb().execute(sql`
    INSERT INTO device_group_admissions (group_id, device_id, org_id, state, decided_by, group_revision, kept_at)
    VALUES (${groupId}::uuid, ${deviceId}::uuid, ${orgId}::uuid, ${state}, ${opts.by ?? null}::uuid, 1, ${opts.kept ? sql`now()` : sql`NULL`})
  `);
}

interface AdmissionValue {
  state: GroupAdmissionState | null;
  decidedBy: { id: string; name: string } | null;
  decidedAt: string | null;
  ruleMatches: boolean;
  groupRevision: number | null;
}
const NO_STATE: AdmissionValue = { state: null, decidedBy: null, decidedAt: null, ruleMatches: false, groupRevision: null };

const include = (groupId: string) => [{ name: 'admission', args: { groupId } }];
const stateIs = (...states: GroupAdmissionState[]) => ({
  operator: 'AND',
  conditions: [states.length === 1
    ? { field: 'admission.state', operator: 'equals', value: states[0] }
    : { field: 'admission.state', operator: 'in', value: states }],
});

interface Page { ids: string[]; total: number; byId: Record<string, AdmissionValue>; raw: Array<{ id: string; class: string; projections: { admission: AdmissionValue } }> }

async function list(actor: Actor, body: Record<string, unknown>): Promise<Page> {
  const res = await call(actor, 'POST', '/devices/query', listQuery(body));
  if (res.status !== 200) throw new Error(`expected 200, got ${res.status}: ${await res.text()}`);
  const json = await res.json() as { data: Page['raw']; pagination: { total: number } };
  return {
    ids: json.data.map((row) => row.id).sort(),
    total: json.pagination.total,
    byId: Object.fromEntries(json.data.map((row) => [row.id, row.projections?.admission])),
    raw: json.data,
  };
}

interface ReviewList {
  data: Array<{ id: string; admission: { state: GroupAdmissionState; decidedBy: { id: string; name: string } | null; decidedAt: string | null; ruleMatches: boolean } }>;
  counts: Record<string, number>;
  groupRevision: number;
  orgCounts?: Array<{ orgId: string; orgName: string; counts: Record<string, number> }>;
}
async function reviewList(actor: Actor, groupId: string, query = 'limit=200'): Promise<ReviewList> {
  const res = await call(actor, 'GET', `/groups/${groupId}/admissions?${query}`);
  if (res.status !== 200) throw new Error(`expected 200, got ${res.status}: ${await res.text()}`);
  return res.json() as Promise<ReviewList>;
}

interface Resolution {
  eligibleIds: string[]; eligibleCount: number; maxTargets: number; overCap: boolean; blockReason: string | null;
  skipped: Record<string, number>; deviceReportedFields: string[]; groupRevision?: number;
  reviewDevices?: Array<{ id: string; name: string; orgName: string; siteName: string | null; enrolledAt: string | null; state: string }>;
}
const targets = (actor: Actor, body: Record<string, unknown>) => call(actor, 'POST', '/devices/query/targets', body);
async function resolve(actor: Actor, body: Record<string, unknown>): Promise<Resolution> {
  const res = await targets(actor, body);
  if (res.status !== 200) throw new Error(`expected 200, got ${res.status}: ${await res.text()}`);
  return res.json() as Promise<Resolution>;
}

let f: TwoPartners;
beforeEach(async () => { f = await seedTwoPartners(); });

/** An organization group with a device in every state, and one the group never held. */
async function seedOrgReview(by?: string) {
  const { orgA, siteA1, siteA2 } = f.p1;
  const g = await group({ orgId: orgA });
  const [rule, pinMatch, pinNoMatch, handNoMatch, admitted, admittedGone, admittedKept, admittedPinNoMatch, dismissed, dismissedGone, outside, removed] = await insertDevices([
    { orgId: orgA, siteId: siteA1, hostname: 'kiosk-rule' },
    { orgId: orgA, siteId: siteA1, hostname: 'kiosk-pinned' },
    { orgId: orgA, siteId: siteA1, hostname: 'office-pinned' },
    { orgId: orgA, siteId: siteA2, hostname: 'office-hand' },
    { orgId: orgA, siteId: siteA1, hostname: 'kiosk-admitted' },
    { orgId: orgA, siteId: siteA1, hostname: 'office-gone' },
    { orgId: orgA, siteId: siteA1, hostname: 'office-kept' },
    { orgId: orgA, siteId: siteA1, hostname: 'office-admitted-pinned' },
    { orgId: orgA, siteId: siteA1, hostname: 'kiosk-dismissed' },
    { orgId: orgA, siteId: siteA2, hostname: 'office-dismissed-gone' },
    { orgId: orgA, siteId: siteA1, hostname: 'kiosk-not-a-member' },
    { orgId: orgA, siteId: siteA1, hostname: 'kiosk-removed', status: 'decommissioned' },
  ]) as [string, string, string, string, string, string, string, string, string, string, string, string];
  await member(g.id, rule, orgA);
  await member(g.id, pinMatch, orgA, 'pinned');
  await member(g.id, pinNoMatch, orgA, 'pinned');
  await member(g.id, handNoMatch, orgA, 'manual');
  await member(g.id, admitted, orgA);
  await member(g.id, admittedPinNoMatch, orgA, 'pinned');
  await member(g.id, dismissed, orgA);
  await decided(g.id, admitted, orgA, 'admitted', { by });
  await decided(g.id, admittedGone, orgA, 'admitted');
  await decided(g.id, admittedKept, orgA, 'admitted', { kept: true });
  await decided(g.id, admittedPinNoMatch, orgA, 'admitted');
  await decided(g.id, dismissed, orgA, 'dismissed');
  await decided(g.id, dismissedGone, orgA, 'dismissed');
  return { g, rule, pinMatch, pinNoMatch, handNoMatch, admitted, admittedGone, admittedKept, admittedPinNoMatch, dismissed, dismissedGone, outside, removed };
}

/** A partner-wide group: proposals in two organizations, one admitted, one to remove. */
async function seedPartnerReview() {
  const { id: partnerId, orgA, orgB, siteA1, siteB1 } = f.p1;
  const g = await group({ partnerId });
  const [a1, a2, b1, bPinned, bGone] = await insertDevices([
    { orgId: orgA, siteId: siteA1, hostname: 'kiosk-a1' },
    { orgId: orgA, siteId: siteA1, hostname: 'kiosk-a2' },
    { orgId: orgB, siteId: siteB1, hostname: 'kiosk-b1' },
    { orgId: orgB, siteId: siteB1, hostname: 'office-b2' },
    { orgId: orgB, siteId: siteB1, hostname: 'office-b3' },
  ]) as [string, string, string, string, string];
  await member(g.id, a1, orgA);
  await member(g.id, a2, orgA);
  await member(g.id, b1, orgB);
  await member(g.id, bPinned, orgB, 'pinned');
  await decided(g.id, a1, orgA, 'admitted');
  await decided(g.id, bGone, orgB, 'admitted');
  return { g, a1, a2, b1, bPinned, bGone };
}

/** The projection and its filter say what the review list says, for this caller. */
async function expectAgreement(actor: Actor, groupId: string): Promise<ReviewList> {
  const review = await reviewList(actor, groupId);
  const page = await list(actor, { include: include(groupId) });
  const states = Object.fromEntries(page.raw.filter((row) => row.projections.admission.state !== null)
    .map((row) => [row.id, { ...row.projections.admission }]));
  expect(states).toEqual(Object.fromEntries(review.data.map((row) => [row.id, { ...row.admission, groupRevision: review.groupRevision }])));
  for (const state of GROUP_ADMISSION_STATES) {
    const filtered = await list(actor, { include: include(groupId), filter: stateIs(state) });
    const expected = review.data.filter((row) => row.admission.state === state).map((row) => row.id).sort();
    expect(filtered.ids, state).toEqual(expected);
    expect(filtered.total, state).toBe(expected.length);
  }
  return review;
}

describe('POST /devices/query: admission projection', () => {
  it('gives every device its state in the review list, also one that left the members', async () => {
    const reviewer = await orgActor(f.p1.id, f.p1.orgA);
    const s = await seedOrgReview(reviewer.userId);
    const review = await expectAgreement(reviewer, s.g.id);
    expect(review.data).toHaveLength(10);
    const page = await list(reviewer, { include: include(s.g.id) });
    expect(Object.fromEntries(Object.entries(page.byId).map(([id, value]) => [id, value.state]))).toEqual({
      [s.rule]: 'proposed', [s.pinMatch]: 'proposed', [s.pinNoMatch]: 'pinned_unmatched', [s.handNoMatch]: 'pinned_unmatched',
      [s.admitted]: 'admitted', [s.admittedGone]: 'removal_proposed', [s.admittedKept]: 'admitted', [s.admittedPinNoMatch]: 'removal_proposed',
      [s.dismissed]: 'dismissed', [s.dismissedGone]: 'dismissed', [s.outside]: null,
    });
    expect(page.byId[s.admitted]).toEqual({
      state: 'admitted', decidedBy: { id: reviewer.userId, name: 'Org reviewer' }, decidedAt: expect.stringMatching(/^\d{4}-\d\d-\d\dT.*Z$/),
      ruleMatches: true, groupRevision: s.g.revision,
    });
    expect(page.byId[s.outside]).toEqual(NO_STATE);
  });

  it('a removed device has no state, also where the list includes removed devices', async () => {
    const s = await seedOrgReview();
    await member(s.g.id, s.removed, f.p1.orgA);
    const reviewer = await orgActor(f.p1.id, f.p1.orgA);
    const page = await list(reviewer, { include: include(s.g.id), includeDecommissioned: true });
    expect(page.byId[s.removed]).toEqual(NO_STATE);
    const proposed = await list(reviewer, { include: include(s.g.id), includeDecommissioned: true, filter: stateIs('proposed') });
    expect(proposed.ids).toEqual([s.rule, s.pinMatch].sort());
  });

  it('a site group matches a pinned member of another site against no rule', async () => {
    const { orgA, siteA1, siteA2 } = f.p1;
    const g = await group({ orgId: orgA }, HOST_RULE, { siteId: siteA1 });
    const [here, elsewhere] = await insertDevices([
      { orgId: orgA, siteId: siteA1, hostname: 'kiosk-here' }, { orgId: orgA, siteId: siteA2, hostname: 'kiosk-elsewhere' },
    ]);
    await member(g.id, here!, orgA, 'pinned');
    await member(g.id, elsewhere!, orgA, 'pinned');
    const reviewer = await orgActor(f.p1.id, orgA);
    await expectAgreement(reviewer, g.id);
    const page = await list(reviewer, { include: include(g.id) });
    expect([page.byId[here!]!.state, page.byId[elsewhere!]!.state]).toEqual(['proposed', 'pinned_unmatched']);
  });

  it('filters on several states, and combines with a filter, a search and an organization', async () => {
    const s = await seedOrgReview();
    const reviewer = await partnerActor(f.p1.id);
    const both = await list(reviewer, { include: include(s.g.id), filter: stateIs('proposed', 'removal_proposed') });
    expect(both.ids).toEqual([s.rule, s.pinMatch, s.admittedGone, s.admittedPinNoMatch].sort());
    const narrowed = await list(reviewer, {
      include: include(s.g.id),
      filter: { operator: 'AND', conditions: [...stateIs('proposed').conditions, { field: 'hostname', operator: 'contains', value: 'pinned' }] },
    });
    expect(narrowed.ids).toEqual([s.pinMatch]);
    expect((await list(reviewer, { include: include(s.g.id), filter: stateIs('proposed'), search: 'rule' })).ids).toEqual([s.rule]);
    expect((await list(reviewer, { include: include(s.g.id), filter: stateIs('proposed'), scope: { orgIds: [f.p1.orgB] } })).total).toBe(0);
  });

  it('network and manual rows carry no state and match no state', async () => {
    const s = await seedOrgReview();
    await insertNetworkAssets([{ orgId: f.p1.orgA, siteId: f.p1.siteA1 }]);
    await insertManualAssets([{ orgId: f.p1.orgA, siteId: f.p1.siteA1 }]);
    const reviewer = await orgActor(f.p1.id, f.p1.orgA);
    const all = await list(reviewer, { class: 'all', include: include(s.g.id) });
    const assets = all.raw.filter((row) => row.class !== 'agent');
    expect(assets).toHaveLength(2);
    for (const row of assets) expect(row.projections.admission).toEqual(NO_STATE);
    expect((await list(reviewer, { class: 'all', include: include(s.g.id), filter: stateIs('proposed') })).ids).toEqual([s.rule, s.pinMatch].sort());
  });

  it('refuses malformed args, states and operators', async () => {
    const s = await seedOrgReview();
    const reviewer = await orgActor(f.p1.id, f.p1.orgA);
    const status = async (body: Record<string, unknown>) => {
      const res = await call(reviewer, 'POST', '/devices/query', listQuery(body));
      return { status: res.status, ...(await res.json() as { code?: string }) };
    };
    const bad = { status: 400, code: 'INVALID_LIST_QUERY' };
    expect(await status({ include: [{ name: 'admission' }] })).toMatchObject(bad);
    expect(await status({ include: [{ name: 'admission', args: { groupId: 'nope' } }] })).toMatchObject(bad);
    expect(await status({ include: [{ name: 'admission', args: { groupId: s.g.id, partnerId: f.p1.id } }] })).toMatchObject(bad);
    expect(await status({ filter: stateIs('proposed') })).toMatchObject(bad);
    const filter = (operator: string, value: unknown) => ({ include: include(s.g.id), filter: { operator: 'AND', conditions: [{ field: 'admission.state', operator, value }] } });
    expect(await status(filter('equals', 'waiting'))).toMatchObject(bad);
    expect(await status(filter('contains', 'proposed'))).toMatchObject(bad);
    expect(await status(filter('in', []))).toMatchObject(bad);
  });
});

describe('POST /devices/query: who reads the admission projection', () => {
  it('a partner-wide group: full-access and selected-organization partner users each read what the review list gives them', async () => {
    const s = await seedPartnerReview();
    const full = await expectAgreement(await partnerActor(f.p1.id), s.g.id);
    expect(full.data.map((row) => [row.id, row.admission.state]).sort()).toEqual([
      [s.a1, 'admitted'], [s.a2, 'proposed'], [s.b1, 'proposed'], [s.bPinned, 'pinned_unmatched'], [s.bGone, 'removal_proposed'],
    ].sort());
    const selected = await expectAgreement(await partnerActor(f.p1.id, { orgIds: [f.p1.orgA] }), s.g.id);
    expect(selected.data.map((row) => row.id).sort()).toEqual([s.a1, s.a2].sort());
  });

  it('a site-restricted user reads the group of an allowed site', async () => {
    const { orgA, siteA1, siteA2 } = f.p1;
    const g = await group({ orgId: orgA }, HOST_RULE, { siteId: siteA1 });
    const [mine, moved] = await insertDevices([
      { orgId: orgA, siteId: siteA1, hostname: 'kiosk-mine' }, { orgId: orgA, siteId: siteA2, hostname: 'kiosk-moved' },
    ]);
    await member(g.id, mine!, orgA);
    await member(g.id, moved!, orgA);
    const limited = await orgActor(f.p1.id, orgA, { siteIds: [siteA1] });
    const review = await expectAgreement(limited, g.id);
    expect(review.data.map((row) => row.id)).toEqual([mine]);
    const resolution = await resolve(limited, { query: listQuery({ include: include(g.id), filter: stateIs(...GROUP_ADMISSION_STATES) }), action: 'group-admit' });
    expect(resolution.eligibleIds).toEqual([mine]);
    expect(resolution.reviewDevices!.map((row) => row.id)).toEqual([mine]);
    expect(resolution.skipped).toEqual({});
  });

  it('a read-only user reads the states the review list gives it', async () => {
    const s = await seedOrgReview();
    const review = await expectAgreement(await orgActor(f.p1.id, f.p1.orgA, { perms: [READ] }), s.g.id);
    expect(review.data).toHaveLength(10);
  });

  it('a group with no review list for the caller gives no state, with one answer for every reason', async () => {
    const s = await seedOrgReview();
    const p = await seedPartnerReview();
    const ordinary = await group({ orgId: f.p1.orgA }, OS_RULE, { fields: ['osType'] });
    await member(ordinary.id, s.rule, f.p1.orgA);
    const foreign = await group({ orgId: f.p2.orgC });
    const siblingOrg = await group({ orgId: f.p1.orgB });
    const orgUser = await orgActor(f.p1.id, f.p1.orgA);
    const limited = await orgActor(f.p1.id, f.p1.orgA, { siteIds: [f.p1.siteA1] });
    const selected = await partnerActor(f.p1.id, { orgIds: [f.p1.orgA] });
    const otherPartner = await partnerActor(f.p2.id);
    await insertDevices([{ orgId: f.p2.orgC, siteId: f.p2.siteC1, hostname: 'kiosk-other-partner' }]);

    const answer = async (actor: Actor, groupId: string) => {
      const res = await call(actor, 'POST', '/devices/query', listQuery({ include: include(groupId) }));
      const body = await res.json() as { data: Page['raw']; pagination: { total: number } };
      const filtered = await call(actor, 'POST', '/devices/query', listQuery({ include: include(groupId), filter: stateIs(...GROUP_ADMISSION_STATES) }));
      const target = await targets(actor, { query: listQuery({ include: include(groupId), filter: stateIs(...GROUP_ADMISSION_STATES) }), action: 'group-admit' });
      const { evaluatedAt: _at, ...filteredBody } = await filtered.json() as Record<string, unknown>;
      return {
        status: res.status, total: body.pagination.total, values: [...new Set(body.data.map((row) => JSON.stringify(row.projections.admission)))],
        filteredStatus: filtered.status, filteredBody, targetStatus: target.status, target: await target.json(),
      };
    };
    // The same user reads the states of a group it reviews.
    expect((await list(orgUser, { include: include(s.g.id), filter: stateIs(...GROUP_ADMISSION_STATES) })).total).toBe(10);
    for (const [actor, ids] of [
      [orgUser, { partnerWide: p.g.id, siblingOrg: siblingOrg.id, foreign: foreign.id, notReviewed: ordinary.id }],
      // An organization-wide group is outside a site-restricted user's groups.
      [limited, { orgWide: s.g.id, partnerWide: p.g.id, foreign: foreign.id }],
      [selected, { unselectedOrg: siblingOrg.id, foreign: foreign.id }],
      [otherPartner, { orgGroup: s.g.id, partnerWide: p.g.id }],
    ] as const) {
      const unknown = await answer(actor, randomUUID());
      expect(unknown.status).toBe(200);
      // The callers do see devices: having no state is not for lack of rows.
      expect(unknown.total).toBeGreaterThan(0);
      for (const value of unknown.values) expect(JSON.parse(value)).toEqual(NO_STATE);
      expect(unknown).toMatchObject({ filteredStatus: 200, filteredBody: { data: [], pagination: { total: 0 } }, targetStatus: 200, target: { eligibleIds: [], eligibleCount: 0 } });
      for (const [reason, id] of Object.entries(ids)) expect(await answer(actor, id), reason).toEqual(unknown);
    }
  });
});

describe('POST /devices/query/targets: group-admit and group-dismiss', () => {
  const memberOf = (groupId: string) => ({ operator: 'AND', conditions: [{ field: 'groupId', operator: 'equals', value: groupId }] });

  it('resolves the devices each decision applies to, at the group revision, naming the rule\'s device-reported fields', async () => {
    const s = await seedOrgReview();
    const reviewer = await orgActor(f.p1.id, f.p1.orgA);
    const all = stateIs(...GROUP_ADMISSION_STATES);
    const admit = await resolve(reviewer, { query: listQuery({ include: include(s.g.id), filter: all }), action: 'group-admit' });
    expect(admit).toMatchObject({
      eligibleCount: 6, maxTargets: MAX_GROUP_ADMISSION_DEVICE_IDS, overCap: false, blockReason: null,
      skipped: { admissionState: 4 }, groupRevision: s.g.revision, deviceReportedFields: ['hostname'],
    });
    expect(admit.eligibleIds.sort()).toEqual([s.rule, s.pinMatch, s.pinNoMatch, s.handNoMatch, s.dismissed, s.dismissedGone].sort());
    // The exact devices, with what a person checks a proposal by.
    expect(admit.reviewDevices!.map((row) => row.id).sort()).toEqual([...admit.eligibleIds].sort());
    expect(Object.fromEntries(admit.reviewDevices!.map((row) => [row.name, row.state]))).toEqual({
      'kiosk-rule': 'proposed', 'kiosk-pinned': 'proposed', 'office-pinned': 'pinned_unmatched', 'office-hand': 'pinned_unmatched',
      'kiosk-dismissed': 'dismissed', 'office-dismissed-gone': 'dismissed',
    });
    const stored = await getTestDb().execute<{ id: string; org_name: string; site_name: string; enrolled_at: string }>(sql`
      SELECT d.id::text, o.name AS org_name, s.name AS site_name,
             to_char(d.enrolled_at, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS enrolled_at
        FROM devices d JOIN organizations o ON o.id = d.org_id JOIN sites s ON s.id = d.site_id
       WHERE d.id = ANY(${sql.param(admit.eligibleIds)}::uuid[])
    `) as unknown as Array<{ id: string; org_name: string; site_name: string; enrolled_at: string }>;
    const byId = new Map(stored.map((row) => [row.id, row]));
    for (const row of admit.reviewDevices!) {
      const db = byId.get(row.id)!;
      expect(row).toMatchObject({ orgName: db.org_name, siteName: db.site_name, enrolledAt: db.enrolled_at });
      expect(new Date(row.enrolledAt!).toISOString()).toBe(row.enrolledAt);
    }
    // By organization, then name.
    const names = admit.reviewDevices!.map((row) => row.name);
    expect(names).toEqual([...names].sort((a, b) => a.localeCompare(b)));
    const dismiss = await resolve(reviewer, {
      query: listQuery({ include: include(s.g.id), filter: memberOf(s.g.id) }), excluded: [`agent:${s.rule}`], action: 'group-dismiss',
    });
    expect(dismiss.eligibleIds.sort()).toEqual([s.pinMatch, s.pinNoMatch, s.handNoMatch].sort());
    expect(dismiss.skipped).toEqual({ excluded: 1, admissionState: 3 });

    const res = await targets(reviewer, { query: listQuery({ include: include(s.g.id), filter: all }), countOnly: true, actions: ['group-admit', 'group-dismiss', 'run-script'] });
    expect(await res.json()).toEqual({ counts: {
      'group-admit': { eligible: 6, overCap: false, blockReason: null },
      'group-dismiss': { eligible: 4, overCap: false, blockReason: null },
      'run-script': { eligible: 10, overCap: false, blockReason: null },
    } });
  });

  it('needs the admission projection, and adds no revision to another action', async () => {
    const s = await seedOrgReview();
    const reviewer = await orgActor(f.p1.id, f.p1.orgA);
    for (const body of [{ action: 'group-admit' }, { countOnly: true, actions: ['group-dismiss'] }]) {
      const res = await targets(reviewer, { query: listQuery({ filter: memberOf(s.g.id) }), ...body });
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ code: 'INVALID_LIST_QUERY' });
    }
    const script = await resolve(reviewer, { query: listQuery({ include: include(s.g.id) }), action: 'run-script' });
    expect(script).not.toHaveProperty('groupRevision');
    expect(script).not.toHaveProperty('reviewDevices');
  });

  it('over the decision route\'s cap: no ids', async () => {
    const { orgA, siteA1 } = f.p1;
    const g = await group({ orgId: orgA });
    const ids = await insertDevices(Array.from({ length: MAX_GROUP_ADMISSION_DEVICE_IDS + 1 }, (_, i) => ({ orgId: orgA, siteId: siteA1, hostname: `kiosk-${i}` })));
    await getTestDb().execute(sql`
      INSERT INTO device_group_memberships (device_id, group_id, org_id, added_by)
      SELECT id, ${g.id}::uuid, ${orgA}::uuid, 'dynamic_rule' FROM devices WHERE org_id = ${orgA}::uuid
    `);
    const reviewer = await orgActor(f.p1.id, orgA);
    const query = listQuery({ include: include(g.id), filter: stateIs('proposed') });
    expect(await resolve(reviewer, { query, action: 'group-admit' })).toMatchObject({
      eligibleIds: [], reviewDevices: [], eligibleCount: MAX_GROUP_ADMISSION_DEVICE_IDS + 1, overCap: true,
    });
    const atCap = await resolve(reviewer, { query, excluded: [`agent:${ids[0]}`], action: 'group-admit' });
    expect(atCap).toMatchObject({ overCap: false, eligibleCount: MAX_GROUP_ADMISSION_DEVICE_IDS });
    const res = await call(reviewer, 'POST', `/groups/${g.id}/admissions`, { action: 'admit', deviceIds: atCap.eligibleIds, groupRevision: atCap.groupRevision });
    expect(res.status).toBe(200);
    expect((await list(reviewer, { include: include(g.id), filter: stateIs('admitted') })).total).toBe(MAX_GROUP_ADMISSION_DEVICE_IDS);
  });

  it('a partner-wide group: a full-access operator decides the resolved set of several organizations', async () => {
    const s = await seedPartnerReview();
    const full = await partnerActor(f.p1.id);
    const query = listQuery({ include: include(s.g.id), filter: stateIs('proposed') });
    const resolution = await resolve(full, { query, action: 'group-admit' });
    expect(resolution.eligibleIds.sort()).toEqual([s.a2, s.b1].sort());
    const res = await call(full, 'POST', `/groups/${s.g.id}/admissions`, { action: 'admit', deviceIds: resolution.eligibleIds, groupRevision: resolution.groupRevision });
    expect(res.status).toBe(200);
    expect((await list(full, { include: include(s.g.id), filter: stateIs('admitted') })).ids).toEqual([s.a1, s.a2, s.b1].sort());
  });

  it('the decision stays with the admissions route: selected organizations, no execute, no write and no MFA are refused there', async () => {
    const s = await seedPartnerReview();
    const o = await seedOrgReview();
    const refusal = async (actor: Actor, groupId: string) => {
      const resolution = await resolve(actor, { query: listQuery({ include: include(groupId), filter: stateIs('proposed') }), action: 'group-admit' });
      const res = await call(actor, 'POST', `/groups/${groupId}/admissions`, { action: 'admit', deviceIds: resolution.eligibleIds, groupRevision: resolution.groupRevision });
      return { ids: resolution.eligibleIds.sort(), status: res.status, body: await res.json().catch(() => null) as { code?: string } | null };
    };
    expect(await refusal(await partnerActor(f.p1.id, { orgIds: [f.p1.orgA] }), s.g.id)).toMatchObject({ ids: [s.a2], status: 403 });
    const proposed = [o.rule, o.pinMatch].sort();
    expect(await refusal(await orgActor(f.p1.id, f.p1.orgA, { perms: [READ, WRITE] }), o.g.id)).toMatchObject({ ids: proposed, status: 403 });
    expect(await refusal(await orgActor(f.p1.id, f.p1.orgA, { perms: [READ, EXECUTE] }), o.g.id)).toMatchObject({ ids: proposed, status: 403 });
    expect(await refusal(await orgActor(f.p1.id, f.p1.orgA, { mfa: false }), o.g.id)).toMatchObject({ ids: proposed, status: 403, body: { code: 'MFA_REQUIRED' } });
    const [{ n }] = await getTestDb().execute<{ n: number }>(sql`SELECT count(*)::int AS n FROM device_group_admissions WHERE decided_by IS NOT NULL`) as unknown as [{ n: number }];
    expect(n).toBe(0);
  });

  it('a rule saved after the resolution refuses the decision', async () => {
    const s = await seedOrgReview();
    const reviewer = await orgActor(f.p1.id, f.p1.orgA);
    const resolution = await resolve(reviewer, { query: listQuery({ include: include(s.g.id), filter: stateIs('proposed') }), action: 'group-admit' });
    await getTestDb().execute(sql`UPDATE device_groups SET filter_revision = filter_revision + 1 WHERE id = ${s.g.id}::uuid`);
    const res = await call(reviewer, 'POST', `/groups/${s.g.id}/admissions`, { action: 'admit', deviceIds: resolution.eligibleIds, groupRevision: resolution.groupRevision });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: 'GROUP_REVISION_CHANGED' });
    const after = await resolve(reviewer, { query: listQuery({ include: include(s.g.id), filter: stateIs('proposed') }), action: 'group-admit' });
    expect(after.groupRevision).toBe(resolution.groupRevision! + 1);
  });

  it('exports the devices of one state', async () => {
    const s = await seedOrgReview();
    const reviewer = await orgActor(f.p1.id, f.p1.orgA);
    const res = await call(reviewer, 'POST', '/devices/query/export', { query: listQuery({ include: include(s.g.id), filter: stateIs('removal_proposed') }), columns: ['hostname'] });
    expect(res.status).toBe(200);
    expect((await res.text()).split('\n').slice(1).sort()).toEqual(['"office-admitted-pinned"', '"office-gone"']);
  });
});

describe('GET /groups/:id/admissions: counts per organization', () => {
  it('a partner-wide group counts each organization the caller can see; an organization group has none', async () => {
    const s = await seedPartnerReview();
    const full = await reviewList(await partnerActor(f.p1.id), s.g.id, 'limit=1');
    const zero = { admitted: 0, proposed: 0, removalProposed: 0, dismissed: 0, pinnedUnmatched: 0 };
    const byOrg = Object.fromEntries((full.orgCounts ?? []).map((row) => [row.orgId, row]));
    expect(Object.keys(byOrg).sort()).toEqual([f.p1.orgA, f.p1.orgB].sort());
    expect(byOrg[f.p1.orgA]).toEqual({ orgId: f.p1.orgA, orgName: expect.any(String), counts: { ...zero, admitted: 1, proposed: 1 } });
    expect(byOrg[f.p1.orgB]!.counts).toEqual({ ...zero, proposed: 1, pinnedUnmatched: 1, removalProposed: 1 });
    const names = (full.orgCounts ?? []).map((row) => row.orgName);
    expect(names.every((name) => name.length > 0)).toBe(true);
    const selected = await reviewList(await partnerActor(f.p1.id, { orgIds: [f.p1.orgA] }), s.g.id, 'limit=1');
    expect(selected.orgCounts?.map((row) => row.orgId)).toEqual([f.p1.orgA]);
    const o = await seedOrgReview();
    expect(await reviewList(await orgActor(f.p1.id, f.p1.orgA), o.g.id, 'limit=1')).not.toHaveProperty('orgCounts');
  });
});
