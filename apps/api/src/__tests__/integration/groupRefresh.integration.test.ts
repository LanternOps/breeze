/**
 * Refresh of a device group's members (`POST /groups/:id/evaluate`, #13184
 * contract C4) and the org-group evaluation queue it feeds (C3), against real
 * Postgres as `breeze_app` and the test stack's Redis.
 *
 *   1. Refresh answers 202 with the evaluation `pending` and queues one job;
 *      a second request within a minute answers 429; a group with no rule
 *      answers 400; another org's group answers 404; a partner group needs
 *      partner-wide rights.
 *      When the evaluation cannot be queued (either owner kind) the route
 *      answers 503 and releases the window, so the next request is not 429.
 *   2. A queued evaluation that changes a group's members enqueues the org
 *      groups whose rules reference it; one that changes nothing enqueues
 *      nothing.
 */
import './setup';

import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { ERROR_CODES } from '@breeze/shared';

import { db, withSystemDbAccessContext } from '../../db';
import { deviceGroups, devices } from '../../db/schema';
import { createAccessToken } from '../../services/jwt';
import { closeRedis, getRedis } from '../../services/redis';
import {
  getOrgGroupEvaluationQueue, orgGroupEvaluationJobId, processOrgGroupEvaluation, shutdownOrgGroupEvaluationJobs,
} from '../../jobs/orgGroupEvaluationJobs';
import { getPartnerGroupEvaluationQueue, shutdownPartnerGroupEvaluationJobs } from '../../jobs/partnerGroupEvaluationJobs';
import { assignUserToPartner, createRole, createUser, grantRolePermissions, setupTestEnvironment } from './db-utils';
import {
  HAS_DB, WEB_RULE, call, groupRow, memberOf, members, setup, sorted, unique, type Fixture,
} from './deviceGroupSaveFixtures';

const runDb = it.runIf(HAS_DB);

afterEach(() => {
  vi.restoreAllMocks();
});

afterAll(async () => {
  await shutdownOrgGroupEvaluationJobs();
  await shutdownPartnerGroupEvaluationJobs();
  await closeRedis();
});

async function create(f: Fixture, body: Record<string, unknown>): Promise<string> {
  const res = await call(f, 'POST', '/groups', { name: unique('g'), ...body });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body.data.id as string;
}

async function queuedJob(groupId: string) {
  return getOrgGroupEvaluationQueue().getJob(orgGroupEvaluationJobId(groupId));
}

async function dropJob(groupId: string) {
  await (await queuedJob(groupId))?.remove();
  await getRedis()?.del(`group-refresh:${groupId}`);
}

async function rename(deviceId: string, hostname: string) {
  await withSystemDbAccessContext(() => db.update(devices).set({ hostname }).where(eq(devices.id, deviceId)));
}

function partnerJobId(groupId: string): string {
  return `partner-group-eval-${groupId}`;
}

async function partnerFixture() {
  const env = await setupTestEnvironment({ scope: 'partner' });
  const group = await withSystemDbAccessContext(async () => {
    const [row] = await db.insert(deviceGroups).values({
      orgId: null, partnerId: env.partner.id, name: unique('partner'), type: 'dynamic',
      filterConditions: WEB_RULE, filterFieldsUsed: ['hostname'],
    }).returning();
    return row!;
  });
  const tokenFor = async (orgAccess: 'all' | 'selected') => {
    const user = await createUser({ partnerId: env.partner.id, email: `${randomUUID()}@example.com` });
    const role = await createRole({ scope: 'partner', partnerId: env.partner.id });
    await grantRolePermissions(role.id, [{ resource: '*', action: '*' }]);
    await assignUserToPartner(user.id, env.partner.id, role.id, orgAccess);
    return createAccessToken({
      sub: user.id, email: user.email, roleId: role.id, scope: 'partner', orgId: null, partnerId: env.partner.id,
      mfa: true, aep: 1, mep: 1, sid: randomUUID(),
    });
  };
  return { f: await setup(), group, tokenFor };
}

