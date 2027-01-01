import './setup';

import { beforeEach, describe, expect, it } from 'vitest';
import { Hono } from 'hono';
import { and, eq } from 'drizzle-orm';

import { mlFeedbackEvents, organizationUsers, userRiskPolicies, userRiskScores } from '../../db/schema';
import { userRiskRoutes } from '../../routes/userRisk';
import { createAccessToken } from '../../services/jwt';
import { clearPermissionCache } from '../../services/permissions';
import {
  assignUserToOrganization,
  createOrganization,
  createRole,
  createSite,
  createUser,
  grantRolePermissions,
  setupTestEnvironment,
} from './db-utils';
import { getTestDb } from './setup';

const runDb = it.runIf(!!process.env.DATABASE_URL);
const READ = [{ resource: 'users', action: 'read' }];
const READ_WRITE = [...READ, { resource: 'users', action: 'write' }];

const app = new Hono().route('/api/v1/user-risk', userRiskRoutes);
async function call(token: string, path: string, body?: unknown): Promise<{ status: number; body: any }> {
  const response = await app.request(`/api/v1/user-risk${path}`, {
    method: body ? 'POST' : 'GET',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: response.status, body: await response.json() };
}

/** Partner one with two organizations, partner two with one. */
async function seed() {
  const one = await setupTestEnvironment({
    scope: 'partner', rolePermissions: READ_WRITE, sessionWithSecondFactor: true,
    userOptions: { name: 'Tess Technician', email: `tess-${crypto.randomUUID()}@example.test` },
  });
  const two = await setupTestEnvironment({
    scope: 'partner', rolePermissions: READ_WRITE, sessionWithSecondFactor: true,
    userOptions: { name: 'Other Partner Tech', email: `other-${crypto.randomUUID()}@example.test` },
  });
  const alpha = one.organization;
  const beta = await createOrganization({ partnerId: one.partner.id });
  const foreign = two.organization;

  const member = async (partnerId: string, orgId: string, name: string, siteIds: string[] | null = null) => {
    const user = (await createUser({ partnerId, orgId, name, email: `${crypto.randomUUID()}@example.test` }))!;
    const role = await createRole({ scope: 'organization', partnerId, orgId });
    await grantRolePermissions(role!.id, READ);
    await assignUserToOrganization(user.id, orgId, role!.id);
    await getTestDb().update(organizationUsers).set({ siteIds }).where(and(eq(organizationUsers.userId, user.id), eq(organizationUsers.orgId, orgId)));
    await clearPermissionCache(user.id);
    const token = await createAccessToken({
      sub: user.id, email: user.email, roleId: role!.id, orgId, partnerId, scope: 'organization',
      mfa: false, aep: 1, mep: 1, sid: crypto.randomUUID(),
    });
    return { ...user, token, roleId: role!.id };
  };
  const score = (orgId: string, userId: string, value: number, at = new Date()) =>
    getTestDb().insert(userRiskScores).values({ orgId, userId, score: value, factors: {}, trendDirection: 'stable', calculatedAt: at });
  const judge = (orgId: string, userId: string, outcome: 'true_positive' | 'false_positive', actorUserId: string | null, at: string, given: number | null = 88) =>
    getTestDb().insert(mlFeedbackEvents).values({
      orgId, sourceType: 'user_risk', sourceId: userId, eventType: `user_risk.${outcome}`, outcome, actorUserId,
      metadata: given === null ? {} : { score: given }, occurredAt: new Date(at),
    });
  return { one, two, alpha, beta, foreign, member, score, judge };
}

describe('the last judgement about a person’s risk', () => {
  let s: Awaited<ReturnType<typeof seed>>;
  beforeEach(async () => {
    if (process.env.DATABASE_URL) s = await seed();
  });
  const judgements = async (token: string) => {
    const list = await call(token, '/scores?limit=50');
    expect(list.status).toBe(200);
    return Object.fromEntries(list.body.data.map((row: any) => [`${row.orgId}:${row.userId}`, row.judgement]));
  };

  runDb('is remembered after it was given, and the newest counts', async () => {
    const ann = await s.member(s.one.partner.id, s.alpha.id, 'Ann');
    await s.score(s.alpha.id, ann.id, 88);
    const key = `${s.alpha.id}:${ann.id}`;
    expect((await judgements(s.one.token))[key]).toBeNull();
    expect((await call(s.one.token, `/users/${ann.id}?orgId=${s.alpha.id}`)).body.data.judgement).toBeNull();

    for (const outcome of ['true_positive', 'false_positive', 'true_positive'] as const) {
      const saved = await call(s.one.token, `/users/${ann.id}/feedback`, { orgId: s.alpha.id, outcome, score: 88 });
      expect(saved.status).toBe(200);
      const expected = { outcome, score: 88, judgedBy: 'Tess Technician', judgedAt: expect.any(String), outdated: false };
      expect((await judgements(s.one.token))[key]).toEqual(expected);
      expect((await call(s.one.token, `/users/${ann.id}?orgId=${s.alpha.id}`)).body.data.judgement).toEqual(expected);
    }
    // An assigned training is stored beside the judgements; it is none.
    await getTestDb().insert(mlFeedbackEvents).values({
      orgId: s.alpha.id, sourceType: 'user_risk', sourceId: ann.id, eventType: 'training.assigned', outcome: 'assigned', metadata: {}, occurredAt: new Date(Date.now() + 1000),
    });
    expect((await judgements(s.one.token))[key]).toMatchObject({ outcome: 'true_positive' });
  });

  runDb('is older once the score has another level, by the thresholds of the organization', async () => {
    const ann = await s.member(s.one.partner.id, s.alpha.id, 'Ann');
    const ben = await s.member(s.one.partner.id, s.beta.id, 'Ben');
    const cat = await s.member(s.one.partner.id, s.alpha.id, 'Cat');
    await getTestDb().insert(userRiskPolicies).values({ orgId: s.beta.id, thresholds: { medium: 20, high: 30, critical: 60 } });
    // 88 was critical for both. 71 is high with the usual thresholds, and still critical in the second organization.
    for (const [orgId, who] of [[s.alpha.id, ann], [s.beta.id, ben], [s.alpha.id, cat]] as const) await s.score(orgId, who.id, 71);
    await s.judge(s.alpha.id, ann.id, 'true_positive', s.one.user.id, '2026-06-01T10:00:00Z');
    await s.judge(s.beta.id, ben.id, 'true_positive', s.one.user.id, '2026-06-01T10:00:00Z');
    await s.judge(s.alpha.id, cat.id, 'true_positive', s.one.user.id, '2026-06-01T10:00:00Z', null);
    const shown = await judgements(s.one.token);
    expect(shown[`${s.alpha.id}:${ann.id}`]).toMatchObject({ score: 88, outdated: true, judgedAt: '2026-06-01T10:00:00.000Z' });
    expect(shown[`${s.beta.id}:${ben.id}`]).toMatchObject({ score: 88, outdated: false });
    // Given without a score: nothing says that the level was another one.
    expect(shown[`${s.alpha.id}:${cat.id}`]).toMatchObject({ score: null, outdated: false });
  });

  runDb('belongs to the person in that organization, and is read only with the persons of the list', async () => {
    const ann = await s.member(s.one.partner.id, s.alpha.id, 'Ann');
    const reader = await s.member(s.one.partner.id, s.alpha.id, 'Reader');
    const ben = await s.member(s.one.partner.id, s.beta.id, 'Ben');
    const zoe = await s.member(s.two.partner.id, s.foreign.id, 'Zoe');
    const roleInBeta = (await createRole({ scope: 'organization', partnerId: s.one.partner.id, orgId: s.beta.id }))!;
    await assignUserToOrganization(ann.id, s.beta.id, roleInBeta.id);
    for (const [orgId, who] of [[s.alpha.id, ann], [s.beta.id, ann], [s.beta.id, ben], [s.foreign.id, zoe]] as const) await s.score(orgId, who.id, 88);
    await s.judge(s.alpha.id, ann.id, 'true_positive', s.one.user.id, '2026-06-01T10:00:00Z');
    await s.judge(s.beta.id, ben.id, 'false_positive', s.one.user.id, '2026-06-02T10:00:00Z');
    await s.judge(s.foreign.id, zoe.id, 'true_positive', s.two.user.id, '2026-06-03T10:00:00Z');

    const partnerOne = await judgements(s.one.token);
    expect(Object.keys(partnerOne).sort()).toEqual([`${s.alpha.id}:${ann.id}`, `${s.beta.id}:${ann.id}`, `${s.beta.id}:${ben.id}`].sort());
    expect(partnerOne[`${s.alpha.id}:${ann.id}`]).toMatchObject({ outcome: 'true_positive', judgedBy: 'Tess Technician' });
    expect(partnerOne[`${s.beta.id}:${ann.id}`]).toBeNull();
    expect(partnerOne[`${s.beta.id}:${ben.id}`]).toMatchObject({ outcome: 'false_positive' });

    const partnerTwo = await judgements(s.two.token);
    expect(Object.keys(partnerTwo)).toEqual([`${s.foreign.id}:${zoe.id}`]);
    expect(partnerTwo[`${s.foreign.id}:${zoe.id}`]).toMatchObject({ judgedBy: 'Other Partner Tech' });

    const inAlpha = await judgements(reader.token);
    expect(Object.keys(inAlpha)).toEqual([`${s.alpha.id}:${ann.id}`]);
    expect((await call(reader.token, `/users/${ben.id}?orgId=${s.beta.id}`)).status).toBe(403);
    expect((await call(s.one.token, `/users/${zoe.id}?orgId=${s.foreign.id}`)).status).toBe(403);
  });

  runDb('names the person who judged only to a reader who may see that person', async () => {
    const site = s.one.site;
    const hiddenSite = (await createSite({ orgId: s.alpha.id, name: 'Hidden site' }))!;
    const reader = await s.member(s.one.partner.id, s.alpha.id, 'Reader');
    const limited = await s.member(s.one.partner.id, s.alpha.id, 'Limited Reader', [site.id]);
    const near = await s.member(s.one.partner.id, s.alpha.id, 'Near Colleague', [site.id]);
    const far = await s.member(s.one.partner.id, s.alpha.id, 'Far Colleague', [hiddenSite.id]);
    const judgedByPartner = await s.member(s.one.partner.id, s.alpha.id, 'Ann', [site.id]);
    const judgedByNear = await s.member(s.one.partner.id, s.alpha.id, 'Ben', [site.id]);
    const judgedByFar = await s.member(s.one.partner.id, s.alpha.id, 'Cat', [site.id]);
    for (const [who, by] of [[judgedByPartner, s.one.user], [judgedByNear, near], [judgedByFar, far]] as const) {
      await s.score(s.alpha.id, who.id, 88);
      await s.judge(s.alpha.id, who.id, 'true_positive', by.id, '2026-06-01T10:00:00Z');
    }
    const names = async (token: string) => {
      const shown = await judgements(token);
      const listed = [judgedByPartner, judgedByNear, judgedByFar].map((who) => shown[`${s.alpha.id}:${who.id}`].judgedBy);
      const detail = await call(token, `/users/${judgedByFar.id}?orgId=${s.alpha.id}`);
      // The record says the same as the list.
      expect(detail.body.data.judgement).toEqual(shown[`${s.alpha.id}:${judgedByFar.id}`]);
      return listed;
    };
    expect(await names(s.one.token)).toEqual(['Tess Technician', 'Near Colleague', 'Far Colleague']);
    expect(await names(reader.token)).toEqual([null, 'Near Colleague', 'Far Colleague']);
    expect(await names(limited.token)).toEqual([null, 'Near Colleague', null]);
  });

  runDb('is found and stored under the same person when the address has the id in capital letters', async () => {
    const ann = await s.member(s.one.partner.id, s.alpha.id, 'Ann');
    await s.score(s.alpha.id, ann.id, 88);
    const capitals = `/users/${ann.id.toUpperCase()}`;
    await s.judge(s.alpha.id, ann.id, 'true_positive', s.one.user.id, '2026-06-01T10:00:00Z');
    expect((await call(s.one.token, `${capitals}?orgId=${s.alpha.id}`)).body.data.judgement).toMatchObject({ outcome: 'true_positive' });

    const saved = await call(s.one.token, `${capitals}/feedback`, { orgId: s.alpha.id, outcome: 'false_positive', score: 88 });
    expect(saved.status).toBe(200);
    const stored = await getTestDb().select({ sourceId: mlFeedbackEvents.sourceId }).from(mlFeedbackEvents).where(eq(mlFeedbackEvents.orgId, s.alpha.id));
    expect(stored).toEqual([{ sourceId: ann.id }, { sourceId: ann.id }]);
    expect((await judgements(s.one.token))[`${s.alpha.id}:${ann.id}`]).toMatchObject({ outcome: 'false_positive' });
  });

  runDb('counts once for each organization, person and level, and a changed one by its newest answer', async () => {
    const hoursAgo = (hours: number) => new Date(Date.now() - hours * 3_600_000).toISOString();
    const tess = s.one.user.id;
    const ann = await s.member(s.one.partner.id, s.alpha.id, 'Ann');
    const ben = await s.member(s.one.partner.id, s.alpha.id, 'Ben');
    const cat = await s.member(s.one.partner.id, s.alpha.id, 'Cat');
    const dan = await s.member(s.one.partner.id, s.alpha.id, 'Dan');
    const zoe = await s.member(s.two.partner.id, s.foreign.id, 'Zoe');
    await getTestDb().insert(userRiskPolicies).values({ orgId: s.beta.id, thresholds: { medium: 20, high: 30, critical: 60 } });
    const evaluation = async (query = '') => {
      const answer = await call(s.one.token, `/evaluation?days=30${query}`);
      expect(answer.status).toBe(200);
      return answer.body.data;
    };

    // Ann, first organization: changed at the critical level (the newest is stored first here), and judged at the high level.
    await s.judge(s.alpha.id, ann.id, 'false_positive', tess, hoursAgo(1), 90);
    await s.judge(s.alpha.id, ann.id, 'true_positive', tess, hoursAgo(5), 88);
    await s.judge(s.alpha.id, ann.id, 'true_positive', tess, hoursAgo(9), 75);
    expect(await evaluation()).toMatchObject({ totalLabels: 2, truePositives: 1, falsePositives: 1, precision: 0.5 });

    // Ann, second organization: 71 and 88 are both critical by its own thresholds.
    await s.judge(s.beta.id, ann.id, 'true_positive', tess, hoursAgo(2), 71);
    await s.judge(s.beta.id, ann.id, 'false_positive', tess, hoursAgo(3), 88);
    expect(await evaluation()).toMatchObject({ totalLabels: 3, truePositives: 2, falsePositives: 1, precision: 0.667 });
    expect(await evaluation(`&orgId=${s.beta.id}`)).toMatchObject({ totalLabels: 1, truePositives: 1, precision: 1 });

    // Given at the same moment: the one stored later counts, then the one with the higher id.
    const at = new Date(hoursAgo(4));
    const twin = (userId: string, outcome: 'true_positive' | 'false_positive', createdAt: Date, id: string = crypto.randomUUID()) =>
      getTestDb().insert(mlFeedbackEvents).values({
        id, orgId: s.alpha.id, sourceType: 'user_risk', sourceId: userId, eventType: `user_risk.${outcome}`, outcome,
        metadata: { score: 88 }, occurredAt: at, createdAt,
      });
    await twin(ben.id, 'true_positive', new Date(at.getTime() + 1000));
    await twin(ben.id, 'false_positive', new Date(at.getTime() + 2000));
    const [low, high] = [crypto.randomUUID(), crypto.randomUUID()].sort() as [string, string];
    await twin(cat.id, 'true_positive', at, low);
    await twin(cat.id, 'false_positive', at, high);
    // The same, stored the other way round: the order of storing must not decide.
    const [lower, higher] = [crypto.randomUUID(), crypto.randomUUID()].sort() as [string, string];
    await twin(dan.id, 'false_positive', at, higher);
    await twin(dan.id, 'true_positive', at, lower);
    expect(await evaluation()).toMatchObject({ totalLabels: 6, truePositives: 2, falsePositives: 4, precision: 0.333 });

    // Trainings are counted one by one, and another partner's judgement is not in these numbers.
    for (const hours of [1, 2]) {
      await getTestDb().insert(mlFeedbackEvents).values({
        orgId: s.alpha.id, sourceType: 'user_risk', sourceId: ann.id, eventType: 'training.assigned', outcome: 'assigned', metadata: {}, occurredAt: new Date(hoursAgo(hours)),
      });
    }
    await s.judge(s.foreign.id, zoe.id, 'true_positive', s.two.user.id, hoursAgo(1));
    expect(await evaluation()).toMatchObject({ totalLabels: 6, truePositives: 2, trainingAssigned: 2 });
  });
});
