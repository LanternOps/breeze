/**
 * #15501, real Postgres: a CIS rollback never reaches a device. The agent
 * applies the fix whatever `action` it is sent, so the request, the approval,
 * the dispatch job and an AI approval from before this change all refuse one.
 * Every refusal has a control that lets the same call through with `apply`.
 */
import './setup';
import { randomUUID } from 'node:crypto';
import { eq, inArray } from 'drizzle-orm';
import { Hono } from 'hono';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  actionIntents, cisBaselineResults, cisBaselines, cisRemediationActions, deviceCommands,
} from '../../db/schema';
import * as cisJobs from '../../jobs/cisJobs';
import { releaseApprovedIntent } from '../../jobs/intentReleaseWorker';
import { buildOrgAccessClosures, type AuthContext } from '../../middleware/auth';
import { approvalRoutes } from '../../routes/approvals';
import { cisHardeningRoutes } from '../../routes/cisHardening';
import { createActionIntent } from '../../services/actionIntents/intentService';
import { CIS_ROLLBACK_NOT_AVAILABLE_CODE, CIS_ROLLBACK_NOT_AVAILABLE_MESSAGE } from '../../services/cisRollback';
import { createDevice, createUser, setupTestEnvironment } from './db-utils';
import { getTestDb } from './setup';

// An ES module namespace cannot be spied on; a copy can.
vi.mock('../../jobs/cisJobs', async (importActual) => ({ ...await importActual<typeof import('../../jobs/cisJobs')>() }));
const { __testOnly, getCisQueue } = cisJobs;

const app = new Hono().route('/cis', cisHardeningRoutes).route('/approvals', approvalRoutes);
const CHECK = '1.1.1';

async function seed() {
  const env = await setupTestEnvironment({ scope: 'organization', sessionWithSecondFactor: true });
  const orgId = env.organization.id;
  const { id: deviceId } = await createDevice({ orgId, siteId: env.site.id, hostname: 'CIS-ROLLBACK' });
  const requester = await createUser({ partnerId: env.partner.id, orgId, email: `cis-${randomUUID()}@example.test` });
  const [baseline] = await getTestDb().insert(cisBaselines)
    .values({ orgId, name: 'L1', osType: 'windows', benchmarkVersion: '1', level: 'l1' }).returning();
  await getTestDb().insert(cisBaselineResults).values({
    orgId, deviceId, baselineId: baseline!.id, checkedAt: new Date(), totalChecks: 1, passedChecks: 0, failedChecks: 1,
    score: 0, summary: {}, findings: [{ checkId: CHECK, title: 'History', severity: 'medium', status: 'fail' }],
  });
  return { env, orgId, deviceId, requesterId: requester.id, baselineId: baseline!.id };
}

let f: Awaited<ReturnType<typeof seed>>;
beforeEach(async () => { f = await seed(); });

