/**
 * Org group evaluation state and the creator / description columns, against
 * real Postgres as `breeze_app` (#13184 W1a, contracts C1 and C2).
 *
 *   1. Every create path (REST, legacy `/devices/groups`, the assistant's
 *      `manage_groups`) stores the creator; REST and the assistant store the
 *      description.
 *   2. A save evaluates an org group in its own transaction, so a create or a
 *      PATCH of the rule or the site answers `current`, with the revision it
 *      evaluated stamped. A refused save changes neither the revision nor the
 *      stamp. The groups the save re-evaluates are stamped too.
 *   3. An org group is `pending` only while its evaluated revision is behind
 *      its rule revision. A group with no rule in effect is `current` with no
 *      evaluated time, and so is one whose stored rule cannot be read as a
 *      rule, once its queued evaluation has run.
 */
import './setup';

import { describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { ERROR_CODES } from '@breeze/shared';

import { db, withSystemDbAccessContext } from '../../db';
import { deviceGroups } from '../../db/schema';
import { processOrgGroupEvaluation } from '../../jobs/orgGroupEvaluationJobs';
import {
  HAS_DB, WEB_RULE, WINDOWS_RULE, call, confirmReview, groupRow, memberOf, runTool, setup, unique, type Fixture,
} from './deviceGroupSaveFixtures';

const runDb = it.runIf(HAS_DB);

async function create(f: Fixture, body: Record<string, unknown>) {
  const res = await call(f, 'POST', '/groups', { name: unique('g'), ...body });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body.data as Record<string, any>;
}

describe('device group creator and description (C1)', () => {
  runDb('a REST create stores the creator and the description and returns the description', async () => {
    const f = await setup();
    const data = await create(f, { type: 'dynamic', filterConditions: WEB_RULE, description: 'Web servers in the lab' });
    expect(data.description).toBe('Web servers in the lab');
    const row = await groupRow(data.id);
    expect(row!.createdBy).toBe(f.env.user.id);
    expect(row!.description).toBe('Web servers in the lab');
  });

  runDb('a REST PATCH sets and clears the description', async () => {
    const f = await setup();
    const data = await create(f, { type: 'static' });
    const set = await call(f, 'PATCH', `/groups/${data.id}`, { description: 'Front desk' });
    expect(set.status).toBe(200);
    expect(set.body.data.description).toBe('Front desk');
    const cleared = await call(f, 'PATCH', `/groups/${data.id}`, { description: null });
    expect(cleared.status).toBe(200);
    expect((await groupRow(data.id))!.description).toBeNull();
  });

  runDb('a description over 1000 characters is refused', async () => {
    const f = await setup();
    const res = await call(f, 'POST', '/groups', { name: unique('g'), type: 'static', description: 'x'.repeat(1001) });
    expect(res.status).toBe(400);
  });

  runDb('a legacy /devices/groups create stores the creator', async () => {
    const f = await setup();
    const res = await call(f, 'POST', '/devices/groups', { orgId: f.env.organization.id, name: unique('legacy'), type: 'static' });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect((await groupRow(res.body.id))!.createdBy).toBe(f.env.user.id);
  });

  runDb('an assistant create stores the creator and the description', async () => {
    const f = await setup();
    const res = await runTool(f.auth, {
      action: 'create', name: unique('tool'), type: 'dynamic', filterConditions: WEB_RULE, description: 'Made by the assistant',
    });
    expect(res.error).toBeUndefined();
    const row = await groupRow(res.groupId);
    expect(row!.createdBy).toBe(f.env.user.id);
    expect(row!.description).toBe('Made by the assistant');
  });
});

describe('org group evaluation state (C2)', () => {
  runDb('a create evaluates in the request: state current, the revision and the time stamped', async () => {
    const f = await setup();
    const before = Date.now();
    const data = await create(f, { type: 'dynamic', filterConditions: WEB_RULE });
    expect(data.evaluation).toMatchObject({ state: 'current', failedOrgs: 0, failedAt: null });
    expect(Date.parse(data.evaluation.evaluatedAt)).toBeGreaterThanOrEqual(before - 1000);
    const row = await groupRow(data.id);
    expect(row!.evaluatedRevision).toBe(row!.filterRevision);
    expect(row!.evaluatedAt).not.toBeNull();
  });

  runDb('a PATCH of the rule bumps the revision, stamps it in the same save and answers current', async () => {
    const f = await setup();
    const data = await create(f, { type: 'dynamic', filterConditions: WEB_RULE });
    const created = await groupRow(data.id);
    // A hostname rule is reviewed and an OS rule is not: the save takes the group out of review.
    const res = await call(f, 'PATCH', `/groups/${data.id}`, {
      filterConditions: WINDOWS_RULE, confirmReviewChange: await confirmReview([data.id], 'exit'),
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.data.evaluation.state).toBe('current');
    const row = await groupRow(data.id);
    expect(row!.filterRevision).toBe(created!.filterRevision + 1);
    expect(row!.evaluatedRevision).toBe(row!.filterRevision);
    expect(row!.evaluatedAt!.getTime()).toBeGreaterThan(created!.evaluatedAt!.getTime());
  });

  runDb('a PATCH of the site bumps the revision and stamps it', async () => {
    const f = await setup();
    const data = await create(f, { type: 'dynamic', filterConditions: WEB_RULE });
    const created = await groupRow(data.id);
    const res = await call(f, 'PATCH', `/groups/${data.id}`, { siteId: f.env.site.id });
    expect(res.status).toBe(200);
    expect(res.body.data.evaluation.state).toBe('current');
    const row = await groupRow(data.id);
    expect(row!.filterRevision).toBe(created!.filterRevision + 1);
    expect(row!.evaluatedRevision).toBe(row!.filterRevision);
  });

  runDb('a rename does not bump the revision', async () => {
    const f = await setup();
    const data = await create(f, { type: 'dynamic', filterConditions: WEB_RULE });
    const created = await groupRow(data.id);
    expect((await call(f, 'PATCH', `/groups/${data.id}`, { name: unique('renamed') })).status).toBe(200);
    const row = await groupRow(data.id);
    expect(row!.filterRevision).toBe(created!.filterRevision);
    expect(row!.evaluatedAt!.getTime()).toBe(created!.evaluatedAt!.getTime());
  });

  runDb('a refused save (400, 409) leaves the revision and the stamp unchanged', async () => {
    const f = await setup();
    const child = await create(f, { type: 'dynamic', filterConditions: WINDOWS_RULE });
    const before = await groupRow(child.id);

    const invalid = await call(f, 'PATCH', `/groups/${child.id}`, {
      filterConditions: { operator: 'AND', conditions: [{ field: 'noSuchField', operator: 'equals', value: 'x' }] },
    });
    expect(invalid.status).toBe(400);

    // A referencing group whose rule cannot be evaluated refuses the save with 409.
    await withSystemDbAccessContext(() => db.insert(deviceGroups).values({
      orgId: f.env.organization.id, name: unique('broken ref'), type: 'dynamic',
      filterConditions: { operator: 'AND', conditions: [
        ...memberOf(child.id).conditions,
        { field: 'status', operator: 'equals', value: 'not-a-status' },
      ] },
      filterFieldsUsed: ['groupId', 'status'],
    }));
    const conflict = await call(f, 'PATCH', `/groups/${child.id}`, { filterConditions: WEB_RULE });
    expect(conflict.status).toBe(409);
    expect(conflict.body.code).toBe(ERROR_CODES.GROUP_REFERENCE_EVALUATION_FAILED);

    const after = await groupRow(child.id);
    expect(after!.filterRevision).toBe(before!.filterRevision);
    expect(after!.evaluatedRevision).toBe(before!.evaluatedRevision);
    expect(after!.evaluatedAt!.getTime()).toBe(before!.evaluatedAt!.getTime());
  });

  runDb('the groups a save re-evaluates are stamped too', async () => {
    const f = await setup();
    const child = await create(f, { type: 'dynamic', filterConditions: WINDOWS_RULE });
    const referencing = await create(f, { type: 'dynamic', filterConditions: memberOf(child.id) });
    const before = await groupRow(referencing.id);
    const saved = await call(f, 'PATCH', `/groups/${child.id}`, {
      filterConditions: WEB_RULE, confirmReviewChange: await confirmReview([child.id, referencing.id], 'enter'),
    });
    expect(saved.status, JSON.stringify(saved.body)).toBe(200);
    const after = await groupRow(referencing.id);
    expect(after!.evaluatedAt!.getTime()).toBeGreaterThan(before!.evaluatedAt!.getTime());
    expect(after!.evaluatedRevision).toBe(after!.filterRevision);
  });

  runDb('a group evaluated before this release reads pending until its first stamp', async () => {
    const f = await setup();
    const data = await create(f, { type: 'dynamic', filterConditions: WEB_RULE });
    await withSystemDbAccessContext(() => db.update(deviceGroups)
      .set({ evaluatedRevision: 0, evaluatedAt: null }).where(eq(deviceGroups.id, data.id)));
    const res = await call(f, 'GET', `/groups/${data.id}`);
    expect(res.status).toBe(200);
    expect(res.body.data.evaluation).toEqual({ state: 'pending', evaluatedAt: null, failedOrgs: 0, failedAt: null });
  });

  runDb('a group with no rule in effect is current with no evaluated time', async () => {
    const f = await setup();
    const staticGroup = await create(f, { type: 'static' });
    expect(staticGroup.evaluation).toEqual({ state: 'current', evaluatedAt: null, failedOrgs: 0, failedAt: null });
    const ruleLess = await create(f, { type: 'dynamic' });
    expect(ruleLess.evaluation).toEqual({ state: 'current', evaluatedAt: null, failedOrgs: 0, failedAt: null });
    const listed = await call(f, 'GET', '/groups');
    const item = (listed.body.data as Array<Record<string, any>>).find((g) => g.id === staticGroup.id);
    expect(item!.evaluation).toEqual({ state: 'current', evaluatedAt: null, failedOrgs: 0, failedAt: null });
  });

  runDb('a dynamic group stored with a value that is not a rule reads current with no evaluated time after its queued evaluation', async () => {
    const f = await setup();
    const [inserted] = await withSystemDbAccessContext(() => db.insert(deviceGroups).values({
      orgId: f.env.organization.id, name: unique('unreadable'), type: 'dynamic', filterConditions: {}, filterFieldsUsed: [],
    }).returning());
    const id = inserted!.id;
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const result = await processOrgGroupEvaluation({ groupId: id, reason: 'initial_stamp' });
      expect(result).toMatchObject({ status: 'unreadable_rule', added: 0, removed: 0, referencingEnqueued: 0 });
    } finally {
      warn.mockRestore();
    }
    const res = await call(f, 'GET', `/groups/${id}`);
    expect(res.status).toBe(200);
    expect(res.body.data.evaluation).toEqual({ state: 'current', evaluatedAt: null, failedOrgs: 0, failedAt: null });
    const row = await groupRow(id);
    expect(row!.evaluatedRevision).toBe(row!.filterRevision);
    expect(row!.evaluatedAt).toBeNull();
  });
});
