/**
 * A partner-wide group's rule change that takes it out of review is decided
 * inside the save, by the same gate as an organization group (#13824 C7),
 * against real Postgres as `breeze_app`.
 *
 * The save stores the union of the old and new rules' fields (members keep
 * coming from the old rule until the queued evaluation reaches their
 * organization), so the group reads as reviewed until that evaluation
 * finalizes. The save therefore judges the group by its new rule alone: an
 * exit needs the revision-bound confirmation and a signed-in person, writes
 * `device_group.review.left` and ends the group's admissions. Between that
 * save and the finalize the group is reviewed with no admitted device and
 * takes no admission (it takes admissions by the state the save settled), so
 * it runs on nobody. The finalize narrows the field list only to a rule revision
 * whose review state a save settled; anything else keeps the union.
 */
import './setup';

import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq, sql } from 'drizzle-orm';

import { db, withDbAccessContext, withSystemDbAccessContext } from '../../db';
import { deviceGroups } from '../../db/schema';
import { buildDbAccessContext, type AuthContext } from '../../middleware/auth';
import { updatePartnerDeviceGroup } from '../../services/deviceGroupSave';
import { processPartnerGroupEvaluation } from '../../jobs/partnerGroupEvaluationJobs';
import * as evaluation from '../../services/partnerGroupEvaluation';
import { requestLikeFromSnapshot } from '../../services/auditEvents';
import { executionGroupsForDevices, groupExecutionKinds, readExecutionGroupMembers, __setReviewedGroupsExecuteForTest } from '../../services/executionGroupMembers';
import { closeRedis } from '../../services/redis';
import { isReviewableGroup } from '../../services/groupAdmissions';
import type { ReviewChangeOptions } from '../../services/deviceGroupReviewChange';
import type { FilterConditionGroup } from '../../services/filterEngine';
import { createUser } from './db-utils';
import { fixture, hostnameFilter } from './partnerDeviceGroupEvaluation.helpers';
import { getTestDb } from './setup';

const OS_RULE: FilterConditionGroup = { operator: 'AND', conditions: [{ field: 'osType', operator: 'equals', value: 'linux' }] };
const ARCH_RULE: FilterConditionGroup = { operator: 'AND', conditions: [{ field: 'architecture', operator: 'equals', value: 'amd64' }] };
const OTHER_HOST_RULE: FilterConditionGroup = { operator: 'AND', conditions: [{ field: 'hostname', operator: 'contains', value: 'partner' }] };

type Fixture = Awaited<ReturnType<typeof fixture>> & { userId: string; email: string };
type Change = { groupId: string; direction: 'enter' | 'exit'; revision: number };

beforeEach(() => __setReviewedGroupsExecuteForTest(true));
afterEach(() => {
  __setReviewedGroupsExecuteForTest(null);
  vi.restoreAllMocks();
});
afterAll(() => closeRedis());

async function setup(filter: FilterConditionGroup = hostnameFilter): Promise<Fixture> {
  const f = await fixture(filter);
  const user = await createUser({ partnerId: f.partnerId, orgId: f.a.orgId, name: 'Partner saver' });
  // Members come from a complete evaluation, as in production.
  expect(await evaluate(f.group.id)).toMatchObject({ status: 'finalized', failedOrgs: 0 });
  return { ...f, userId: user.id, email: user.email };
}

async function admitBoth(f: Fixture) {
  for (const { orgId, deviceId } of [f.a, f.b]) {
    await getTestDb().execute(sql`
      INSERT INTO device_group_admissions (group_id, device_id, org_id, state, group_revision)
      VALUES (${f.group.id}::uuid, ${deviceId}::uuid, ${orgId}::uuid, 'admitted', 1)
    `);
  }
}

async function row(groupId: string) {
  const [found] = await withSystemDbAccessContext(() => db.select().from(deviceGroups).where(eq(deviceGroups.id, groupId)));
  return found!;
}

const admissionCount = async (groupId: string) => {
  const [r] = await getTestDb().execute<{ n: number }>(sql`SELECT count(*)::int AS n FROM device_group_admissions WHERE group_id = ${groupId}::uuid`);
  return r!.n;
};