async function post(path: string, body: unknown) {
  const res = await app.request(path, {
    method: 'POST',
    headers: { Authorization: `Bearer ${f.env.token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as any };
}

const actions = () => getTestDb().select().from(cisRemediationActions).where(eq(cisRemediationActions.orgId, f.orgId));
const commands = () => getTestDb().select().from(deviceCommands).where(eq(deviceCommands.deviceId, f.deviceId));

async function insertAction(action: string, state: 'pending' | 'queued') {
  const [row] = await getTestDb().insert(cisRemediationActions).values({
    orgId: f.orgId, deviceId: f.deviceId, baselineId: f.baselineId, checkId: CHECK, action, requestedBy: f.requesterId,
    details: { source: 'api' },
    ...(state === 'pending'
      ? { status: 'pending_approval' as const, approvalStatus: 'pending' as const }
      : { status: 'queued' as const, approvalStatus: 'approved' as const, approvedBy: f.env.user.id, approvedAt: new Date() }),
  }).returning();
  return row!;
}

describe('CIS rollback is refused (real Postgres)', () => {
  it('POST /cis/remediate: 501 and no row; the same request with apply creates one', async () => {
    const request = (action: string) => post('/cis/remediate', { deviceId: f.deviceId, checkIds: [CHECK], action });
    expect(await request('rollback')).toEqual({
      status: 501,
      body: { error: CIS_ROLLBACK_NOT_AVAILABLE_MESSAGE, code: CIS_ROLLBACK_NOT_AVAILABLE_CODE },
    });
    expect(await actions()).toEqual([]);

    expect((await request('apply')).status).toBe(201);
    expect((await actions()).map((a) => [a.action, a.status])).toEqual([['apply', 'pending_approval']]);
  });

  it('POST /cis/remediate/approve: 409 for a mixed list changes no row; reject closes both; apply alone is queued', async () => {
    const apply = await insertAction('apply', 'pending');
    const rollback = await insertAction('rollback', 'pending');
    const before = (await actions()).sort((a, b) => a.id.localeCompare(b.id));

    const refused = await post('/cis/remediate/approve', { actionIds: [apply.id, rollback.id], approved: true });
    expect(refused).toEqual({
      status: 409,
      body: { error: CIS_ROLLBACK_NOT_AVAILABLE_MESSAGE, code: CIS_ROLLBACK_NOT_AVAILABLE_CODE, rollbackActionIds: [rollback.id] },
    });
    expect((await actions()).sort((a, b) => a.id.localeCompare(b.id))).toEqual(before);
    expect(await getCisQueue().getJob(`cis-remediation-${apply.id}`)).toBeFalsy();

    const rejected = await post('/cis/remediate/approve', { actionIds: [apply.id, rollback.id], approved: false });
    expect(rejected.status).toBe(200);
    expect((await actions()).map((a) => [a.status, a.approvalStatus])).toEqual([['cancelled', 'rejected'], ['cancelled', 'rejected']]);

    const next = await insertAction('apply', 'pending');
    expect((await post('/cis/remediate/approve', { actionIds: [next.id], approved: true })).body.queued).toBe(1);
    expect(await getCisQueue().getJob(`cis-remediation-${next.id}`)).toBeTruthy();
  });

  it('POST /cis/remediate/approve: of two decisions at the same moment one counts, and an earlier return leaves no reason behind', async () => {
    const apply = await insertAction('apply', 'pending');
    await getTestDb().update(cisRemediationActions)
      .set({ details: { source: 'api', returnedForReapprovalReason: 'approval_expired', returnedForReapprovalAt: new Date().toISOString() } })
      .where(eq(cisRemediationActions.id, apply.id));
    const decide = (approved: boolean) => post('/cis/remediate/approve', { actionIds: [apply.id], approved });
    const answers = await Promise.all([decide(true), decide(false)]);
    expect(answers.map((answer) => answer.status).sort()).toEqual([200, 400]);
    const [row] = await actions();
    expect([row!.status, row!.approvalStatus]).toEqual(answers[0]!.status === 200 ? ['queued', 'approved'] : ['cancelled', 'rejected']);

    const back = await insertAction('apply', 'pending');
    await getTestDb().update(cisRemediationActions)
      .set({ details: { source: 'api', returnedForReapprovalReason: 'approval_expired' } }).where(eq(cisRemediationActions.id, back.id));
    await post('/cis/remediate/approve', { actionIds: [back.id], approved: true });
    expect((await actions()).find((a) => a.id === back.id)!.details).toEqual({ source: 'api' });
  });

  it.each(['one action', 'the whole request'])('POST /cis/remediate/approve: when the queue fails for %s, the reason of the earlier return is there again', async (what) => {
    const back = await insertAction('apply', 'pending');
    const details = { source: 'api', returnedForReapprovalReason: 'approval_expired', returnedForReapprovalAt: '2026-12-27T10:00:00.000Z' };
    await getTestDb().update(cisRemediationActions).set({ details }).where(eq(cisRemediationActions.id, back.id));
    const spy = what === 'one action'
      ? vi.spyOn(getCisQueue(), 'getJob').mockRejectedValueOnce(new Error('Redis was away'))
      : vi.spyOn(cisJobs, 'scheduleCisRemediationWithResult').mockRejectedValueOnce(new Error('Redis was away'));
    await post('/cis/remediate/approve', { actionIds: [back.id], approved: true });
    spy.mockRestore();
    expect((await actions()).find((a) => a.id === back.id)).toMatchObject({ status: 'pending_approval', approvalStatus: 'pending', approvedBy: null, details });
  });

  it('the dispatch job closes a queued rollback as failed and queues no command; an apply still goes out', async () => {
    const rollback = await insertAction('rollback', 'queued');
    const run = (actionId: string) => __testOnly.processRemediationAction({ type: 'remediate-action', actionId });

    expect(await run(rollback.id)).toEqual({ actionId: rollback.id, queued: false, commandId: null });
    expect(await commands()).toEqual([]);
    const [closed] = await getTestDb().select().from(cisRemediationActions).where(eq(cisRemediationActions.id, rollback.id));
    expect(closed).toMatchObject({ status: 'failed', commandId: null });
    expect(closed!.details).toMatchObject({
      source: 'api', error: CIS_ROLLBACK_NOT_AVAILABLE_MESSAGE, errorCode: CIS_ROLLBACK_NOT_AVAILABLE_CODE,
    });

    // A redelivered job finds the action closed and leaves it alone.
    expect((await run(rollback.id)).queued).toBe(false);
    expect(await commands()).toEqual([]);

    const apply = await insertAction('apply', 'queued');
    expect((await run(apply.id)).queued).toBe(true);
    const sent = await commands();
    expect(sent.map((c) => [c.type, (c.payload as { action: string }).action])).toEqual([['apply_cis_remediation', 'apply']]);
  });

  it.each(['rollback', 'apply'])('an AI approval filed and approved before this change, for %s', async (action) => {
    const { orgCondition, canAccessOrg } = buildOrgAccessClosures([f.orgId]);
    const auth = {
      principal: { kind: 'user_session' },
      user: { id: f.env.user.id, email: f.env.user.email, name: 'Test User', isPlatformAdmin: false },
      token: {
        sub: f.env.user.id, email: f.env.user.email, roleId: f.env.role.id, orgId: f.orgId, partnerId: f.env.partner.id,
        scope: 'organization', type: 'access', mfa: true,
      },
      partnerId: f.env.partner.id, orgId: f.orgId, scope: 'organization',
      accessibleOrgIds: [f.orgId], orgCondition, canAccessOrg,
      aiOrigin: { kind: 'ai_assistant', sessionId: randomUUID() },
    } as unknown as AuthContext;
    const intent = await createActionIntent(auth, {
      toolName: 'apply_cis_remediation', source: 'chat',
      input: { deviceId: f.deviceId, checkIds: [CHECK], action },
    });
    expect((await post(`/approvals/${intent.requesterApprovalRequestId}/approve`, {})).status).toBe(200);

    await releaseApprovedIntent(intent.id);

    const [released] = await getTestDb().select().from(actionIntents).where(inArray(actionIntents.id, [intent.id]));
    const rows = await actions();
    if (action === 'apply') {
      expect(released!.status).toBe('completed');
      expect(rows.map((a) => [a.action, a.status])).toEqual([['apply', 'queued']]);
      return;
    }
    expect(released!.status).toBe('failed');
    expect(JSON.stringify(released)).toContain(CIS_ROLLBACK_NOT_AVAILABLE_CODE);
    expect(JSON.stringify(released)).toContain(CIS_ROLLBACK_NOT_AVAILABLE_MESSAGE);
    expect(rows).toEqual([]);
    expect(await commands()).toEqual([]);
  });
});