describe('POST /groups/:id/evaluate (C4)', () => {
  runDb('answers 202 with the evaluation pending and queues one evaluation of the group', async () => {
    const f = await setup();
    const id = await create(f, { type: 'dynamic', filterConditions: WEB_RULE });
    const res = await call(f, 'POST', `/groups/${id}/evaluate`);
    expect(res.status, JSON.stringify(res.body)).toBe(202);
    expect(res.body.data.evaluation).toMatchObject({ state: 'pending', failedOrgs: 0 });
    const job = await queuedJob(id);
    expect(job?.data).toMatchObject({ groupId: id, reason: 'refresh' });
    await dropJob(id);
  });

  runDb('a second request within a minute answers 429 with the seconds to wait', async () => {
    const f = await setup();
    const id = await create(f, { type: 'dynamic', filterConditions: WEB_RULE });
    expect((await call(f, 'POST', `/groups/${id}/evaluate`)).status).toBe(202);
    const again = await call(f, 'POST', `/groups/${id}/evaluate`);
    expect(again.status).toBe(429);
    expect(again.body.code).toBe(ERROR_CODES.GROUP_REFRESH_RATE_LIMITED);
    expect(again.body.retryAfterSeconds).toBeGreaterThan(0);
    expect(again.body.retryAfterSeconds).toBeLessThanOrEqual(60);
    await dropJob(id);
  });

  runDb('a static group and a dynamic group with no rule answer 400, and nothing is queued', async () => {
    const f = await setup();
    const staticId = await create(f, { type: 'static' });
    const ruleLess = await create(f, { type: 'dynamic' });
    for (const id of [staticId, ruleLess]) {
      expect((await call(f, 'POST', `/groups/${id}/evaluate`)).status).toBe(400);
      expect(await queuedJob(id)).toBeUndefined();
    }
  });

  runDb('a dynamic group whose stored rule is not a rule answers 400, as a group with no rule does', async () => {
    const f = await setup();
    const [row] = await withSystemDbAccessContext(() => db.insert(deviceGroups).values({
      orgId: f.env.organization.id, name: unique('unreadable'), type: 'dynamic', filterConditions: {}, filterFieldsUsed: [],
    }).returning());
    const res = await call(f, 'POST', `/groups/${row!.id}/evaluate`);
    expect(res.status, JSON.stringify(res.body)).toBe(400);
    expect(await queuedJob(row!.id)).toBeUndefined();
    await getRedis()?.del(`group-refresh:${row!.id}`);
  });

  runDb('another organization\'s group answers 404', async () => {
    const f = await setup();
    const other = await setup();
    const id = await create(other, { type: 'dynamic', filterConditions: WEB_RULE });
    expect((await call(f, 'POST', `/groups/${id}/evaluate`)).status).toBe(404);
    expect(await queuedJob(id)).toBeUndefined();
  });

  runDb('a partner group without partner-wide rights answers 403; with them, 202 and one evaluation in the partner queue', async () => {
    const { f, group, tokenFor } = await partnerFixture();
    const selected = await call({ ...f, token: await tokenFor('selected') }, 'POST', `/groups/${group.id}/evaluate`);
    expect(selected.status, JSON.stringify(selected.body)).toBe(403);
    const all = await call({ ...f, token: await tokenFor('all') }, 'POST', `/groups/${group.id}/evaluate`);
    expect(all.status, JSON.stringify(all.body)).toBe(202);
    const job = await getPartnerGroupEvaluationQueue().getJob(partnerJobId(group.id));
    expect(job?.data).toMatchObject({ groupId: group.id, reason: 'refresh' });
    await job?.remove();
    await getRedis()?.del(`group-refresh:${group.id}`);
  });

  runDb('an org group whose evaluation cannot be queued answers 503, releases the window, and the next request is queued', async () => {
    const f = await setup();
    const id = await create(f, { type: 'dynamic', filterConditions: WEB_RULE });
    vi.spyOn(getOrgGroupEvaluationQueue(), 'add').mockRejectedValueOnce(new Error('queue unavailable'));
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const failed = await call(f, 'POST', `/groups/${id}/evaluate`);
    expect(failed.status, JSON.stringify(failed.body)).toBe(503);
    expect(await getRedis()!.exists(`group-refresh:${id}`)).toBe(0);
    expect(await queuedJob(id)).toBeUndefined();
    const again = await call(f, 'POST', `/groups/${id}/evaluate`);
    expect(again.status, JSON.stringify(again.body)).toBe(202);
    await dropJob(id);
  });

  runDb('a partner group whose evaluation cannot be queued answers 503, releases the window, and the next request is queued', async () => {
    const { f, group, tokenFor } = await partnerFixture();
    const caller = { ...f, token: await tokenFor('all') };
    vi.spyOn(getPartnerGroupEvaluationQueue(), 'add').mockRejectedValueOnce(new Error('queue unavailable'));
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const failed = await call(caller, 'POST', `/groups/${group.id}/evaluate`);
    expect(failed.status, JSON.stringify(failed.body)).toBe(503);
    expect(await getRedis()!.exists(`group-refresh:${group.id}`)).toBe(0);
    expect(await getPartnerGroupEvaluationQueue().getJob(partnerJobId(group.id))).toBeUndefined();
    const again = await call(caller, 'POST', `/groups/${group.id}/evaluate`);
    expect(again.status, JSON.stringify(again.body)).toBe(202);
    await (await getPartnerGroupEvaluationQueue().getJob(partnerJobId(group.id)))?.remove();
    await getRedis()?.del(`group-refresh:${group.id}`);
  });
});

