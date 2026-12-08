/**
 * #12956 W03b Task 5 (B1–B4, B16 decision half, B28 event shapes; plan D2,
 * D4, D4a; wave map C11 "The decision") — card first, then the decision, on a
 * live database.
 *
 * Every proposal is created by the REAL `createActionIntent` (the agent's
 * auth, `wispAssessment` input, as the finalizer calls it), published by the
 * REAL outbox publisher step (`publishOutboxRows`, run once inline) and
 * consumed by the REAL `processIntentReleaseJob` with the data the publisher
 * enqueued. Test doubles, each passing through unless a case arms it:
 *  - the BullMQ queue (`createInstrumentedQueue`): records each enqueued job
 *    instead of sending it to Redis, so the case can hand the job's data to
 *    the consumer;
 *  - `readWispServiceObservation`: a case can make it throw (a read fault in
 *    the middle of the evaluation).
 * A person decides through the REAL approvals route (which runs the real
 * `decideApprovalRequest`). Races are forced with the decision's test hooks
 * (`__setWispDecisionTestHooks`), never with sleeps standing in for order.
 *
 * Times are the database's. A proposal is aged by moving its stored
 * `created_at` back with triggers suppressed for that one statement
 * (`withTriggersOff`, as Task 4's fixtures move stored times), since a test
 * cannot wait two minutes.
 *
 * Per-test fixtures (`./setup` truncates the tenant tables before each test).
 */
import './setup';
import { getTestDb } from './setup';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { Hono } from 'hono';

const h = vi.hoisted(() => ({
  jobs: [] as Array<{ queue: string; name: string; data: Record<string, unknown>; opts: Record<string, unknown> | undefined }>,
  observationFault: null as null | Error,
}));

vi.mock('../../services/bullmqQueue', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/bullmqQueue')>();
  return {
    ...actual,
    createInstrumentedQueue: (queue: string) => ({
      name: queue,
      add: async (name: string, data: Record<string, unknown>, opts?: Record<string, unknown>) => {
        h.jobs.push({ queue, name, data, opts });
        return { id: opts?.jobId ?? randomUUID(), name, data };
      },
      close: async () => undefined,
      on: () => undefined,
    }),
  };
});
vi.mock('../../services/wisp/serviceObservation', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/wisp/serviceObservation')>();
  return {
    ...actual,
    readWispServiceObservation: async (...args: Parameters<typeof actual.readWispServiceObservation>) => {
      if (h.observationFault) throw h.observationFault;
      return actual.readWispServiceObservation(...args);
    },
  };
});

import { db } from '../../db';
import { actionIntents } from '../../db/schema';
import { buildAgentAuthContext } from '../../services/aiAgents/agentAuthContext';
import { createActionIntent } from '../../services/actionIntents/intentService';
import { PolicyDecisionTransientError } from '../../services/actionIntents/policyDecide';
import { publishOutboxRows } from '../../jobs/intentOutboxPublisher';
import { processIntentReleaseJob } from '../../jobs/intentReleaseWorker';
import { approvalRoutes } from '../../routes/approvals';
import { createAccessToken, type TokenPayload } from '../../services/jwt';
import { POLICY_DECIDABLE_TIER3_VERSION } from '../../services/actionIntents/policyDecidable';
import {
  __setWispDecisionTestHooks,
  authorizeWispIntent,
  decideWispUnattended,
} from '../../services/wisp/unattendedDecision';
import { wispUnattendedAuditId } from '../../services/wisp/unattendedAudit';
import {
  armActing,
  asSystem,
  checkRow,
  reserve,
  runSql,
  seedApprover,
  seedBaseWorld,
  seedRun,
  seedStandingInstruction,
  withTriggersOff,
  type UnattendedBaseWorld,
  type WorldOptions,
} from './wispUnattendedFixtures';

type Level = 'record_only' | 'ask' | 'act_within_policy';
type World = UnattendedBaseWorld & { approver: { roleId: string; email: string } };

const SECOND_SERVICE = 'W32Time';

beforeEach(() => {
  h.jobs.length = 0;
  h.observationFault = null;
});

afterEach(() => {
  vi.unstubAllEnvs();
  __setWispDecisionTestHooks({});
});

async function world(opts: WorldOptions & { approver?: boolean } = {}): Promise<World> {
  const w = await seedBaseWorld(opts);
  armActing(w.orgId);
  const approver = opts.approver === false ? { roleId: '', email: '' } : await seedApprover(w);
  return { ...w, approver };
}