function partnerAuth(f: Fixture): AuthContext {
  return {
    scope: 'partner', partnerId: f.partnerId, partnerOrgAccess: 'all', orgId: null,
    accessibleOrgIds: [f.a.orgId, f.b.orgId],
    user: { id: f.userId, email: f.email, name: 'P', isPlatformAdmin: false },
  } as unknown as AuthContext;
}

function save(f: Fixture, filterConditions: FilterConditionGroup, review?: ReviewChangeOptions) {
  const auth = partnerAuth(f);
  const ctx = buildDbAccessContext({ scope: 'partner', orgId: null, accessibleOrgIds: auth.accessibleOrgIds, partnerId: f.partnerId, userId: f.userId });
  return withDbAccessContext(ctx, async () => updatePartnerDeviceGroup(auth, await row(f.group.id), { filterConditions }, {}, undefined, review));
}

const person = (f: Fixture, confirm: Change[] = []): ReviewChangeOptions => ({
  confirm, interactive: true,
  actor: { userId: f.userId, email: f.email, request: requestLikeFromSnapshot({}), requestId: `req-${randomUUID().slice(0, 8)}` },
});
/** An API key or the assistant: never a person in an interactive session. */
const machine = (confirm: Change[] = []): ReviewChangeOptions => ({ confirm, interactive: false });

function evaluate(groupId: string) {
  return processPartnerGroupEvaluation({
    type: 'partner-group-evaluation', groupId, revision: null, afterOrgId: null,
    failedOrgs: 0, evaluatedOrgs: 0, reason: 'review_exit_test', queuedAt: new Date().toISOString(),
  }, { enqueue: vi.fn().mockResolvedValue(undefined), pageSize: 50 });
}

const kind = async (groupId: string) => (await withSystemDbAccessContext(() => groupExecutionKinds([groupId]))).get(groupId.toLowerCase());
const fields = async (groupId: string) => [...((await row(groupId)).filterFieldsUsed ?? [])].sort();

/** What the group runs on, through the group reader and the per-device reader. */
async function runsOn(f: Fixture) {
  const read = await withSystemDbAccessContext(() => readExecutionGroupMembers([f.group.id]));
  const perDevice = await withSystemDbAccessContext(() => executionGroupsForDevices([f.a.deviceId, f.b.deviceId], { scope: 'group' }));
  return {
    source: read.groups[0]?.source,
    deviceIds: [...(read.groups[0]?.deviceIds ?? [])].sort(),
    perDevice: [f.a.deviceId, f.b.deviceId].filter((id) => perDevice.get(id)?.executionGroupIds.some((g) => g.toLowerCase() === f.group.id.toLowerCase())).sort(),
  };
}

