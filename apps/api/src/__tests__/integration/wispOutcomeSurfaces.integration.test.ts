/**
 * #12956 W03b Task 9 (B22 view, B25; plan D2 "Approvals views" and "Wording",
 * D11; wave map C8 "Unattended (W03b)") — what a person sees about a Wisp
 * proposal and an unattended attempt, on a live database.
 *
 * Every proposal is created by the REAL `createActionIntent`; candidates are
 * decided by the REAL `intent_created` consumer; deliveries run through the
 * REAL `intent_approved` consumer (`deliverWispUnattended`) against a fake
 * agent socket (`installFakeAgent`). Terminal dispositions the delivery
 * cannot reach without a device are written as session A's terminal tail
 * writes them (`claim`, `endAttempt`: system scope, the lifecycle guard
 * accepting). A person reads through the REAL approvals routes, the REAL
 * concern list and the REAL activity feed.
 *
 * One attempt per world: a second unattended restart on the same device
 * inside a day is refused (B17).
 *
 * Run (per-worktree test stack up):
 *   cd apps/api && npx vitest run --config vitest.integration.config.ts \
 *     src/__tests__/integration/wispOutcomeSurfaces.integration.test.ts
 */
import './setup';
import { getTestDb } from './setup';

import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { Hono } from 'hono';

vi.mock('../../jobs/workerObservability', () => ({ attachWorkerObservability: vi.fn() }));

import { db } from '../../db';
import { actionIntents, wispConcerns } from '../../db/schema';
import { processIntentReleaseJob } from '../../jobs/intentReleaseWorker';
import { reapExpiredIntents } from '../../jobs/intentExpiryReaper';
import { approvalRoutes } from '../../routes/approvals';
import { createAccessToken, type TokenPayload } from '../../services/jwt';
import { buildAgentAuthContext } from '../../services/aiAgents/agentAuthContext';
import { createActionIntent } from '../../services/actionIntents/intentService';
import { listActivity } from '../../services/wisp/activity';
import { listConcernsForCeiling } from '../../services/wisp/concerns';
import { resolveGrantCeiling } from '../../services/wisp/grantAuthority';
import { getOrCreateThread } from '../../services/wisp/threads';
import { reportWispUnattendedAttempt } from '../../services/wisp/actionReports';
import { __setWispDeliveryTestHooks } from '../../services/wisp/unattendedDelivery';
import {
  armActing,
  asSystem,
  claim,
  endAttempt,
  installFakeAgent,
  proposeAndDecide,
  seedApprover,
  seedBaseWorld,
  seedRun,
  setKill,
  withTriggersOff,
  type UnattendedBaseWorld,
} from './wispUnattendedFixtures';

type World = UnattendedBaseWorld & { threadId: string; approver: { roleId: string; email: string } };

const IN_PROGRESS = 'Handled by Wisp under your policy, in progress.';
const UNCONFIRMED = 'Wisp could not confirm whether this restart ran. Unattended restarts are paused here until someone reviews it.';
const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
const CODES = ['manage_services', 'wisp_withdrawn:', 'wisp_not_delivered', 'person:', 'sample:'];

/** Every person-facing string the surfaces produced in this file, scanned at the end of each test. */
let produced: string[] = [];

beforeEach(async () => {
  produced = [];
  await setKill(false);
});

afterEach(() => {
  vi.unstubAllEnvs();
  __setWispDeliveryTestHooks({});
  for (const text of produced) {
    expect(text, text).not.toMatch(UUID_RE);
    for (const code of CODES) expect(text, text).not.toContain(code);
  }
});

afterAll(async () => {
  const relay = await import('../../services/agentCommandRelay');
  await relay.shutdownAgentCommandRelayQueue();
});

async function q<T>(statement: ReturnType<typeof sql>): Promise<T[]> {
  return (await getTestDb().execute(statement)) as unknown as T[];
}

async function world(o: { approver?: boolean } = {}): Promise<World> {
  const w = await seedBaseWorld();
  armActing(w.orgId);
  const approver = o.approver === false ? { roleId: '', email: '' } : await seedApprover(w);
  const thread = await getOrCreateThread(w.grantId);
  return { ...w, threadId: thread.id, approver };
}

async function readIntent(id: string) {
  const [row] = await asSystem(() => db.select().from(actionIntents).where(eq(actionIntents.id, id)).limit(1));
  return row!;
}

