/**
 * `GET /devices/:id/groups` (#14588) against real Postgres as `breeze_app`,
 * through the real auth middleware and request RLS context:
 *
 *  - a device's admission state is one answer on this route, in the group's
 *    review list (`GET /groups/:id/admissions`) and in the Devices list's
 *    `admission` projection;
 *  - `jobs` is what `executionGroupsForDevice` says for a job aimed at the group;
 *  - which groups each kind of viewer gets, and what it is told about them.
 *
 * Run:
 *   pnpm test-stack up
 *   npx vitest run --config vitest.integration.config.ts src/__tests__/integration/deviceGroupStanding.integration.test.ts
 */
import './setup';
import { randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { sql } from 'drizzle-orm';
import type { DeviceGroupStanding, GroupAdmissionState } from '@breeze/shared';

const { slowRules, partnerGroupReads } = vi.hoisted(() => ({ slowRules: { on: false }, partnerGroupReads: vi.fn() }));
// A rule that runs into the filter time limit: Postgres cancels a real
// statement in the request's transaction, through the engine's own limit.
vi.mock('../../services/filterEngine', async (original) => {
  const actual = await original<typeof import('../../services/filterEngine')>();
  const evaluateFilter: typeof actual.evaluateFilter = (filter, options) => slowRules.on
    ? actual.withFilterStatementTimeout(async (tx) => { await tx.execute(sql`SELECT pg_sleep(5)`); throw new Error('the limit did not apply'); }, { timeoutMs: 50 })
    : actual.evaluateFilter(filter, options);
  return { ...actual, evaluateFilter };
});
vi.mock('../../services/deviceGroupOwnership', async (original) => {
  const actual = await original<typeof import('../../services/deviceGroupOwnership')>();
  const readPartnerGroupsForOrgSession: typeof actual.readPartnerGroupsForOrgSession = (...args) => {
    partnerGroupReads(...args);
    return actual.readPartnerGroupsForOrgSession(...args);
  };
  return { ...actual, readPartnerGroupsForOrgSession };
});

import { withSystemDbAccessContext } from '../../db';
import { deviceRoutes } from '../../routes/devices';
import { groupRoutes } from '../../routes/groups';
import { executionGroupsForDevice } from '../../services/executionGroupMembers';
import { isReviewableGroup } from '../../services/groupAdmissions';
import {
  HOST_RULE, OS_RULE, READ,
  decided, group, member, orgActor, partnerActor, seedOrgReview, seedPartnerReview, type Actor,
} from './deviceGroupReview.fixtures';
import { insertDevices, listQuery, seedTwoPartners, type TwoPartners } from './deviceListQuery.fixtures';
import { getTestDb } from './setup';

const app = new Hono().route('/devices', deviceRoutes).route('/groups', groupRoutes);

const call = (actor: Actor, method: 'GET' | 'POST', path: string, body?: unknown) => app.request(path, {
  method,
  headers: { Authorization: `Bearer ${actor.token}`, 'Content-Type': 'application/json' },
  body: body === undefined ? undefined : JSON.stringify(body),
});

interface Standings { data: DeviceGroupStanding[]; siteLimited: boolean }

async function json<T>(res: Response): Promise<T> {
  if (res.status !== 200) throw new Error(`expected 200, got ${res.status}: ${await res.text()}`);
  return res.json() as Promise<T>;
}
const standings = async (actor: Actor, deviceId: string) => json<Standings>(await call(actor, 'GET', `/devices/${deviceId}/groups`));
const standingIn = async (actor: Actor, deviceId: string, groupId: string) =>
  (await standings(actor, deviceId)).data.find((row) => row.id === groupId);

/** Each device's state in the review list, and in the Devices list's projection. */
async function statesElsewhere(actor: Actor, groupId: string) {
  const review = await json<{ data: Array<{ id: string; admission: { state: GroupAdmissionState } }> }>(
    await call(actor, 'GET', `/groups/${groupId}/admissions?limit=200`));
  const list = await json<{ data: Array<{ id: string; projections: { admission: { state: GroupAdmissionState | null } } }> }>(
    await call(actor, 'POST', '/devices/query', listQuery({ include: [{ name: 'admission', args: { groupId } }] })));
  return {
    review: new Map(review.data.map((row) => [row.id, row.admission.state])),
    projection: new Map(list.data.map((row) => [row.id, row.projections.admission.state])),
  };
}

/** What a job aimed at the group does with the device, by the reader jobs use. */
async function jobsByReader(deviceId: string, groupId: string): Promise<string | null> {
  const read = await withSystemDbAccessContext(() => executionGroupsForDevice(deviceId, { scope: 'group', candidateGroupIds: [groupId] }));
  if (read.executionGroupIds.includes(groupId)) return 'run';
  if (read.notAdmittedGroupIds.includes(groupId)) return 'not_admitted';
  return read.refusedGroups.some((refused) => refused.id === groupId) ? 'refused' : null;
}

async function staticGroup(owner: { orgId: string } | { partnerId: string }, opts: { siteId?: string } = {}): Promise<string> {
  const [row] = await getTestDb().execute<{ id: string }>(sql`
    INSERT INTO device_groups (org_id, partner_id, site_id, name, type)
    VALUES (${'orgId' in owner ? owner.orgId : null}::uuid, ${'partnerId' in owner ? owner.partnerId : null}::uuid,
            ${opts.siteId ?? null}::uuid, ${`static-${randomUUID().slice(0, 8)}`}, 'static')
    RETURNING id
  `);
  return row!.id;
}

const ordinaryGroup = (owner: { orgId: string } | { partnerId: string }) => group(owner, OS_RULE, { fields: ['osType'] });

let f: TwoPartners;
beforeEach(async () => {
  slowRules.on = false;
  partnerGroupReads.mockClear();
  f = await seedTwoPartners();
});

async function oneDevice(overrides: { hostname?: string; siteId?: string; status?: 'decommissioned' } = {}): Promise<string> {
  const [id] = await insertDevices([{ orgId: f.p1.orgA, siteId: f.p1.siteA1, hostname: 'kiosk-one', ...overrides }]);
  return id!;
}

describe('GET /devices/:id/groups: one answer everywhere', () => {
  it('an organization group: every state is the review list\'s, the projection\'s, and jobs is the job reader\'s', async () => {
    const s = await seedOrgReview(f);
    const reviewer = await orgActor(f.p1.id, f.p1.orgA);
    const { review, projection } = await statesElsewhere(reviewer, s.g.id);
    const expected: Array<[string, GroupAdmissionState, DeviceGroupStanding['jobs']]> = [
      [s.rule, 'proposed', 'not_admitted'],
      [s.pinMatch, 'proposed', 'not_admitted'],
      [s.pinNoMatch, 'pinned_unmatched', 'not_admitted'],
      [s.handNoMatch, 'pinned_unmatched', 'not_admitted'],
      [s.admitted, 'admitted', 'run'],
      // No membership: the rule dropped the device, and a person kept it or has not decided.
      [s.admittedKept, 'admitted', 'run'],
      [s.admittedGone, 'removal_proposed', 'run'],
      [s.admittedPinNoMatch, 'removal_proposed', 'run'],
      [s.dismissed, 'dismissed', 'not_admitted'],
    ];
    for (const [deviceId, state, jobs] of expected) {
      const row = await standingIn(reviewer, deviceId, s.g.id);
      expect(row, state).toEqual({ id: s.g.id, name: expect.stringMatching(/^review-/), type: 'dynamic', ownerScope: 'organization', jobs, admissionState: state });
      expect([review.get(deviceId), projection.get(deviceId)], state).toEqual([state, state]);
      expect(await jobsByReader(deviceId, s.g.id), state).toBe(jobs);
    }
    expect((await standings(reviewer, s.outside)).data).toEqual([]);
  });

  it('a partner-wide group: the same for a full-access and a selected-organization partner user', async () => {
    const s = await seedPartnerReview(f);
    const full = await partnerActor(f.p1.id);
    const elsewhere = await statesElsewhere(full, s.g.id);
    for (const [deviceId, state, jobs] of [
      [s.a1, 'admitted', 'run'], [s.a2, 'proposed', 'not_admitted'], [s.b1, 'proposed', 'not_admitted'],
      [s.bPinned, 'pinned_unmatched', 'not_admitted'], [s.bGone, 'removal_proposed', 'run'],
    ] as const) {
      expect(await standingIn(full, deviceId, s.g.id), state).toMatchObject({ ownerScope: 'partner', jobs, admissionState: state });
      expect([elsewhere.review.get(deviceId), elsewhere.projection.get(deviceId)], state).toEqual([state, state]);
      expect(await jobsByReader(deviceId, s.g.id), state).toBe(jobs);
    }
    const selected = await partnerActor(f.p1.id, { orgIds: [f.p1.orgA] });
    expect(await standingIn(selected, s.a2, s.g.id)).toMatchObject({ jobs: 'not_admitted', admissionState: 'proposed' });
    expect((await call(selected, 'GET', `/devices/${s.b1}/groups`)).status).toBe(404);
  });

  it('a site group matches a pinned device of another site against no rule, as the review list does', async () => {
    const { orgA, siteA1, siteA2 } = f.p1;
    const g = await group({ orgId: orgA }, HOST_RULE, { siteId: siteA1 });
    const here = await oneDevice({ hostname: 'kiosk-here' });
    const elsewhere = await oneDevice({ hostname: 'kiosk-elsewhere', siteId: siteA2 });
    await member(g.id, here, orgA, 'pinned');
    await member(g.id, elsewhere, orgA, 'pinned');
    const reviewer = await orgActor(f.p1.id, orgA);
    const { review, projection } = await statesElsewhere(reviewer, g.id);
    expect((await standingIn(reviewer, here, g.id))!.admissionState).toBe('proposed');
    expect((await standingIn(reviewer, elsewhere, g.id))!.admissionState).toBe('pinned_unmatched');
    for (const states of [review, projection]) expect([states.get(here), states.get(elsewhere)]).toEqual(['proposed', 'pinned_unmatched']);
  });

  it('a stored rule with a value its field cannot take matches nothing, as in the projection, and the other groups still answer', async () => {
    const { orgA } = f.p1;
    const unreadable = await group({ orgId: orgA }, {
      operator: 'OR', conditions: [...HOST_RULE.conditions, { field: 'siteId', operator: 'equals', value: '' }],
    }, { fields: ['hostname', 'siteId'] });
    const other = await staticGroup({ orgId: orgA });
    const deviceId = await oneDevice();
    await member(unreadable.id, deviceId, orgA, 'pinned');
    await member(other, deviceId, orgA, 'manual');
    const reviewer = await orgActor(f.p1.id, orgA);
    const { data } = await standings(reviewer, deviceId);
    expect(Object.fromEntries(data.map((row) => [row.id, [row.jobs, row.admissionState]]))).toEqual({
      [unreadable.id]: ['not_admitted', 'pinned_unmatched'], [other]: ['run', null],
    });
    const list = await json<{ data: Array<{ id: string; projections: { admission: { state: string | null } } }> }>(
      await call(reviewer, 'POST', '/devices/query', listQuery({ include: [{ name: 'admission', args: { groupId: unreadable.id } }] })));
    expect(list.data.find((row) => row.id === deviceId)!.projections.admission.state).toBe('pinned_unmatched');
  });

  it('a rule that runs into the time limit leaves its own group without a state, and the other groups still answer', async () => {
    const { orgA } = f.p1;
    const [waiting, admitted, quick] = [await group({ orgId: orgA }), await group({ orgId: orgA }), await group({ orgId: orgA })];
    const other = await staticGroup({ orgId: orgA });
    const deviceId = await oneDevice();
    // Only a pinned or hand-added member's rule is evaluated here.
    await member(waiting.id, deviceId, orgA, 'pinned');
    await member(admitted.id, deviceId, orgA, 'pinned');
    await decided(admitted.id, deviceId, orgA, 'admitted');
    await member(quick.id, deviceId, orgA);
    await member(other, deviceId, orgA, 'manual');
    const reviewer = await orgActor(f.p1.id, orgA);
    slowRules.on = true;
    const { data } = await standings(reviewer, deviceId);
    expect(Object.fromEntries(data.map((row) => [row.id, [row.jobs, row.admissionState]]))).toEqual({
      [waiting.id]: ['not_admitted', null], [admitted.id]: ['run', null], [quick.id]: ['not_admitted', 'proposed'], [other]: ['run', null],
    });
  });

  it('a group reviewed only because it references a reviewed group has a state', async () => {
    const { orgA } = f.p1;
    const inner = await group({ orgId: orgA });
    const outer = await group({ orgId: orgA }, { operator: 'AND', conditions: [{ field: 'groupId', operator: 'in', value: [inner.id] }] }, { fields: ['groupId'] });
    const deviceId = await oneDevice();
    await member(inner.id, deviceId, orgA);
    await member(outer.id, deviceId, orgA);
    const reviewer = await orgActor(f.p1.id, orgA);
    expect(await standingIn(reviewer, deviceId, outer.id)).toMatchObject({ jobs: 'not_admitted', admissionState: 'proposed' });
    expect((await statesElsewhere(reviewer, outer.id)).review.get(deviceId)).toBe('proposed');
  });
});

describe('GET /devices/:id/groups: groups people do not review', () => {
  it('a static and an ordinary dynamic group run, with no state; a refused group says refused', async () => {
    const { orgA } = f.p1;
    const deviceId = await oneDevice();
    const picked = await staticGroup({ orgId: orgA });
    const ordinary = await ordinaryGroup({ orgId: orgA });
    // A static group holding a member its definition does not explain is refused as a job target.
    const refused = await staticGroup({ orgId: orgA });
    await member(picked, deviceId, orgA, 'manual');
    await member(ordinary.id, deviceId, orgA);
    await member(refused, deviceId, orgA, 'rule');
    const viewer = await orgActor(f.p1.id, orgA, { perms: [READ] });
    const { data, siteLimited } = await standings(viewer, deviceId);
    expect(siteLimited).toBe(false);
    expect(Object.fromEntries(data.map((row) => [row.id, [row.type, row.jobs, row.admissionState]]))).toEqual({
      [picked]: ['static', 'run', null], [ordinary.id]: ['dynamic', 'run', null], [refused]: ['static', 'refused', null],
    });
    for (const row of data) expect(await jobsByReader(deviceId, row.id)).toBe(row.jobs);
  });

  it('a dismissed device the group no longer holds is not listed', async () => {
    const s = await seedOrgReview(f);
    const reviewer = await orgActor(f.p1.id, f.p1.orgA);
    expect((await statesElsewhere(reviewer, s.g.id)).review.get(s.dismissedGone)).toBe('dismissed');
    expect(await standings(reviewer, s.dismissedGone)).toEqual({ data: [], siteLimited: false });
  });

  it('a leftover decision in a group no longer reviewed: listed with no state while the group holds the device, else not listed', async () => {
    const { orgA } = f.p1;
    const g = await ordinaryGroup({ orgId: orgA });
    const held = await oneDevice();
    const gone = await oneDevice({ hostname: 'kiosk-two' });
    await member(g.id, held, orgA);
    await decided(g.id, held, orgA, 'dismissed');
    await decided(g.id, gone, orgA, 'admitted');
    const reviewer = await orgActor(f.p1.id, orgA);
    expect(await standingIn(reviewer, held, g.id)).toMatchObject({ jobs: 'run', admissionState: null });
    expect((await standings(reviewer, gone)).data).toEqual([]);
  });

  it('a partner-wide group that left review and is still being evaluated: not admitted, no state', async () => {
    const { id: partnerId, orgA } = f.p1;
    // As a confirmed exit leaves it: the new rule settled, the old rule's field still stored.
    const g = await group({ partnerId }, OS_RULE, { fields: ['hostname', 'osType'] });
    await getTestDb().execute(sql`UPDATE device_groups SET review_settled_revision = filter_revision WHERE id = ${g.id}::uuid`);
    const deviceId = await oneDevice();
    await member(g.id, deviceId, orgA);
    expect(await withSystemDbAccessContext(() => isReviewableGroup(g.id))).toBe(false);
    expect(await standingIn(await partnerActor(partnerId), deviceId, g.id)).toMatchObject({ jobs: 'not_admitted', admissionState: null });
  });

  it('a removed device has no groups, whatever memberships remain', async () => {
    const { orgA } = f.p1;
    const deviceId = await oneDevice({ status: 'decommissioned' });
    const picked = await staticGroup({ orgId: orgA });
    const reviewed = await group({ orgId: orgA });
    await member(picked, deviceId, orgA, 'manual');
    await member(reviewed.id, deviceId, orgA, 'pinned');
    expect(await standings(await orgActor(f.p1.id, orgA), deviceId)).toEqual({ data: [], siteLimited: false });
  });
});

describe('GET /devices/:id/groups: who sees which group', () => {
  it('an organization user gets every partner-wide group that holds the device, named only', async () => {
    const { id: partnerId, orgA } = f.p1;
    const s = await seedPartnerReview(f);
    const ordinary = await ordinaryGroup({ partnerId });
    const admissionOnly = await group({ partnerId });
    const own = await staticGroup({ orgId: orgA });
    await member(ordinary.id, s.a2, orgA);
    await member(own, s.a2, orgA, 'manual');
    await decided(admissionOnly.id, s.a2, orgA, 'admitted');

    const { data } = await standings(await orgActor(partnerId, orgA), s.a2);
    const named = { type: 'dynamic', ownerScope: 'partner', jobs: null, admissionState: null };
    expect(data.find((row) => row.id === s.g.id)).toEqual({ id: s.g.id, name: expect.any(String), ...named });
    expect(data.find((row) => row.id === ordinary.id)).toEqual({ id: ordinary.id, name: expect.any(String), ...named });
    expect(data.map((row) => row.id).sort()).toEqual([s.g.id, ordinary.id, own].sort());
    // The partner's operator is told about all of them, the admission without a membership included.
    const partner = await standings(await partnerActor(partnerId), s.a2);
    expect(partner.data.map((row) => row.id).sort()).toEqual([s.g.id, ordinary.id, own, admissionOnly.id].sort());
    expect(partner.data.find((row) => row.id === admissionOnly.id)).toMatchObject({ jobs: 'run', admissionState: 'removal_proposed' });
  });

  it('another organization\'s group is never named, even when a membership row points to it', async () => {
    const { id: partnerId, orgA, orgB } = f.p1;
    const deviceId = await oneDevice();
    const mine = await staticGroup({ orgId: orgA });
    const sibling = await staticGroup({ orgId: orgB });
    const foreign = await staticGroup({ orgId: f.p2.orgC });
    const foreignWide = await staticGroup({ partnerId: f.p2.id });
    await member(mine, deviceId, orgA, 'manual');
    // The owner trigger refuses such rows; written with it off, they make each group a candidate.
    await getTestDb().transaction(async (tx) => {
      await tx.execute(sql`SET LOCAL session_replication_role = replica`);
      for (const id of [sibling, foreign, foreignWide]) {
        await tx.execute(sql`INSERT INTO device_group_memberships (device_id, group_id, org_id, added_by) VALUES (${deviceId}::uuid, ${id}::uuid, ${orgA}::uuid, 'manual')`);
      }
    });
    const seenBy = async (actor: Actor) => (await standings(actor, deviceId)).data.map((row) => row.id).sort();
    expect(await seenBy(await orgActor(partnerId, orgA))).toEqual([mine]);
    expect(await seenBy(await partnerActor(partnerId, { orgIds: [orgA] }))).toEqual([mine]);
    // The rows do reach a viewer of both organizations, so the lists above are the viewer's limits.
    expect(await seenBy(await partnerActor(partnerId))).toEqual([mine, sibling].sort());
    // One read of the groups decides; nothing is looked up for the ones it does not return.
    expect(partnerGroupReads).not.toHaveBeenCalled();
  });

  it('another tenant\'s device is not found', async () => {
    const { orgA, orgB } = f.p1;
    const deviceId = await oneDevice();
    const viewer = await orgActor(f.p1.id, orgA);
    for (const actor of [await orgActor(f.p1.id, orgB), await partnerActor(f.p2.id), await orgActor(f.p2.id, f.p2.orgC)]) {
      const res = await call(actor, 'GET', `/devices/${deviceId}/groups`);
      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({ error: 'Device not found' });
    }
    expect((await call(viewer, 'GET', `/devices/${randomUUID()}/groups`)).status).toBe(404);
  });

  it('a viewer limited to sites gets the groups of those sites, and siteLimited says so either way', async () => {
    const { id: partnerId, orgA, siteA1, siteA2 } = f.p1;
    const deviceId = await oneDevice();
    const bare = await oneDevice({ hostname: 'kiosk-bare' });
    const far = await oneDevice({ hostname: 'kiosk-far', siteId: siteA2 });
    const siteGroup = await group({ orgId: orgA }, HOST_RULE, { siteId: siteA1 });
    const otherSite = await staticGroup({ orgId: orgA }, { siteId: siteA2 });
    const orgWide = await staticGroup({ orgId: orgA });
    const partnerWide = await staticGroup({ partnerId });
    await member(siteGroup.id, deviceId, orgA);
    for (const id of [otherSite, orgWide, partnerWide]) await member(id, deviceId, orgA, 'manual');
    const limited = await orgActor(partnerId, orgA, { siteIds: [siteA1] });
    const read = await standings(limited, deviceId);
    expect(read.siteLimited).toBe(true);
    expect(read.data.map((row) => [row.id, row.jobs, row.admissionState])).toEqual([[siteGroup.id, 'not_admitted', 'proposed']]);
    expect(await standings(limited, bare)).toEqual({ data: [], siteLimited: true });
    expect((await call(limited, 'GET', `/devices/${far}/groups`)).status).toBe(403);
    // The same device for a user with every site.
    expect((await standings(await orgActor(partnerId, orgA), deviceId)).data).toHaveLength(4);
  });

  it('needs devices:read', async () => {
    const deviceId = await oneDevice();
    const viewer = await orgActor(f.p1.id, f.p1.orgA, { perms: [{ resource: 'alerts', action: 'read' }] });
    expect((await call(viewer, 'GET', `/devices/${deviceId}/groups`)).status).toBe(403);
  });
});