/** The group's review audit actions, once every `expected` one is written (after commit, asynchronously). */
async function auditActions(groupId: string, expected: string[]): Promise<string[]> {
  let actions: string[] = [];
  for (let i = 0; i < 40; i += 1) {
    actions = Array.from(await getTestDb().execute<{ action: string }>(sql`
      SELECT action FROM audit_logs WHERE resource_id = ${groupId}::uuid AND action LIKE 'device_group.%' ORDER BY action
    `)).map((r) => r.action);
    if (expected.every((action) => actions.includes(action))) return actions;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return actions;
}

/** Saves with the confirmation the first answer asks for, as the person. */
async function confirmedExit(f: Fixture, filter: FilterConditionGroup) {
  const first = await save(f, filter, person(f));
  expect(first).toMatchObject({ ok: false, refusal: { status: 409, body: { code: 'GROUP_REVIEW_CHANGE_CONFIRMATION_REQUIRED' } } });
  const changes = (first as unknown as { refusal: { body: { changes: Change[] } } }).refusal.body.changes;
  const saved = await save(f, filter, person(f, changes));
  expect(saved.ok).toBe(true);
}

describe('a partner-wide group leaving review is decided by the save', () => {
  it('without a confirmation: 409 naming the group, nothing written', async () => {
    const f = await setup();
    await admitBoth(f);
    const before = await row(f.group.id);
    const refused = await save(f, OS_RULE, person(f));
    expect(refused).toMatchObject({ ok: false, refusal: { status: 409, body: { code: 'GROUP_REVIEW_CHANGE_CONFIRMATION_REQUIRED' } } });
    const changes = (refused as unknown as { refusal: { body: { changes: Change[] } } }).refusal.body.changes;
    expect(changes).toEqual([expect.objectContaining({ groupId: f.group.id, direction: 'exit', revision: before.filterRevision })]);
    const after = await row(f.group.id);
    expect(after.filterConditions).toEqual(hostnameFilter);
    expect(after.filterRevision).toBe(before.filterRevision);
    expect(await fields(f.group.id)).toEqual(['hostname']);
    expect(await admissionCount(f.group.id)).toBe(2);
  });

  it('a caller that is not a person, with every confirmation: 403 REVIEW_EXIT_REQUIRES_PERSON, nothing written', async () => {
    const f = await setup();
    await admitBoth(f);
    const revision = (await row(f.group.id)).filterRevision;
    const refused = await save(f, OS_RULE, machine([{ groupId: f.group.id, direction: 'exit', revision }]));
    expect(refused).toMatchObject({ ok: false, refusal: { status: 403, body: { code: 'REVIEW_EXIT_REQUIRES_PERSON' } } });
    expect((await row(f.group.id)).filterRevision).toBe(revision);
    expect(await admissionCount(f.group.id)).toBe(2);
  });

  it('confirmed by a person: audited, admissions end, runs on nobody until the evaluation, then on its members', async () => {
    const f = await setup();
    await admitBoth(f);
    expect((await runsOn(f)).deviceIds).toEqual([f.a.deviceId, f.b.deviceId].sort());
    expect(await withSystemDbAccessContext(() => isReviewableGroup(f.group.id))).toBe(true);

    await confirmedExit(f, OS_RULE);
    expect(await admissionCount(f.group.id)).toBe(0);
    const actions = await auditActions(f.group.id, ['device_group.review.left', 'device_group.admission.cleared']);
    expect(actions).toContain('device_group.review.left');
    expect(actions.filter((a) => a === 'device_group.admission.cleared')).toHaveLength(2);

    // Before the evaluation: the union is stored, so the group reads as
    // reviewed, and with no admitted device it runs on nobody.
    expect(await fields(f.group.id)).toEqual(['hostname', 'osType']);
    expect(await kind(f.group.id)).toBe('admissions');
    expect(await runsOn(f)).toEqual({ source: 'admissions', deviceIds: [], perDevice: [] });
    // Nobody can be admitted in the meantime: the group takes admissions by
    // the state its save settled, which is out of review.
    expect(await withSystemDbAccessContext(() => isReviewableGroup(f.group.id))).toBe(false);

    expect(await evaluate(f.group.id)).toMatchObject({ status: 'finalized', failedOrgs: 0 });
    expect(await fields(f.group.id)).toEqual(['osType']);
    expect(await kind(f.group.id)).toBe('members');
    const sorted = [f.a.deviceId, f.b.deviceId].sort();
    expect(await runsOn(f)).toEqual({ source: 'members', deviceIds: sorted, perDevice: sorted });
  });

  it('an evaluation with a failed organization keeps the group on nobody', async () => {
    const f = await setup();
    await admitBoth(f);
    await confirmedExit(f, OS_RULE);
    const evaluateOrg = evaluation.evaluatePartnerGroupForOrg;
    vi.spyOn(evaluation, 'evaluatePartnerGroupForOrg').mockImplementation(async (groupId, orgId, options) => (
      orgId === f.b.orgId
        ? { orgId, ok: false, status: 'failed', added: 0, removed: 0, matched: 0, filterMs: 0, error: 'evaluation failed' }
        : evaluateOrg(groupId, orgId, options)
    ));
    expect(await evaluate(f.group.id)).toMatchObject({ status: 'finalized', failedOrgs: 1 });
    expect(await kind(f.group.id)).toBe('admissions');
    expect((await runsOn(f)).deviceIds).toEqual([]);
  });
});

describe('a second save before the first save\'s evaluation settles against the state the group is heading to', () => {
  it('another rule out of review, by a caller that is not a person: no second exit to confirm', async () => {
    const f = await setup();
    await admitBoth(f);
    await confirmedExit(f, OS_RULE);
    const saved = await save(f, ARCH_RULE, machine());
    expect(saved.ok).toBe(true);
    expect(await kind(f.group.id)).toBe('admissions');
    expect((await runsOn(f)).deviceIds).toEqual([]);

    expect(await evaluate(f.group.id)).toMatchObject({ status: 'finalized', failedOrgs: 0 });
    expect(await fields(f.group.id)).toEqual(['architecture']);
    expect(await kind(f.group.id)).toBe('members');
  });

  it('back into review: the entry needs its confirmation and is audited', async () => {
    const f = await setup();
    await admitBoth(f);
    await confirmedExit(f, OS_RULE);
    const revision = (await row(f.group.id)).filterRevision;
    const refused = await save(f, OTHER_HOST_RULE, machine());
    expect(refused).toMatchObject({ ok: false, refusal: { status: 409, body: { code: 'GROUP_REVIEW_CHANGE_CONFIRMATION_REQUIRED' } } });
    expect((refused as unknown as { refusal: { body: { changes: Change[] } } }).refusal.body.changes)
      .toEqual([expect.objectContaining({ groupId: f.group.id, direction: 'enter', revision })]);

    const saved = await save(f, OTHER_HOST_RULE, machine([{ groupId: f.group.id, direction: 'enter', revision }]));
    expect(saved.ok).toBe(true);
    expect(await auditActions(f.group.id, ['device_group.review.entered'])).toContain('device_group.review.entered');
    expect(await evaluate(f.group.id)).toMatchObject({ status: 'finalized', failedOrgs: 0 });
    expect(await fields(f.group.id)).toEqual(['hostname']);
    expect(await kind(f.group.id)).toBe('admissions');
  });
});

describe('the evaluation never changes review state on its own', () => {
  it('a stored union whose exit no save settled is kept, and logged', async () => {
    const f = await setup(OS_RULE);
    // A rule change no save settled (stored before the review gate existed):
    // the stored list still carries the old rule's device-reported field.
    await getTestDb().execute(sql`
      UPDATE device_groups SET filter_fields_used = '{hostname,osType}'::text[] WHERE id = ${f.group.id}::uuid
    `);
    expect(await kind(f.group.id)).toBe('admissions');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(await evaluate(f.group.id)).toMatchObject({ status: 'finalized', failedOrgs: 0 });
    expect(await fields(f.group.id)).toEqual(['hostname', 'osType']);
    expect(await kind(f.group.id)).toBe('admissions');
    expect(warn.mock.calls.some((call) => String(call[0]).includes(f.group.id))).toBe(true);
  });
});

describe('controls: the answers that do not change', () => {
  it('a rule change into review needs the entry confirmation, which a caller that is not a person may give', async () => {
    const f = await setup(OS_RULE);
    expect(await kind(f.group.id)).toBe('members');
    const revision = (await row(f.group.id)).filterRevision;
    const refused = await save(f, hostnameFilter, machine());
    expect(refused).toMatchObject({ ok: false, refusal: { status: 409, body: { code: 'GROUP_REVIEW_CHANGE_CONFIRMATION_REQUIRED' } } });
    expect((refused as unknown as { refusal: { body: { changes: Change[] } } }).refusal.body.changes)
      .toEqual([expect.objectContaining({ groupId: f.group.id, direction: 'enter', revision })]);
    expect((await save(f, hostnameFilter, machine([{ groupId: f.group.id, direction: 'enter', revision }]))).ok).toBe(true);
    expect(await kind(f.group.id)).toBe('admissions');
    expect((await runsOn(f)).deviceIds).toEqual([]);
  });

  it('a rule change that stays in review needs no confirmation and keeps the admissions', async () => {
    const f = await setup();
    await admitBoth(f);
    expect((await save(f, OTHER_HOST_RULE, machine())).ok).toBe(true);
    expect(await admissionCount(f.group.id)).toBe(2);
    expect(await kind(f.group.id)).toBe('admissions');
  });

  it('a rule change that stays out of review needs no confirmation', async () => {
    const f = await setup(OS_RULE);
    expect((await save(f, ARCH_RULE, machine())).ok).toBe(true);
    expect(await evaluate(f.group.id)).toMatchObject({ status: 'finalized', failedOrgs: 0 });
    expect(await fields(f.group.id)).toEqual(['architecture']);
    expect(await kind(f.group.id)).toBe('members');
  });
});