async function deviceName(w: World): Promise<string> {
  const [d] = await q<{ display_name: string | null; hostname: string }>(sql`
    SELECT display_name, hostname FROM devices WHERE id = ${w.deviceId}`);
  return d!.display_name || d!.hostname;
}

/** A proposal through the real creation path at `level`, in its own run; not decided. */
async function propose(w: World, level: 'record_only' | 'ask' | 'act_within_policy'): Promise<string> {
  const runId = await seedRun(w);
  const snap = await createActionIntent(
    buildAgentAuthContext(
      { id: w.agentId, orgId: null, partnerId: w.partnerId, name: 'Triage', kind: 'triage' },
      { id: runId, orgId: w.orgId, deviceId: null, deviceSiteId: null },
      { id: w.orgId, partnerId: w.partnerId },
    ),
    {
      toolName: 'manage_services',
      input: { deviceId: w.deviceId, action: 'restart', serviceName: w.serviceName },
      source: 'ai_agent',
      orgId: w.orgId,
      scope: { deviceId: w.deviceId },
      reason: 'Wisp outcome surfaces test',
      wispAssessment: { level, reason: `grant_live:${level}`, ordinal: 0, concernId: null },
    },
  );
  return snap.id;
}

async function authorized(w: World): Promise<string> {
  const intentId = await proposeAndDecide(w);
  expect((await readIntent(intentId)).status).toBe('approved');
  return intentId;
}

// --- the approvals routes, as the approver -------------------------------------

type ApprovalWire = {
  id: string;
  status: string;
  wispHandled: { state: 'in_progress' | 'ended'; sentence: string } | null;
  intentOutcome: { status: string; reason: string | null } | null;
};

async function asApprover(w: World, path: string, method: 'GET' | 'POST' = 'GET', body?: unknown) {
  const payload: Omit<TokenPayload, 'type'> = {
    sub: w.approverId, email: w.approver.email, roleId: w.approver.roleId, orgId: w.orgId,
    partnerId: w.partnerId, scope: 'organization', mfa: true, aep: 1, mep: 1, sid: randomUUID(),
  };
  const app = new Hono();
  app.route('/approvals', approvalRoutes);
  const res = await app.request(`/approvals${path}`, {
    method,
    headers: { Authorization: `Bearer ${await createAccessToken(payload)}`, 'Content-Type': 'application/json' },
    ...(method === 'POST' ? { body: JSON.stringify(body ?? {}) } : {}),
  });
  return { status: res.status, body: (await res.json().catch(() => null)) as Record<string, unknown> | null };
}

async function requestOf(w: World, intentId: string): Promise<string> {
  const [row] = await q<{ id: string }>(sql`SELECT id FROM approval_requests WHERE intent_id = ${intentId} AND user_id = ${w.approverId}`);
  expect(row, 'the approver had a request for the card').toBeDefined();
  return row!.id;
}

async function views(w: World, intentId: string) {
  const requestId = await requestOf(w, intentId);
  const pending = await asApprover(w, '/pending');
  const recent = await asApprover(w, '/pending?view=recent');
  const count = await asApprover(w, '/pending/count');
  const pick = (r: { body: Record<string, unknown> | null }) =>
    ((r.body?.approvals ?? []) as ApprovalWire[]).find((a) => a.id === requestId) ?? null;
  const p = pick(pending);
  const r = pick(recent);
  for (const entry of [p, r]) {
    if (entry?.wispHandled) produced.push(entry.wispHandled.sentence);
    if (entry?.intentOutcome?.reason) produced.push(entry.intentOutcome.reason);
  }
  return { requestId, pending: p, recent: r, count: (count.body as { count: number }).count };
}

// --- the concern card, the activity feed ----------------------------------------

async function concernFor(w: World, intentId: string) {
  const [concern] = await asSystem(() => db.insert(wispConcerns).values({
    partnerId: w.partnerId, orgId: w.orgId, subjectKind: 'device', subjectId: w.deviceId,
    summary: 'The print spooler stopped', severity: 'medium', evidence: { approvalIntentId: intentId },
    raisedByGrantId: w.grantId,
  }).returning({ id: wispConcerns.id }));
  return concern!.id;
}

async function concernProposal(w: World, concernId: string) {
  const ceiling = await resolveGrantCeiling(w.grantId, w.revisionId);
  const list = await listConcernsForCeiling(ceiling);
  const c = list.find((x) => x.id === concernId)!;
  return { approvalIntentId: c.approvalIntentId, proposal: c.proposal };
}