function agentAuth(w: UnattendedBaseWorld, runId: string) {
  return buildAgentAuthContext(
    { id: w.agentId, orgId: null, partnerId: w.partnerId, name: 'Triage', kind: 'triage' },
    { id: runId, orgId: w.orgId, deviceId: null, deviceSiteId: null },
    { id: w.orgId, partnerId: w.partnerId },
  );
}

/** One assessment proposal to restart a service, through the real createActionIntent. */
async function propose(
  w: UnattendedBaseWorld,
  o: { level?: Level; serviceName?: string; runId?: string; ordinal?: number } = {},
) {
  const level = o.level ?? 'act_within_policy';
  const serviceName = o.serviceName ?? w.serviceName;
  return createActionIntent(agentAuth(w, o.runId ?? w.runId), {
    toolName: 'manage_services',
    input: { deviceId: w.deviceId, action: 'restart', serviceName },
    source: 'ai_agent',
    orgId: w.orgId,
    scope: { deviceId: w.deviceId },
    reason: 'Wisp card-first test',
    wispAssessment: { level, reason: `grant_live:${level}`, ordinal: o.ordinal ?? 0, concernId: null },
  });
}

/** The real publisher step, once; then the job it enqueued for this intent's creation event. */
async function publishCreated(intentId: string): Promise<{ intentId: string; eventType: 'intent_created' }> {
  await publishOutboxRows();
  const job = h.jobs.find((j) => j.data.intentId === intentId && j.data.eventType === 'intent_created');
  expect(job, 'the publisher enqueued the creation event').toBeDefined();
  return job!.data as { intentId: string; eventType: 'intent_created' };
}

/** Publish, then hand the published job's data to the real consumer. */
async function deliver(intentId: string) {
  const data = await publishCreated(intentId);
  await processIntentReleaseJob(data);
  return data;
}

async function readIntent(id: string) {
  const [row] = await asSystem(() => db.select().from(actionIntents).where(eq(actionIntents.id, id)).limit(1));
  return row!;
}

async function q<T>(statement: ReturnType<typeof sql>): Promise<T[]> {
  return (await getTestDb().execute(statement)) as unknown as T[];
}

const ledger = (intentId: string) =>
  q<{ id: string; run_id: string; source: string; device_id: string; agent_id: string; partner_id: string; org_id: string }>(sql`
    SELECT id, run_id, source, device_id, agent_id, partner_id, org_id FROM ai_unattended_exposure WHERE intent_id = ${intentId}`);
const runLedger = (runId: string) => q<{ id: string; intent_id: string | null }>(sql`
  SELECT id, intent_id FROM ai_unattended_exposure WHERE run_id = ${runId}`);
const approvals = (intentId: string) => q<{ id: string; user_id: string; status: string; decided_at: string | null }>(sql`
  SELECT id, user_id, status, decided_at FROM approval_requests WHERE intent_id = ${intentId} ORDER BY created_at, id`);
const outbox = async (intentId: string) =>
  (await q<{ event_type: string }>(sql`SELECT event_type FROM intent_outbox WHERE intent_id = ${intentId}`)).map((r) => r.event_type).sort();
const policyAudit = (intentId: string) => q<{
  id: string; action: string; resource_type: string; actor_type: string; actor_id: string; initiated_by: string | null;
  org_id: string; details: Record<string, unknown>;
}>(sql`
  SELECT id, action, resource_type, actor_type::text, actor_id, initiated_by::text, org_id, details
    FROM audit_logs WHERE resource_id = ${intentId} AND initiated_by = 'policy'`);
const approverNotifications = async (intentId: string) =>
  Number((await q<{ n: string }>(sql`SELECT count(*)::text AS n FROM user_notifications WHERE dedupe_key = ${`intent-approval:${intentId}`}`))[0]!.n);

/** Moves the proposal's stored creation time `seconds` into the past (database clock). */
async function age(intentId: string, seconds: number): Promise<void> {
  await withTriggersOff([sql`
    UPDATE action_intents SET created_at = clock_timestamp() - make_interval(secs => ${seconds}::double precision)
     WHERE id = ${intentId}`]);
}