describe('queued evaluation and the groups that reference the group (C3)', () => {
  runDb('a Refresh that changes the members leads to the referencing group being evaluated', async () => {
    const f = await setup();
    const a = await create(f, { type: 'dynamic', filterConditions: WEB_RULE });
    const b = await create(f, { type: 'dynamic', filterConditions: memberOf(a) });
    expect(await members(b)).toEqual(sorted([f.web1, f.web2]));

    // The db host now matches A's rule; nothing re-evaluates A yet.
    await rename(f.db1, `web-${randomUUID().slice(0, 6)}`);
    const before = await groupRow(a);
    expect((await call(f, 'POST', `/groups/${a}/evaluate`)).status).toBe(202);
    await dropJob(b);

    const result = await processOrgGroupEvaluation({ groupId: a, reason: 'refresh' });
    expect(result).toMatchObject({ status: 'evaluated', added: 1, removed: 0, referencingEnqueued: 1 });
    expect(await members(a)).toEqual(sorted([f.web1, f.web2, f.db1]));
    expect((await groupRow(a))!.evaluatedAt!.getTime()).toBeGreaterThan(before!.evaluatedAt!.getTime());

    const referencingJob = await queuedJob(b);
    expect(referencingJob?.data).toMatchObject({ groupId: b, reason: 'referenced_group_changed' });
    await processOrgGroupEvaluation({ groupId: b, reason: 'referenced_group_changed' });
    expect(await members(b)).toEqual(sorted([f.web1, f.web2, f.db1]));
    await dropJob(a);
    await dropJob(b);
  });

  runDb('a Refresh that changes nothing enqueues nothing and still stamps the time', async () => {
    const f = await setup();
    const a = await create(f, { type: 'dynamic', filterConditions: WEB_RULE });
    const b = await create(f, { type: 'dynamic', filterConditions: memberOf(a) });
    const before = await groupRow(a);
    await dropJob(b);
    const result = await processOrgGroupEvaluation({ groupId: a, reason: 'refresh' });
    expect(result).toMatchObject({ status: 'evaluated', added: 0, removed: 0, referencingEnqueued: 0 });
    expect(await queuedJob(b)).toBeUndefined();
    expect((await groupRow(a))!.evaluatedAt!.getTime()).toBeGreaterThan(before!.evaluatedAt!.getTime());
  });

  runDb('a group not yet stamped reads pending until its queued evaluation runs', async () => {
    const f = await setup();
    const a = await create(f, { type: 'dynamic', filterConditions: WEB_RULE });
    await withSystemDbAccessContext(() => db.update(deviceGroups)
      .set({ evaluatedRevision: 0, evaluatedAt: null }).where(eq(deviceGroups.id, a)));
    expect((await call(f, 'GET', `/groups/${a}`)).body.data.evaluation.state).toBe('pending');
    await processOrgGroupEvaluation({ groupId: a, reason: 'initial_stamp' });
    const after = await call(f, 'GET', `/groups/${a}`);
    expect(after.body.data.evaluation.state).toBe('current');
    expect(after.body.data.evaluation.evaluatedAt).not.toBeNull();
  });
});