async function activityFor(w: World, intentId: string) {
  const ceiling = await resolveGrantCeiling(w.grantId, w.revisionId);
  const { items } = await listActivity(ceiling, { threadId: w.threadId });
  const item = items.find((i) => i.kind === 'approval' && i.id === intentId);
  expect(item, 'the proposal has a history entry').toBeDefined();
  produced.push(item!.title, item!.detail ?? '');
  return item!;
}

describe('B25: approvals views while a policy-decided attempt is in progress, then once it ends', () => {
  it('approved, then executing: Pending is empty, Recent shows the read-only entry; the needs-action count excludes it; Approve is refused', async () => {
    const w = await world();
    const intentId = await authorized(w);

    const approved = await views(w, intentId);
    expect(approved.pending, 'Pending is empty once policy has won').toBeNull();
    expect(approved.recent?.wispHandled).toEqual({ state: 'in_progress', sentence: IN_PROGRESS });
    expect(approved.count).toBe(0);

    // Approve through the real decide route: refused, nothing changes.
    const approve = await asApprover(w, `/${approved.requestId}/approve`, 'POST');
    expect(approve.status).not.toBe(200);
    expect((await readIntent(intentId)).status).toBe('approved');
    expect((await readIntent(intentId)).decidedByUserId).toBeNull();

    await claim(intentId);
    const executing = await views(w, intentId);
    expect(executing.pending, 'Pending stays empty while the attempt is being sent').toBeNull();
    expect(executing.recent?.wispHandled).toEqual({ state: 'in_progress', sentence: IN_PROGRESS });
    expect(executing.count).toBe(0);

    await endAttempt(intentId, 'dispatched', 'completed');
    const done = await views(w, intentId);
    expect(done.pending).toBeNull();
    const sentence = `Wisp restarted ${w.serviceName} on ${await deviceName(w)}. Checking that it stays running.`;
    expect(done.recent?.wispHandled).toEqual({ state: 'ended', sentence });
    expect(done.recent?.intentOutcome).toMatchObject({ status: 'completed', reason: sentence });
  });

  it('a person-decided card is not marked as handled by Wisp', async () => {
    const w = await world();
    const intentId = await proposeAndDecide(w, { level: 'ask' });
    const v = await views(w, intentId);
    expect(v.pending).not.toBeNull();
    expect(v.pending?.wispHandled).toBeNull();
    expect(v.count).toBe(1);
  });

  it('could not confirm: the Recent entry says so and never "restarted"', async () => {
    const w = await world();
    await installFakeAgent(w);
    const intentId = await authorized(w);
    __setWispDeliveryTestHooks({ resultWaitMs: 1_000 });
    await processIntentReleaseJob({ intentId, eventType: 'intent_approved' });
    expect((await readIntent(intentId)).wispDispatch).toBe('indeterminate');
    const v = await views(w, intentId);
    expect(v.recent?.wispHandled).toEqual({ state: 'ended', sentence: UNCONFIRMED });
    expect(v.recent?.wispHandled?.sentence).not.toMatch(/restarted/);
  }, 30_000);
});