/** A person decides their own approval request through the real approvals route. */
async function personDecides(w: World, intentId: string, decision: 'approve' | 'deny'): Promise<{ status: number; body: unknown }> {
  const [request] = await q<{ id: string }>(sql`
    SELECT id FROM approval_requests WHERE intent_id = ${intentId} AND user_id = ${w.approverId}`);
  expect(request, 'the approver has a request for the card').toBeDefined();
  const payload: Omit<TokenPayload, 'type'> = {
    sub: w.approverId, email: w.approver.email, roleId: w.approver.roleId, orgId: w.orgId,
    partnerId: w.partnerId, scope: 'organization', mfa: true, aep: 1, mep: 1, sid: randomUUID(),
  };
  const app = new Hono();
  app.route('/approvals', approvalRoutes);
  const res = await app.request(`/approvals/${request!.id}/${decision}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${await createAccessToken(payload)}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(decision === 'deny' ? { reason: 'not now' } : {}),
  });
  return { status: res.status, body: await res.json().catch(() => null) };
}

interface Gate {
  /** Resolves once the decision reached the hook. */
  reached: Promise<void>;
  /** Lets the decision continue. */
  release: () => void;
  /** The hook itself. */
  hook: () => Promise<void>;
}

function gate(): Gate {
  let markReached!: () => void;
  let release!: () => void;
  const reached = new Promise<void>((r) => { markReached = r; });
  const released = new Promise<void>((r) => { release = r; });
  return { reached, release, hook: async () => { markReached(); await released; } };
}

/** Waits until some backend waits on a row lock (the person's decide behind the decision). */
async function untilALockWait(): Promise<void> {
  for (let i = 0; i < 100; i += 1) {
    const [row] = await q<{ n: string }>(sql`
      SELECT count(*)::text AS n FROM pg_stat_activity
       WHERE datname = current_database() AND wait_event_type = 'Lock' AND pid <> pg_backend_pid()`);
    if (Number(row!.n) > 0) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error('no backend ever waited on a lock');
}

/** The person's card exactly as wave 3a left it: nothing decided, nothing reserved, nothing audited. */
async function expectUntouchedCard(intentId: string): Promise<void> {
  const row = await readIntent(intentId);
  expect(row.status).toBe('pending_approval');
  expect(row.policyDecisionState).toBe('human_required');
  expect(row.wispUnattendedReason).toBeNull();
  expect(row.wispDecisionPromotionId).toBeNull();
  expect(row.decidedVia).toBeNull();
  expect(await ledger(intentId)).toEqual([]);
  expect((await approvals(intentId)).every((a) => a.status === 'pending')).toBe(true);
  expect(await outbox(intentId)).toEqual(['intent_created']);
  expect(await policyAudit(intentId)).toEqual([]);
}

async function expectAuthorized(w: World, intentId: string): Promise<void> {
  const row = await readIntent(intentId);
  expect(row).toMatchObject({
    status: 'approved',
    policyDecisionState: 'authorized',
    decidedVia: 'policy',
    decidedByUserId: null,
    decidedAssuranceLevel: null,
    wispUnattendedReason: 'authorized',
    wispDecisionPromotionId: w.promotionId,
    policyAuthorizationKey: 'manage_services:restart',
  });
  const [ledgerRow, ...more] = await ledger(intentId);
  expect(more).toEqual([]);
  expect(row.policyReservationId).toBe(ledgerRow!.id);
}

describe('card first: the creation event decides from the committed row (B1)', () => {
  it('candidate decided: approved by policy within the window, requests closed, one audit row, approvers notified first', async () => {
    const w = await world();
    const snap = await propose(w);
    expect(snap.status).toBe('pending_approval');
    // Creation is wave 3a's card: human_required, requests fanned out, approvers notified, the event written.
    const created = await readIntent(snap.id);
    expect(created).toMatchObject({ policyDecisionState: 'human_required', assessmentAutonomy: 'act_within_policy', wispUnattendedReason: null });
    expect((await approvals(snap.id)).length).toBeGreaterThan(0);
    expect(await approverNotifications(snap.id)).toBeGreaterThan(0);
    expect(await outbox(snap.id)).toEqual(['intent_created']);

    await deliver(snap.id);

    await expectAuthorized(w, snap.id);
    const row = await readIntent(snap.id);
    const [times] = await q<{ lease: string; after_create: boolean; not_future: boolean }>(sql`
      SELECT extract(epoch FROM (release_by - decided_at))::text AS lease,
             decided_at >= created_at AS after_create,
             decided_at <= clock_timestamp() AS not_future
        FROM action_intents WHERE id = ${snap.id}`);
    expect(Number(times!.lease)).toBe(120);
    expect(times!.after_create).toBe(true);
    expect(times!.not_future).toBe(true);
    expect(row.policySnapshotDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(row.policyClassificationVersion).toBeGreaterThan(0);

    const [res] = await ledger(snap.id);
    expect(res).toMatchObject({ run_id: w.runId, source: 'policy_intent', device_id: w.deviceId, agent_id: w.agentId, partner_id: w.partnerId, org_id: w.orgId });

    const reqs = await approvals(snap.id);
    expect(reqs.length).toBeGreaterThan(0);
    expect(reqs.every((r) => r.status === 'expired' && r.decided_at !== null)).toBe(true);
    expect(await outbox(snap.id)).toEqual(['intent_approved', 'intent_created']);

    const audit = await policyAudit(snap.id);
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({
      id: wispUnattendedAuditId(snap.id, 'decision', 'authorized'),
      action: 'action_intent.approved',
      resource_type: 'action_intent',
      actor_type: 'ai_agent',
      actor_id: '00000000-0000-0000-0000-000000000000',
      initiated_by: 'policy',
      org_id: w.orgId,
    });
    expect(audit[0]!.details).toMatchObject({
      decidedVia: 'policy', outcome: 'authorized', agentId: w.agentId, grantorUserId: w.grantorId, grantId: w.grantId,
      grantRevisionId: w.revisionId, runId: w.runId, level: 'act_within_policy', promotionId: w.promotionId,
      reservationId: res!.id, subject: { deviceId: w.deviceId, serviceName: w.serviceName },
      policySnapshotDigest: row.policySnapshotDigest,
      decisionTime: { auditOnly: true },
    });
  });

  it('the event published by the W03a publisher shape ({intentId, eventType}) is decided the same', async () => {
    const w = await world();
    const snap = await propose(w);
    const data = await publishCreated(snap.id);
    // The publisher is unchanged: exactly the two ids travel, nothing about the level.
    expect(Object.keys(data).sort()).toEqual(['eventType', 'intentId']);
    expect(h.jobs.find((j) => j.data.intentId === snap.id)!.opts).toMatchObject({ jobId: `intent-intent_created-${snap.id}` });
    // An event built by hand in that shape (an older publisher) reaches the same decision.
    await processIntentReleaseJob({ intentId: snap.id, eventType: 'intent_created' });
    await expectAuthorized(w, snap.id);
  });

  it('candidacy is the recorded level, not the live grant: an act_within_policy card under a grant lowered to Ask is decided and refused grant:level', async () => {
    const w = await world();
    const snap = await propose(w);
    // The grantor's own lowering, as system scope may write it (the column is guarded against anyone else).
    await asSystem(() => db.execute(sql`UPDATE wisp_grants SET assessment_autonomy = 'ask' WHERE id = ${w.grantId}`));
    await deliver(snap.id);
    const row = await readIntent(snap.id);
    expect(row.status).toBe('pending_approval');
    expect(row.wispUnattendedReason).toBe('person:grant:level');
  });

  it('Record only keeps its closed outcome: no event, nothing to decide', async () => {
    const w = await world();
    const snap = await propose(w, { level: 'record_only' });
    const row = await readIntent(snap.id);
    expect(row.status).toBe('cancelled');
    expect(row.errorCode).toBe('wisp_record_only');
    await publishOutboxRows();
    expect(h.jobs.filter((j) => j.data.intentId === snap.id)).toEqual([]);
    await processIntentReleaseJob({ intentId: snap.id, eventType: 'intent_created' });
    expect(await readIntent(snap.id)).toMatchObject({ status: 'cancelled', wispUnattendedReason: null, decidedVia: null });
    expect(await ledger(snap.id)).toEqual([]);
  });

  it('no eligible approver keeps its closed outcome: the creation event changes nothing', async () => {
    const w = await world({ approver: false });
    // Nobody may decide it: an agent proposal's approvers need the action's
    // own permission over the target, and the only member holding one (the
    // grantor's partner role) loses its device permissions.
    await getTestDb().execute(sql`
      DELETE FROM role_permissions rp USING partner_users pu, permissions p
       WHERE pu.user_id = ${w.grantorId} AND rp.role_id = pu.role_id AND rp.permission_id = p.id
         AND p.resource = 'devices'`);
    const snap = await propose(w);
    const before = await readIntent(snap.id);
    expect(before.status).toBe('cancelled');
    expect(before.errorCode).toMatch(/^no_eligible_approvers/);
    await publishOutboxRows();
    const created = h.jobs.find((j) => j.data.intentId === snap.id && j.data.eventType === 'intent_created');
    if (created) await processIntentReleaseJob(created.data as { intentId: string; eventType: 'intent_created' });
    expect(await decideWispUnattended(snap.id)).toBe('not_candidate');
    const after = await readIntent(snap.id);
    expect(after).toMatchObject({ status: 'cancelled', errorCode: before.errorCode, wispUnattendedReason: null, decidedVia: null });
    expect(await ledger(snap.id)).toEqual([]);
    expect(await policyAudit(snap.id)).toEqual([]);
  });
});

describe('one compare-and-set decides: a person racing the decision (B2)', () => {
  async function racedCard() {
    const w = await world();
    const snap = await propose(w);
    await publishCreated(snap.id);
    return { w, intentId: snap.id };
  }

  it.each(['approve', 'deny'] as const)('the person decides (%s) first: the policy loses, the person\'s writes stand', async (decision) => {
    const { w, intentId } = await racedCard();
    const g = gate();
    __setWispDecisionTestHooks({ afterLocks: g.hook });
    const policy = processIntentReleaseJob({ intentId, eventType: 'intent_created' });
    await g.reached;
    const person = await personDecides(w, intentId, decision);
    expect(person.status, JSON.stringify(person.body)).toBe(200);
    g.release();
    await policy;

    const row = await readIntent(intentId);
    expect(row.status).toBe(decision === 'approve' ? 'approved' : 'rejected');
    expect(row.decidedByUserId).toBe(w.approverId);
    expect(row.decidedVia).not.toBe('policy');
    expect(row.policyDecisionState).toBe('human_required');
    expect(row.wispUnattendedReason).toBeNull();
    expect(row.wispDecisionPromotionId).toBeNull();
    expect(row.policyReservationId).toBeNull();
    expect(await ledger(intentId)).toEqual([]);
    expect(await policyAudit(intentId)).toEqual([]);
    const own = (await approvals(intentId)).find((a) => a.user_id === w.approverId)!;
    expect(own.status).toBe(decision === 'approve' ? 'approved' : 'denied');
    expect(await outbox(intentId)).toEqual(
      decision === 'approve' ? ['intent_approved', 'intent_created'] : ['intent_created', 'intent_rejected'],
    );
  });

  it('the policy decides first, the person after: the person is refused by their own compare-and-set, the policy\'s writes stand', async () => {
    const { w, intentId } = await racedCard();
    const g = gate();
    __setWispDecisionTestHooks({ beforeAuthorize: g.hook });
    const policy = processIntentReleaseJob({ intentId, eventType: 'intent_created' });
    await g.reached;
    // The person's decide reads their pending request, then waits on the intent row the decision holds.
    const person = personDecides(w, intentId, 'approve');
    await untilALockWait();
    g.release();
    await policy;
    const answer = await person;
    expect(answer.status, JSON.stringify(answer.body)).not.toBe(200);

    await expectAuthorized(w, intentId);
    const own = (await approvals(intentId)).find((a) => a.user_id === w.approverId)!;
    expect(own.status).toBe('expired');
    expect(await outbox(intentId)).toEqual(['intent_approved', 'intent_created']);
    expect(await policyAudit(intentId)).toHaveLength(1);
  });

  it('the window closes during the decision (119 s at the locked check, the final statement 2 s later): nothing authorised, the reservation rolled back', async () => {
    const { w, intentId } = await racedCard();
    __setWispDecisionTestHooks({ beforeAuthorize: () => new Promise((r) => setTimeout(r, 2_000)) });
    await age(intentId, 119);
    expect(await decideWispUnattended(intentId)).toBe('lost');
    const row = await readIntent(intentId);
    expect(row.status).toBe('pending_approval');
    expect(row.wispUnattendedReason).toBeNull();
    expect(await ledger(intentId)).toEqual([]);
    expect(await runLedger(w.runId)).toEqual([]);
    expect(await policyAudit(intentId)).toEqual([]);
    expect(await outbox(intentId)).toEqual(['intent_created']);
  });
});

describe('decision window and finality (B3)', () => {
  it('refusal recorded, event redelivered: no authorisation, even once the cause is gone', async () => {
    const w = await world({ orgNames: ['SomethingElse'] });
    const snap = await propose(w);
    const data = await deliver(snap.id);
    const refused = await readIntent(snap.id);
    expect(refused.status).toBe('pending_approval');
    expect(refused.wispUnattendedReason).toBe('person:policy:service_not_listed');
    // The cause goes away; the job is delivered again (BullMQ redelivery): final.
    await getTestDb().execute(sql`
      UPDATE ai_agents SET act_assets = ${JSON.stringify({ wispActAllowed: true, wispRestartServiceNames: [w.serviceName] })}::jsonb
       WHERE id = ${(await q<{ id: string }>(sql`SELECT id FROM ai_agents WHERE org_id = ${w.orgId}`))[0]!.id}`);
    await processIntentReleaseJob(data);
    await processIntentReleaseJob(data);
    const after = await readIntent(snap.id);
    expect(after.status).toBe('pending_approval');
    expect(after.wispUnattendedReason).toBe('person:policy:service_not_listed');
    expect(await ledger(snap.id)).toEqual([]);
    expect(await policyAudit(snap.id)).toEqual([]);
  });

  it('read fault: nothing recorded, rethrown for a retry; the retry inside the window with good reads authorises', async () => {
    const w = await world();
    const snap = await propose(w);
    const data = await publishCreated(snap.id);
    h.observationFault = new Error('observation read failed');
    await expect(processIntentReleaseJob(data)).rejects.toBeInstanceOf(PolicyDecisionTransientError);
    await expectUntouchedCard(snap.id);
    h.observationFault = null;
    await processIntentReleaseJob(data);
    await expectAuthorized(w, snap.id);
  });

  it('the refusal write fails to commit: rolled back, and the retry evaluates afresh', async () => {
    const w = await world({ orgNames: ['SomethingElse'] });
    const snap = await propose(w);
    const data = await publishCreated(snap.id);
    __setWispDecisionTestHooks({ afterRefusalWrite: () => { throw new Error('commit failed'); } });
    await expect(processIntentReleaseJob(data)).rejects.toBeInstanceOf(PolicyDecisionTransientError);
    await expectUntouchedCard(snap.id);
    // Afresh: the cause is gone by the retry, and the retry decides from scratch.
    __setWispDecisionTestHooks({});
    await getTestDb().execute(sql`
      UPDATE ai_agents SET act_assets = ${JSON.stringify({ wispActAllowed: true, wispRestartServiceNames: [w.serviceName] })}::jsonb
       WHERE org_id = ${w.orgId}`);
    await processIntentReleaseJob(data);
    await expectAuthorized(w, snap.id);
  });

  it('event delivered 121 s after creation: nothing', async () => {
    const w = await world();
    const snap = await propose(w);
    const data = await publishCreated(snap.id);
    await age(snap.id, 121);
    await processIntentReleaseJob(data);
    expect(await decideWispUnattended(snap.id)).toBe('not_candidate');
    await expectUntouchedCard(snap.id);
  });

  it('a creation event from before a switch-off, delivered after re-arming: nothing', async () => {
    const w = await world();
    const snap = await propose(w);
    const data = await publishCreated(snap.id);
    vi.stubEnv('BREEZE_WISP_ASSESSMENT_ACT_ENABLED', 'false');
    await processIntentReleaseJob(data);
    await expectUntouchedCard(snap.id);
    await age(snap.id, 121);
    armActing(w.orgId);
    await processIntentReleaseJob(data);
    await expectUntouchedCard(snap.id);
  });
});

describe('Ask is never evaluated for acting: the sample (B4)', () => {
  it('an Ask row with everything else passing is sampled level:recorded, still the person\'s card', async () => {
    const w = await world();
    const snap = await propose(w, { level: 'ask' });
    await deliver(snap.id);
    const row = await readIntent(snap.id);
    expect(row.status).toBe('pending_approval');
    expect(row.policyDecisionState).toBe('human_required');
    expect(row.wispUnattendedReason).toBe('sample:level:recorded');
    expect(row.wispDecisionPromotionId).toBeNull();
    expect(await ledger(snap.id)).toEqual([]);
    expect((await approvals(snap.id)).every((a) => a.status === 'pending')).toBe(true);
    expect(await outbox(snap.id)).toEqual(['intent_created']);
    expect(await policyAudit(snap.id)).toEqual([]);
  });

  it('an Ask row with a second failing term records that term\'s reason', async () => {
    const w = await world({ orgNames: ['SomethingElse'] });
    const snap = await propose(w, { level: 'ask' });
    await deliver(snap.id);
    expect((await readIntent(snap.id)).wispUnattendedReason).toBe('sample:policy:service_not_listed');
  });

  it('a fast human decision before the sample: not sampled', async () => {
    const w = await world();
    const snap = await propose(w, { level: 'ask' });
    const data = await publishCreated(snap.id);
    expect((await personDecides(w, snap.id, 'approve')).status).toBe(200);
    await processIntentReleaseJob(data);
    const row = await readIntent(snap.id);
    expect(row.status).toBe('approved');
    expect(row.wispUnattendedReason).toBeNull();
  });

  it('a human decision between the sample\'s evaluation and its write: not sampled (no lock is held to stop the person)', async () => {
    const w = await world();
    const snap = await propose(w, { level: 'ask' });
    await publishCreated(snap.id);
    const g = gate();
    __setWispDecisionTestHooks({ beforeSampleWrite: g.hook });
    const sample = decideWispUnattended(snap.id);
    await g.reached;
    expect((await personDecides(w, snap.id, 'approve')).status).toBe(200);
    g.release();
    expect(await sample).toBe('not_sampled');
    const row = await readIntent(snap.id);
    expect(row.status).toBe('approved');
    expect(row.decidedByUserId).toBe(w.approverId);
    expect(row.wispUnattendedReason).toBeNull();
  });
});

describe('the sample records once: the first recorded reason stands (B4)', () => {
  it('two samples race; the one that evaluated first but writes last records nothing', async () => {
    const w = await world({ orgNames: ['SomethingElse'] });
    const snap = await propose(w, { level: 'ask' });
    await publishCreated(snap.id);
    const g = gate();
    let calls = 0;
    __setWispDecisionTestHooks({ beforeSampleWrite: async () => { calls += 1; if (calls === 1) await g.hook(); } });
    // The first sample evaluates while the service is not listed, then pauses before its write.
    const first = decideWispUnattended(snap.id);
    await g.reached;
    // The cause goes away; a second delivery samples the row first.
    await getTestDb().execute(sql`
      UPDATE ai_agents SET act_assets = ${JSON.stringify({ wispActAllowed: true, wispRestartServiceNames: [w.serviceName] })}::jsonb
       WHERE org_id = ${w.orgId}`);
    expect(await decideWispUnattended(snap.id)).toBe('sampled');
    g.release();
    expect(await first).toBe('not_sampled');
    expect((await readIntent(snap.id)).wispUnattendedReason).toBe('sample:level:recorded');
  });
});

describe('one attempt per run, its own reservation reused (B16, decision half)', () => {
  it('a run that already has another countable ledger row: person:run:slot_used', async () => {
    const w = await world();
    await reserve(w, { runId: w.runId, deviceId: w.deviceId, intentId: null });
    const snap = await propose(w);
    await deliver(snap.id);
    const row = await readIntent(snap.id);
    expect(row.status).toBe('pending_approval');
    expect(row.wispUnattendedReason).toBe('person:run:slot_used');
    expect(await ledger(snap.id)).toEqual([]);
  });

  it('redelivery after a committed decision: no second reservation, no second audit row', async () => {
    const w = await world();
    const snap = await propose(w);
    const data = await deliver(snap.id);
    await expectAuthorized(w, snap.id);
    await processIntentReleaseJob(data);
    await processIntentReleaseJob(data);
    expect(await runLedger(w.runId)).toHaveLength(1);
    expect(await policyAudit(snap.id)).toHaveLength(1);
    expect(await outbox(snap.id)).toEqual(['intent_approved', 'intent_created']);
  });
});

describe('switched off: a proposal stays the person\'s card exactly as wave 3a', () => {
  it.each([
    ['BREEZE_WISP_ASSESSMENT_ACT_ENABLED off', (_w: World) => vi.stubEnv('BREEZE_WISP_ASSESSMENT_ACT_ENABLED', 'false')],
    ['the org not in BREEZE_WISP_ACT_ORG_IDS', (_w: World) => vi.stubEnv('BREEZE_WISP_ACT_ORG_IDS', randomUUID())],
    ['BREEZE_AI_AGENTS_POLICY_DECIDE_ENABLED off', (_w: World) => vi.stubEnv('BREEZE_AI_AGENTS_POLICY_DECIDE_ENABLED', 'false')],
  ])('%s: through creation, publication and consumption nothing decides, samples or reserves', async (_label, switchOff) => {
    const w = await world({ partnerNames: ['Spooler', SECOND_SERVICE], orgNames: ['Spooler', SECOND_SERVICE] });
    await checkRow(w, SECOND_SERVICE, 'stopped', -30);
    switchOff(w);
    const act = await propose(w, { level: 'act_within_policy' });
    const ask = await propose(w, { level: 'ask', serviceName: SECOND_SERVICE, ordinal: 1 });
    for (const id of [act.id, ask.id]) {
      expect(await approverNotifications(id)).toBeGreaterThan(0);
      await deliver(id);
      await expectUntouchedCard(id);
    }
  });
});

describe('mixed fleet (B28)', () => {
  it('a setting changed in a running process is seen at the next call', async () => {
    const w = await world({ partnerNames: ['Spooler', SECOND_SERVICE], orgNames: ['Spooler', SECOND_SERVICE] });
    await checkRow(w, SECOND_SERVICE, 'stopped', -30);
    const first = await propose(w);
    const secondRun = await seedRun(w);
    const second = await propose(w, { serviceName: SECOND_SERVICE, runId: secondRun });
    await deliver(first.id);
    await expectAuthorized(w, first.id);
    vi.stubEnv('BREEZE_WISP_ACT_ORG_IDS', randomUUID());
    await deliver(second.id);
    await expectUntouchedCard(second.id);
  });

  it('test hooks cannot be armed outside the test runner', () => {
    vi.stubEnv('VITEST', '');
    expect(() => __setWispDecisionTestHooks({})).toThrow();
  });
});

describe('the authorising statement itself matches only an undecided, unrecorded row (B2)', () => {
  /** The production compare-and-set, run alone in system scope against `intentId`. */
  async function authorizeDirectly(w: World, intentId: string) {
    const reservationId = await reserve(w, { runId: w.runId, deviceId: w.deviceId, intentId });
    return asSystem(() => authorizeWispIntent({
      intentId,
      key: 'manage_services:restart',
      digest: 'd'.repeat(64),
      version: POLICY_DECIDABLE_TIER3_VERSION,
      reservationId,
      killEpoch: '0',
      promotionId: w.promotionId,
    }));
  }

  it('a row a person already approved (status approved, no unattended record, inside the window): 0 rows', async () => {
    const w = await world();
    const snap = await propose(w);
    expect((await personDecides(w, snap.id, 'approve')).status).toBe(200);
    const before = await readIntent(snap.id);
    expect(before).toMatchObject({ status: 'approved', wispUnattendedReason: null });
    expect(await authorizeDirectly(w, snap.id)).toBeNull();
    const after = await readIntent(snap.id);
    expect(after).toMatchObject({ status: 'approved', decidedByUserId: w.approverId, wispUnattendedReason: null, policyReservationId: null });
    expect(after.decidedVia).not.toBe('policy');
  });

  it('a pending row already recorded for the person (person:…): 0 rows', async () => {
    const w = await world();
    const snap = await propose(w);
    expect(await asSystem(() => runSql(sql`
      UPDATE action_intents SET wisp_unattended_reason = 'person:history:pending'
       WHERE id = ${snap.id} AND status = 'pending_approval' AND wisp_unattended_reason IS NULL`))).toBe(1);
    expect(await authorizeDirectly(w, snap.id)).toBeNull();
    const after = await readIntent(snap.id);
    expect(after).toMatchObject({ status: 'pending_approval', wispUnattendedReason: 'person:history:pending', decidedVia: null, policyReservationId: null });
  });

  it('a pending, unrecorded row inside the window: the statement authorises it (the cases above are not vacuous)', async () => {
    const w = await world();
    const snap = await propose(w);
    expect(await authorizeDirectly(w, snap.id)).not.toBeNull();
    expect(await readIntent(snap.id)).toMatchObject({ status: 'approved', decidedVia: 'policy', wispUnattendedReason: 'authorized' });
  });
});

describe('a standing instruction keeps the card the person\'s (C11 term 8)', () => {
  it('an unconfirmed instruction on the device: recorded person:standing:warn, nothing authorised or reserved', async () => {
    const w = await world();
    await seedStandingInstruction(w, 'unconfirmed');
    const snap = await propose(w);
    await deliver(snap.id);
    const row = await readIntent(snap.id);
    expect(row.status).toBe('pending_approval');
    expect(row.wispUnattendedReason).toBe('person:standing:warn');
    expect(row.decidedVia).toBeNull();
    expect(await ledger(snap.id)).toEqual([]);
    expect(await policyAudit(snap.id)).toEqual([]);
  });
});

describe('the reservation is dated when it is made (B16, D9)', () => {
  it('a decision that holds its locks for a while reserves at the insert, not at its transaction start', async () => {
    const w = await world();
    const snap = await propose(w);
    await publishCreated(snap.id);
    let txStart = '';
    let afterWait = '';
    __setWispDecisionTestHooks({
      afterLocks: async () => {
        const [t] = (await db.execute(sql`SELECT now()::text AS tx`)) as unknown as Array<{ tx: string }>;
        txStart = t!.tx;
        await new Promise((r) => setTimeout(r, 1_500));
        const [c] = (await db.execute(sql`SELECT clock_timestamp()::text AS at`)) as unknown as Array<{ at: string }>;
        afterWait = c!.at;
      },
    });
    expect(await decideWispUnattended(snap.id)).toBe('authorized');
    const [res] = await ledger(snap.id);
    const [cmp] = await q<{ after_wait: boolean; waited: string }>(sql`
      SELECT e.reserved_at >= CAST(${afterWait} AS timestamptz) AS after_wait,
             extract(epoch FROM (e.reserved_at - CAST(${txStart} AS timestamptz)))::text AS waited
        FROM ai_unattended_exposure e WHERE e.id = ${res!.id}`);
    expect(cmp!.after_wait).toBe(true);
    expect(Number(cmp!.waited)).toBeGreaterThanOrEqual(1.4);
  });
});
