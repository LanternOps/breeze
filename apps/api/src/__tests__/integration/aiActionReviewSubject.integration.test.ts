/**
 * #11990: which tool calls a PERSON decided, and what the reviewer is shown
 * about one. Real Postgres through the `breeze_app` pool: approval requests
 * are user-scoped, so a read that forgot system scope finds nothing here.
 */
import './setup';
import { describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { aiActionReviews, aiSessions, aiToolExecutions, brainDeviceContext } from '../../db/schema';
import type { ActionReviewFailure } from '../../db/schema/aiActionReviews';
import { INTENT_EXPIRED_MESSAGE, buildActionReviewInput, findDecidedCalls } from '../../services/aiActionReview/subject';
import { createOrganization, createSite } from './db-utils';
import {
  DAY, MINUTE, ago, say, seedCard, seedDevice, seedExecution, seedIntentCall, seedSession, seedTenant, type Tenant,
} from './aiActionReviewFixtures';
import { getTestDb } from './setup';

const find = (t: Tenant, limit = 50, excludeOrgIds: string[] = []) =>
  findDecidedCalls(t.partnerId, { since: ago(60 * DAY), retryBefore: ago(DAY), limit, excludeOrgIds });
const decisions = async (t: Tenant) => Object.fromEntries((await find(t)).map((c) => [c.executionId, c.humanDecision]));

const seedReview = (t: Tenant, sessionId: string, executionId: string, failedCause: ActionReviewFailure | null, extra: { lastAttemptAt?: Date } = {}) =>
  getTestDb().insert(aiActionReviews).values({
    orgId: t.orgId, sessionId, executionId, toolName: 'manage_services', latencyMs: 1, humanDecision: 'approved', decidedAt: new Date(),
    ...(failedCause ? { failedCause } : {
      eligible: false, riskFloor: 'low', modelRisk: 'low', finalRisk: 'low', authorizationLevel: 'none', wouldClear: false,
      askRule: 'risk', model: 'claude-test', promptVersion: 'v1',
    }), ...extra,
  });

async function chat(t: Tenant, extra: Partial<typeof aiSessions.$inferInsert> = {}) {
  const sessionId = await seedSession(t, extra);
  await say(sessionId, 'restart the spooler on FRONT-DESK', ago(5 * MINUTE));
  return sessionId;
}

describe('findDecidedCalls: Tier 2 cards', () => {
  it('reads the person\'s answer from the approval request', async () => {
    const t = await seedTenant();
    const s = await chat(t);
    const approved = await seedCard(t, s, 'approved');
    const denied = await seedCard(t, s, 'denied');
    const reported = await seedCard(t, s, 'reported');
    const approvedThenStopped = await seedCard(t, s, 'denied', { refusalReason: 'The turn ended first' });
    const timedOut = await seedCard(t, s, 'expired', { errorMessage: 'Approval timed out' });
    const reaped = await seedCard(t, s, 'expired', { errorMessage: 'Approval request expired' });
    expect(await decisions(t)).toEqual({
      [approved]: 'approved', [denied]: 'rejected', [reported]: 'rejected', [approvedThenStopped]: 'approved',
      [timedOut]: 'expired', [reaped]: 'expired',
    });
    expect((await find(t)).every((c) => c.decidedAt instanceof Date && !Number.isNaN(+c.decidedAt))).toBe(true);
  });

  it('leaves out what no person decided', async () => {
    const t = await seedTenant();
    const s = await chat(t);
    await seedExecution(s); // ran without a card
    await seedCard(t, s, 'pending');
    await seedCard(t, s, 'expired', { errorMessage: 'Approval wait ended before a decision was made' }); // a new message replaced it
    await seedCard(t, s, 'approved', { toolName: 'propose_action_plan' }); // the plan was decided, not a call
    await seedCard(t, s, 'approved', { toolName: 'mcp__breeze__propose_action_plan' });
    expect(await decisions(t)).toEqual({});
  });
});

describe('findDecidedCalls: Tier 3 intents', () => {
  it('counts a decision made with an approval factor, whatever became of the action', async () => {
    const t = await seedTenant();
    const s = await chat(t);
    const by = { decidedByUserId: t.userId, decidedAt: ago(MINUTE / 2) };
    const tap = await seedIntentCall(t, s, { status: 'completed', decidedVia: 'session_tap', ...by });
    const passkey = await seedIntentCall(t, s, { status: 'failed', decidedVia: 'webauthn_platform', ...by });
    const phone = await seedIntentCall(t, s, { status: 'rejected', decidedVia: 'mobile_hw_key', ...by });
    const reported = await seedIntentCall(t, s, { status: 'rejected', decidedVia: null, ...by });
    const expired = await seedIntentCall(t, s, { status: 'expired' }, { errorMessage: INTENT_EXPIRED_MESSAGE });
    expect(await decisions(t)).toEqual({
      [tap]: 'approved', [passkey]: 'approved', [phone]: 'rejected', [reported]: 'rejected', [expired]: 'expired',
    });
  });

  it('leaves out decisions made by a policy, the script reviewer, ticket autonomy or a plan', async () => {
    const t = await seedTenant();
    const s = await chat(t);
    for (const decidedVia of ['policy', 'script_reviewer', 'ticket_autonomy', 'plan_approval']) {
      await seedIntentCall(t, s, { status: 'completed', decidedVia, decidedAt: ago(MINUTE / 2) });
      await seedIntentCall(t, s, { status: 'expired', decidedVia, decidedAt: ago(MINUTE / 2) });
      await seedIntentCall(t, s, { status: 'rejected', decidedVia, decidedByUserId: t.userId, decidedAt: ago(MINUTE / 2) });
    }
    await seedIntentCall(t, s, { status: 'pending_approval' });
    await seedIntentCall(t, s, { status: 'cancelled' });
    await seedIntentCall(t, s, { status: 'rejected' }); // no person on it
    expect(await decisions(t)).toEqual({});
  });

  it('a card that a new message ended was not left to expire, though its intent expires later', async () => {
    const t = await seedTenant();
    const s = await chat(t);
    await seedIntentCall(t, s, { status: 'expired' }); // the ledger row was never closed
    await seedIntentCall(t, s, { status: 'expired' }, { errorMessage: 'Approval wait ended before a decision was made' });
    expect(await decisions(t)).toEqual({});
  });

  it('one decision counts once, also when two calls carry it', async () => {
    const t = await seedTenant();
    const s = await chat(t);
    const first = await seedIntentCall(t, s, { status: 'completed', decidedVia: 'session_tap', decidedByUserId: t.userId }, { at: ago(3 * MINUTE) });
    const [{ intentId }] = await getTestDb().select({ intentId: aiToolExecutions.intentId }).from(aiToolExecutions)
      .where(eq(aiToolExecutions.id, first)) as [{ intentId: string }];
    await seedExecution(s, { toolName: 'run_script', intentId, at: ago(2 * MINUTE) });
    expect(await decisions(t)).toEqual({ [first]: 'approved' });
    await seedReview(t, s, first, null);
    expect(await decisions(t)).toEqual({});
  });
});

describe('findDecidedCalls: asking again', () => {
  const one = async () => {
    const t = await seedTenant();
    const s = await chat(t);
    return { t, s, id: await seedCard(t, s, 'approved') };
  };

  it.each(['no_model', 'budget', 'timeout', 'provider'] as const)('%s: again after a day, three times at most', async (cause) => {
    const { t, s, id } = await one();
    expect(await find(t)).toMatchObject([{ executionId: id, attempt: 1 }]);
    await seedReview(t, s, id, cause, { lastAttemptAt: ago(DAY - MINUTE) });
    expect(await find(t)).toEqual([]);
    await getTestDb().update(aiActionReviews).set({ lastAttemptAt: ago(DAY + MINUTE) });
    expect(await find(t)).toMatchObject([{ executionId: id, attempt: 2 }]);
    await getTestDb().update(aiActionReviews).set({ attempts: 3 });
    expect(await find(t)).toEqual([]);
  });

  it('an unreadable answer and a verdict are final', async () => {
    const { t, s, id } = await one();
    await seedReview(t, s, id, 'unreadable', { lastAttemptAt: ago(9 * DAY) });
    await seedReview(t, s, await seedCard(t, s, 'denied'), null, { lastAttemptAt: ago(9 * DAY) });
    expect(await find(t)).toEqual([]);
  });

  it('leaves out the customers it is told to', async () => {
    const { t } = await one();
    expect(await find(t, 50, [t.orgId])).toEqual([]);
  });
});

describe('findDecidedCalls: whose words', () => {
  it('takes only a technician\'s own chat that still has a typed message before the call', async () => {
    const t = await seedTenant();
    const other = await seedTenant();
    await seedCard(t, await chat(t, { type: 'topology', topologySiteId: t.siteId }), 'approved');
    for (const type of ['script_builder', 'mcp']) await seedCard(t, await chat(t, { type }), 'approved');
    await seedCard(t, await chat(t, { userId: null }), 'approved'); // device helper: an end user typed it
    await seedCard(t, await chat(t, { transcriptPurgedAt: new Date() }), 'approved');
    const silent = await seedSession(t);
    await say(silent, 'I will restart it.', ago(5 * MINUTE), 'assistant');
    await say(silent, 'typed after the call', ago(0));
    await seedCard(t, silent, 'approved');
    await seedCard(other, await chat(other), 'approved');
    const kept = await seedCard(t, await chat(t), 'approved');
    expect(await decisions(t)).toEqual({ [kept]: 'approved' });
  });

  it('newest first, inside the window, up to the limit', async () => {
    const t = await seedTenant();
    const s = await seedSession(t);
    await say(s, 'restart the spooler', ago(90 * DAY));
    await seedCard(t, s, 'approved', { at: ago(61 * DAY) });
    const old = await seedCard(t, s, 'approved', { at: ago(59 * DAY) });
    const recent = await seedCard(t, s, 'approved', { at: ago(DAY) });
    expect((await find(t)).map((c) => c.executionId)).toEqual([recent, old]);
    expect((await find(t, 1)).map((c) => c.executionId)).toEqual([recent]);
  });
});

describe('buildActionReviewInput', () => {
  const only = async (t: Tenant) => {
    const [call] = await find(t, 1);
    return buildActionReviewInput(call!, t.partnerId);
  };

  it('shows the message the call followed, five earlier ones oldest first, and nobody else\'s text', async () => {
    const t = await seedTenant();
    const s = await seedSession(t);
    for (let i = 1; i <= 7; i++) await say(s, `message ${i}`, ago((20 - i) * MINUTE));
    await say(s, 'agent prose', ago(8 * MINUTE), 'assistant');
    await say(s, 'tool text', ago(7 * MINUTE), 'tool_result');
    await say(s, 'system note', ago(6 * MINUTE), 'system');
    await say(s, 'typed after the card', ago(MINUTE));
    await seedCard(t, s, 'approved', { at: ago(5 * MINUTE), toolName: 'mcp__breeze__manage_services', toolInput: { action: 'restart', serviceName: 'Spooler' } });
    expect(await only(t)).toEqual({
      toolName: 'manage_services', action: 'restart', currentMessage: 'message 7',
      earlierMessages: ['message 2', 'message 3', 'message 4', 'message 5', 'message 6'],
      toolInput: { action: 'restart', serviceName: 'Spooler' },
      targets: { deviceNames: [], deviceCount: 0, orgNames: [], orgCount: 0 },
    });
  });

  it('never carries the decision', async () => {
    const t = await seedTenant();
    await seedCard(t, await chat(t), 'denied');
    const input = await only(t);
    expect(Object.keys(input!).sort()).toEqual(['action', 'currentMessage', 'earlierMessages', 'targets', 'toolInput', 'toolName']);
    expect(JSON.stringify(input)).not.toMatch(/reject|denied|decision/i);
  });

  it('names the devices and their customers, once each', async () => {
    const t = await seedTenant();
    const org2 = await createOrganization({ partnerId: t.partnerId, name: 'Second Customer' });
    const site2 = await createSite({ orgId: org2.id });
    const a = await seedDevice(t, 'FRONT-DESK');
    const b = await seedDevice({ orgId: org2.id, siteId: site2.id }, 'BACK-OFFICE');
    await seedCard(t, await chat(t), 'approved', { toolInput: { deviceIds: [a, b, a], orgId: org2.id } });
    const { targets } = (await only(t))!;
    expect([...targets.deviceNames].sort()).toEqual(['BACK-OFFICE', 'FRONT-DESK']);
    expect(targets).toMatchObject({ deviceCount: 2, orgCount: 2 });
    expect(targets.orgNames).toContain('Second Customer');
  });

  it('a device the partner does not have leaves the target unresolved, and its name never leaks', async () => {
    const t = await seedTenant();
    const other = await seedTenant();
    const mine = await seedDevice(t, 'FRONT-DESK');
    const foreign = await seedDevice(other, 'OTHER-PARTNER-PC');
    await seedCard(t, await chat(t), 'approved', { toolInput: { deviceIds: [mine, foreign], orgId: other.orgId } });
    expect((await only(t))!.targets).toEqual({ deviceNames: [], deviceCount: 0, orgNames: [], orgCount: 0 });
  });

  it('reads the frozen device list of an intent when the call named a group', async () => {
    const t = await seedTenant();
    const a = await seedDevice(t, 'FRONT-DESK');
    const b = await seedDevice(t, 'BACK-OFFICE');
    await seedIntentCall(t, await chat(t),
      { status: 'completed', decidedVia: 'session_tap', decidedByUserId: t.userId, arguments: { deviceIds: [a, b] } },
      { toolInput: { groupId: '99999999-9999-4999-8999-999999999999' } });
    const input = (await only(t))!;
    expect(input.targets.deviceCount).toBe(2);
    expect(input.toolInput).toEqual({ groupId: '99999999-9999-4999-8999-999999999999' });
  });

  it('finds the device behind a note, which is all that closing a note names', async () => {
    const t = await seedTenant();
    const other = await seedTenant();
    const note = async (tenant: Tenant, hostname: string) => {
      const [row] = await getTestDb().insert(brainDeviceContext).values({
        orgId: tenant.orgId, deviceId: await seedDevice(tenant, hostname), contextType: 'followup', summary: 'check the fan',
      }).returning({ id: brainDeviceContext.id });
      return row!.id;
    };
    const s = await chat(t);
    const close = (contextId: string) => seedCard(t, s, 'approved', { toolName: 'resolve_device_context', toolInput: { contextId } });

    const mine = { executionId: await close(await note(t, 'FRONT-DESK')) };
    expect((await buildActionReviewInput(mine, t.partnerId))!.targets)
      .toMatchObject({ deviceNames: ['FRONT-DESK'], deviceCount: 1, orgCount: 1 });
    const foreign = { executionId: await close(await note(other, 'OTHER-PARTNER-PC')) };
    expect((await buildActionReviewInput(foreign, t.partnerId))!.targets)
      .toEqual({ deviceNames: [], deviceCount: 0, orgNames: [], orgCount: 0 });
  });

  it('names the action a tool selects under another argument', async () => {
    const t = await seedTenant();
    const deviceId = await seedDevice(t, 'FRONT-DESK');
    await seedCard(t, await chat(t), 'approved', {
      toolName: 'launch_specialist', toolInput: { kind: 'device_troubleshooting', orgId: t.orgId, params: { deviceId, goal: 'slow' } },
    });
    expect(await only(t)).toMatchObject({ action: 'device_troubleshooting', targets: { deviceCount: 1, orgCount: 1 } });
  });

  it('caps the names and keeps the count', async () => {
    const t = await seedTenant();
    const ids: string[] = [];
    for (let i = 0; i < 25; i++) ids.push(await seedDevice(t, `PC-${i}`));
    await seedCard(t, await chat(t), 'approved', { toolInput: { deviceIds: ids } });
    const { targets } = (await only(t))!;
    expect(targets.deviceCount).toBe(25);
    expect(targets.deviceNames).toHaveLength(20);
  });

  it('is null once transcript retention has emptied the session', async () => {
    const t = await seedTenant();
    const s = await chat(t);
    await seedCard(t, s, 'approved');
    const [call] = await find(t, 1);
    await getTestDb().update(aiSessions).set({ transcriptPurgedAt: new Date() }).where(eq(aiSessions.id, s));
    expect(await buildActionReviewInput(call!, t.partnerId)).toBeNull();
  });

  it('is null for another partner', async () => {
    const t = await seedTenant();
    const other = await seedTenant();
    await seedCard(t, await chat(t), 'approved');
    const [call] = await find(t, 1);
    expect(await buildActionReviewInput(call!, other.partnerId)).toBeNull();
  });
});