describe('B25 / C8: the concern card wire (proposal.attempt)', () => {
  it('authorised → sent → withdrawn / not sent / unconfirmed; Approve offered only while pending', async () => {
    // Authorised, then sent (claimed).
    const w = await world();
    const intentId = await authorized(w);
    const concernId = await concernFor(w, intentId);
    let card = await concernProposal(w, concernId);
    expect(card.proposal?.attempt).toEqual({ phase: 'authorized', reason: null });
    expect(card.approvalIntentId).toBeNull();
    await claim(intentId);
    card = await concernProposal(w, concernId);
    expect(card.proposal?.attempt).toEqual({ phase: 'sent', reason: null });
    expect(card.approvalIntentId).toBeNull();

    // Withdrawn at the claim: the kill switch engaged since the decision.
    const w2 = await world();
    const withdrawn = await authorized(w2);
    const c2 = await concernFor(w2, withdrawn);
    await setKill(true);
    await processIntentReleaseJob({ intentId: withdrawn, eventType: 'intent_approved' });
    await setKill(false);
    card = await concernProposal(w2, c2);
    expect(card.proposal?.attempt).toEqual({ phase: 'withdrawn', reason: 'kill:engaged' });
    expect(card.approvalIntentId).toBeNull();

    // Not sent: the lease names this process and it holds no connection.
    const w3 = await world();
    await installFakeAgent(w3, { socket: false });
    const notSent = await authorized(w3);
    const c3 = await concernFor(w3, notSent);
    await processIntentReleaseJob({ intentId: notSent, eventType: 'intent_approved' });
    card = await concernProposal(w3, c3);
    expect(card.proposal?.attempt).toEqual({ phase: 'not_sent', reason: null });
    expect(card.proposal?.notRun).toBe('not_sent');

    // Could not confirm.
    const w4 = await world();
    const unconfirmed = await authorized(w4);
    const c4 = await concernFor(w4, unconfirmed);
    await claim(unconfirmed);
    await endAttempt(unconfirmed, 'indeterminate', 'failed');
    card = await concernProposal(w4, c4);
    expect(card.proposal?.attempt).toEqual({ phase: 'unconfirmed', reason: null });
    expect(card.approvalIntentId, 'an unconfirmed attempt never offers Approve or a second restart').toBeNull();

    // A person's card: no attempt, Approve offered while pending.
    const w5 = await world();
    const asked = await proposeAndDecide(w5, { level: 'ask' });
    const c5 = await concernFor(w5, asked);
    card = await concernProposal(w5, c5);
    expect(card.proposal?.attempt).toBeNull();
    expect(card.approvalIntentId).toBe(asked);
  }, 60_000);
});

describe('B25 / D11: every outcome has a durable history entry with its sentence', () => {
  it('Record only, no eligible approver and expiry: closed entries, no live link', async () => {
    const w = await world();
    const recordOnly = await propose(w, 'record_only');
    let item = await activityFor(w, recordOnly);
    expect(item.title).toBe(`Wisp would do: restart ${w.serviceName} on ${await deviceName(w)}`);
    expect(item.detail).toBe('Not sent for approval (Record only)');
    expect(item.href).toBeNull();

    const asked = await propose(w, 'ask');
    await withTriggersOff([sql`
      UPDATE action_intents SET approval_expires_at = now() - interval '1 minute', expires_at = now() - interval '1 minute'
       WHERE id = ${asked}`]);
    await asSystem(() => reapExpiredIntents());
    expect((await readIntent(asked)).status).toBe('expired');
    item = await activityFor(w, asked);
    expect(item.detail).toBe('Nobody decided this in time, so it was not sent.');
    expect(item.href).toBeNull();

    const nobody = await world({ approver: false });
    await getTestDb().execute(sql`
      DELETE FROM role_permissions rp USING partner_users pu, permissions p
       WHERE pu.user_id = ${nobody.grantorId} AND rp.role_id = pu.role_id AND rp.permission_id = p.id
         AND p.resource = 'devices'`);
    const closed = await propose(nobody, 'act_within_policy');
    expect((await readIntent(closed)).errorCode).toMatch(/^no_eligible_approvers/);
    item = await activityFor(nobody, closed);
    expect(item.detail).toBe('Nobody here could approve this, so it was not sent.');
    expect(item.href).toBeNull();
  });

  it('past its decide-by deadline, before the reaper runs: the card offers no review and the entry no live link (database time)', async () => {
    // The intent's deadline has passed; the reaper has not yet expired it.
    const w = await world();
    const lapsed = await proposeAndDecide(w, { level: 'ask' });
    const c1 = await concernFor(w, lapsed);
    expect((await concernProposal(w, c1)).approvalIntentId, 'reviewable while live').toBe(lapsed);
    expect((await activityFor(w, lapsed)).href).toBe(`/approvals#intent-${lapsed}`);
    await withTriggersOff([sql`
      UPDATE action_intents SET approval_expires_at = clock_timestamp() - interval '1 second' WHERE id = ${lapsed}`]);
    expect((await readIntent(lapsed)).status).toBe('pending_approval');
    expect((await concernProposal(w, c1)).approvalIntentId).toBeNull();
    let item = await activityFor(w, lapsed);
    expect(item.href).not.toBe(`/approvals#intent-${lapsed}`);
    expect(item.detail).toBe('Nobody decided this in time, so it was not sent.');

    // The intent's deadline is live but no person's request is: nothing to review either.
    const w2 = await world();
    const unasked = await proposeAndDecide(w2, { level: 'ask' });
    const c2 = await concernFor(w2, unasked);
    await withTriggersOff([sql`
      UPDATE approval_requests SET expires_at = clock_timestamp() - interval '1 second' WHERE intent_id = ${unasked}`]);
    expect((await concernProposal(w2, c2)).approvalIntentId).toBeNull();
    item = await activityFor(w2, unasked);
    expect(item.href).not.toBe(`/approvals#intent-${unasked}`);
  });

  it('a pending card links to the approvals inbox; once policy wins, the entry says so and offers no live link', async () => {
    const w = await world();
    const intentId = await proposeAndDecide(w, { decide: false });
    let item = await activityFor(w, intentId);
    expect(item.href).toBe(`/approvals#intent-${intentId}`);
    await processIntentReleaseJob({ intentId, eventType: 'intent_created' });
    expect((await readIntent(intentId)).status).toBe('approved');
    item = await activityFor(w, intentId);
    expect(item.detail).toBe(IN_PROGRESS);
    expect(item.href).toBeNull();
    await claim(intentId);
    item = await activityFor(w, intentId);
    expect(item.detail).toBe(IN_PROGRESS);
    expect(item.title).not.toMatch(/restarted/);
  });

  it('withdrawn, not sent, could not confirm, completed, failed: each with its D11 sentence', async () => {
    // Withdrawn.
    const w1 = await world();
    const withdrawn = await authorized(w1);
    await setKill(true);
    await processIntentReleaseJob({ intentId: withdrawn, eventType: 'intent_approved' });
    await setKill(false);
    let item = await activityFor(w1, withdrawn);
    expect(item.detail).toBe(
      `Wisp did not restart ${w1.serviceName} on ${await deviceName(w1)}: the emergency stop for AI agents was used.`,
    );

    // Not sent.
    const w2 = await world();
    await installFakeAgent(w2, { socket: false });
    const notSent = await authorized(w2);
    await processIntentReleaseJob({ intentId: notSent, eventType: 'intent_approved' });
    item = await activityFor(w2, notSent);
    expect(item.detail).toBe(`Wisp did not restart ${w2.serviceName} on ${await deviceName(w2)}: the device could not be reached.`);

    // Could not confirm: no device result, so never "restarted".
    const w3 = await world();
    const unconfirmed = await authorized(w3);
    await claim(unconfirmed);
    await endAttempt(unconfirmed, 'indeterminate', 'failed');
    item = await activityFor(w3, unconfirmed);
    expect(item.detail).toBe(UNCONFIRMED);
    expect(`${item.title} ${item.detail}`).not.toMatch(/restarted/);

    // Completed with a device result.
    const w4 = await world();
    const completed = await authorized(w4);
    await claim(completed);
    await endAttempt(completed, 'dispatched', 'completed');
    item = await activityFor(w4, completed);
    expect(item.detail).toBe(`Wisp restarted ${w4.serviceName} on ${await deviceName(w4)}. Checking that it stays running.`);
    expect(item.title).toBe(`Handled by Wisp: restart ${w4.serviceName} on ${await deviceName(w4)}`);

    // Failed on the device.
    const w5 = await world();
    const failed = await authorized(w5);
    await claim(failed);
    await endAttempt(failed, 'dispatched', 'failed');
    item = await activityFor(w5, failed);
    expect(item.detail).toBe(`Wisp's restart of ${w5.serviceName} on ${await deviceName(w5)} failed.`);
  }, 60_000);
});

describe('D11: "Wisp restarted" only with a device result, on every surface', () => {
  it('an attempt still being sent and one that could not be confirmed never read as restarted (post, activity, approvals)', async () => {
    const w = await world();
    const intentId = await authorized(w);
    await claim(intentId);
    await endAttempt(intentId, 'indeterminate', 'failed');
    await reportWispUnattendedAttempt(intentId);
    const [post] = await q<{ title: string; body: string | null; sections: Array<{ heading: string; lines: string[] }> }>(sql`
      SELECT title, body, sections FROM wisp_thread_posts WHERE kind = 'action_report' AND dedupe_key LIKE ${`%${intentId}%`}`);
    const postText = [post!.title, post!.body ?? '', ...post!.sections.flatMap((s) => [s.heading, ...s.lines])];
    produced.push(...postText);
    expect(postText.join(' ')).not.toMatch(/restarted/i);
    const item = await activityFor(w, intentId);
    expect(`${item.title} ${item.detail}`).not.toMatch(/restarted/i);
    const v = await views(w, intentId);
    expect(v.recent?.wispHandled?.sentence).not.toMatch(/restarted/i);
  });
});
