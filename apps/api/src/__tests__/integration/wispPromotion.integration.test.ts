/**
 * #12956 W03a Task 6 (A1, A13, A14, A15, A17, A19; plan D2, D3, D7, D8; wave
 * map C12) — the Wisp promotion lifecycle on a live database.
 *
 * A Wisp promotion is a two-person record that Wisp's proven record of one
 * operation for one org earned. It arms nothing in W03a. This suite drives the
 * real path end to end wherever it exists:
 *   POST /ai/agents/graduation/promote (lane 'wisp')
 *     -> createActionIntent (the four-eyes fan-out)
 *     -> POST /approvals/:id/approve (decideApprovalRequest)
 *     -> releaseApprovedIntent -> the real `manage_ai_agents` handler
 *     -> authorizeSupervisedKey, Wisp lane: the flag, the pilot, two people,
 *        the operation lock, the graduation lock, eligibility, the insert;
 * and the revoke through POST /ai/agents/graduation/revoke (lane 'wisp').
 *
 * Wisp's credited evidence is written the way the writers leave it (as
 * `wispCredit.integration.test.ts` writes it): a held verdict, its `verified`
 * evidence row, a clean hold window and a recorded proof, moved past the
 * minimum age with triggers off (superuser, test only). A failure after a
 * promotion goes through the release worker's real terminal transition
 * (`terminalizeIntent`: the operation lock, the CAS with its disposition, the
 * evidence row and the demoter).
 *
 * The only double: `demoteSupervisedKey`, passed through to the real module
 * unless a case makes it throw.
 *
 * Per-test fixtures (`./setup` truncates the tenant tables before each test).
 */
import './setup';
import { getTestDb } from './setup';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { and, asc, eq, sql, type SQL } from 'drizzle-orm';
import { Hono } from 'hono';

const h = vi.hoisted(() => ({ demoteThrows: false, demoteCalls: 0 }));
vi.mock('../../services/aiAgents/supervisedKeyDemote', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/aiAgents/supervisedKeyDemote')>();
  return {
    ...actual,
    demoteSupervisedKey: async (...args: Parameters<typeof actual.demoteSupervisedKey>) => {
      h.demoteCalls += 1;
      if (h.demoteThrows) throw new Error('demoter fault (test double)');
      return actual.demoteSupervisedKey(...args);
    },
  };
});

import { db, withDbAccessContext, withSystemDbAccessContext } from '../../db';
import {
  actionIntents,
  aiAgentFixWatches,
  aiAgentGraduation,
  aiAgentOpEvidence,
  aiAgentRuns,
  aiAgents,
  approvalRequests,
  deviceCommands,
  userPasskeys,
} from '../../db/schema';
import type { ActionIntent, NewActionIntent } from '../../db/schema/actionIntents';
import { aiAgentsRoutes } from '../../routes/aiAgents';
import { approvalRoutes } from '../../routes/approvals';
import { releaseApprovedIntent, terminalizeIntent } from '../../jobs/intentReleaseWorker';
import { authorizeSupervisedKey, SupervisedKeyGrantError } from '../../services/aiAgents/supervisedKeyGrant';
import { canonicalizeArguments, computeArgumentDigest } from '../../services/actionIntents/canonicalize';
import { computeEffectDigestOutcome } from '../../services/actionIntents/effectDigest';
import { readWispPromotion, revokeWispPromotionByOperator } from '../../services/wisp/promotions';
import { acknowledgeWispAttempts, readWispOperationSuspension } from '../../services/wisp/operationSuspension';
import { createAccessToken, type TokenPayload } from '../../services/jwt';
import { PERMISSIONS } from '../../services/permissions';
import {
  assignUserToOrganization,
  createDevice,
  createOrganization,
  createPartner,
  createRole,
  createSite,
  createUser,
  grantRolePermissions,
} from './db-utils';

const OP_KEY = 'manage_services:restart';
const KIND = 'triage' as const;
const EFFECT_KEY = `sha256:${'c'.repeat(64)}`;
const PROMOTE_THRESHOLD = 5;
const SWEEP_PROMOTE_THRESHOLD = 6;
/** Wisp's bar: the larger of the two thresholds. */
const BAR = Math.max(PROMOTE_THRESHOLD, SWEEP_PROMOTE_THRESHOLD);
/** Past the 14-day minimum age, inside the 30-day window. */
const OLD_DAYS = 20;

interface Person {
  id: string;
  email: string;
  roleId: string;
}

interface World {
  partnerId: string;
  orgId: string;
  siteId: string;
  deviceId: string;
  /** The partner baseline triage agent: what Wisp's evidence and the promotion are keyed by. */
  agentId: string;
  /** Asks for the promotion. Holds ai_agents read/write and approvals:decide. */
  requester: Person;
  /** The second person (approvals:decide); absent for a sole operator. */
  approver: Person | null;
}

interface Fix {
  intentId: string;
  watchId: string;
  runId: string;
  name: string;
}

type Anchor = 'claim' | 'rec' | 'due';

// ---------------------------------------------------------------------------
// The world
// ---------------------------------------------------------------------------

async function person(partnerId: string, orgId: string, perms: Array<{ resource: string; action: string }>, label: string): Promise<Person> {
  const role = await createRole({ scope: 'organization', orgId });
  await grantRolePermissions(role.id, perms);
  const user = await createUser({ partnerId, orgId, email: `${label}-${randomUUID()}@wisp-promotion.test` });
  await assignUserToOrganization(user.id, orgId, role.id);
  return { id: user.id, email: user.email, roleId: role.id };
}

async function seedWorld(opts: { soleOperator?: boolean } = {}): Promise<World> {
  const partner = await createPartner();
  const org = await createOrganization({ partnerId: partner.id });
  const site = await createSite({ orgId: org.id });
  const device = await createDevice({ orgId: org.id, siteId: site.id });
  const requester = await person(partner.id, org.id, [
    { resource: PERMISSIONS.AI_AGENTS_READ.resource, action: PERMISSIONS.AI_AGENTS_READ.action },
    { resource: PERMISSIONS.AI_AGENTS_WRITE.resource, action: PERMISSIONS.AI_AGENTS_WRITE.action },
    { resource: PERMISSIONS.APPROVALS_DECIDE.resource, action: PERMISSIONS.APPROVALS_DECIDE.action },
  ], 'requester');
  const approver = opts.soleOperator
    ? null
    : await person(partner.id, org.id, [
      { resource: PERMISSIONS.APPROVALS_DECIDE.resource, action: PERMISSIONS.APPROVALS_DECIDE.action },
    ], 'approver');
  const [agent] = await asSystem(() =>
    db
      .insert(aiAgents)
      .values({
        partnerId: partner.id,
        orgId: null,
        kind: KIND,
        name: 'Wisp promotion',
        enabled: true,
        mode: 'shadow',
        limits: { promoteThreshold: PROMOTE_THRESHOLD, sweepPromoteThreshold: SWEEP_PROMOTE_THRESHOLD },
        createdBy: requester.id,
      })
      .returning({ id: aiAgents.id }),
  );
  return {
    partnerId: partner.id,
    orgId: org.id,
    siteId: site.id,
    deviceId: device.id,
    agentId: agent!.id,
    requester,
    approver,
  };
}

function asSystem<T>(fn: () => Promise<T>): Promise<T> {
  return withSystemDbAccessContext(fn);
}

function asPerson<T>(w: World, userId: string, fn: () => Promise<T>): Promise<T> {
  return withDbAccessContext(
    {
      scope: 'organization',
      orgId: w.orgId,
      accessibleOrgIds: [w.orgId],
      accessiblePartnerIds: [],
      userId,
      currentPartnerId: w.partnerId,
    },
    fn,
  );
}

async function runSql(statement: SQL): Promise<number> {
  const res = (await db.execute(statement)) as unknown as { count?: number; rowCount?: number };
  return res.count ?? res.rowCount ?? -1;
}

/** Superuser, triggers off, one transaction: a test-only move of stored times. */
async function withTriggersOff(statements: SQL[]): Promise<void> {
  await getTestDb().transaction(async (tx) => {
    await tx.execute(sql`SET LOCAL session_replication_role = replica`);
    for (const statement of statements) await tx.execute(statement);
  });
}

// ---------------------------------------------------------------------------
// Wisp's credited record (as wispCredit.integration.test.ts writes it)
// ---------------------------------------------------------------------------

async function seedRun(w: World): Promise<string> {
  const [run] = await asSystem(() =>
    db
      .insert(aiAgentRuns)
      .values({
        agentId: w.agentId,
        orgId: w.orgId,
        triggerKind: 'alert',
        dedupeKey: `wisp-promotion-${randomUUID()}`,
        modeAtStart: 'shadow',
        policySnapshot: { schemaVersion: 1 } as never,
      })
      .returning({ id: aiAgentRuns.id }),
  );
  return run!.id;
}

/** A Wisp restart attempt claimed three hours ago (`executing`), in system scope. */
async function seedClaimed(w: World, name: string): Promise<{ intentId: string; runId: string }> {
  const runId = await seedRun(w);
  const values: NewActionIntent = {
    orgId: w.orgId,
    partnerId: w.partnerId,
    requestedByUserId: null,
    requestingApiKeyId: null,
    requestingAgentRunId: runId,
    source: 'ai_agent',
    originPrincipalKind: 'ai_agent',
    originPrincipalId: w.agentId,
    actionName: 'manage_services',
    actionVersion: 1,
    arguments: { action: 'restart', serviceName: name },
    argumentDigest: 'c'.repeat(64),
    targetSummary: 'Restart a service',
    impactSummary: 'The service restarts',
    reason: 'Wisp promotion fixture',
    riskTier: 3,
    idempotencyKey: `wisp-proposal:${runId}:0`,
    correlationId: randomUUID(),
    expiresAt: new Date(Date.now() + 60 * 60 * 1000),
    scopeKind: 'device',
    scopeDeviceId: w.deviceId,
    decidedByUserId: w.requester.id,
    triggerKind: 'wisp_assessment',
    assessmentAutonomy: 'ask',
    assessmentAutonomyReason: 'grant_live:ask',
    wispOpKey: OP_KEY,
    wispEffectKey: EFFECT_KEY,
    status: 'executing',
    executionStartedAt: sql`now() - interval '3 hours'` as unknown as Date,
  };
  const [row] = await asSystem(() => db.insert(actionIntents).values(values).returning({ id: actionIntents.id }));
  return { intentId: row!.id, runId };
}

async function terminalizeCompleted(intentId: string): Promise<void> {
  expect(await asSystem(() => runSql(sql`
    UPDATE action_intents SET status = 'completed', executed_at = now(), wisp_dispatch = 'dispatched'
     WHERE id = ${intentId}`))).toBe(1);
}

async function seedHeldWatch(w: World, intentId: string, runId: string): Promise<string> {
  const [watch] = await asSystem(() =>
    db
      .insert(aiAgentFixWatches)
      .values({
        orgId: w.orgId,
        partnerId: w.partnerId,
        agentId: w.agentId,
        runId,
        deviceId: w.deviceId,
        state: 'held_qualified',
        sourceKind: 'intent',
        intentId,
        opKeys: [OP_KEY],
        recoveryObservedAt: sql`now() - interval '2 hours'` as unknown as Date,
        dueAt: sql`now() - interval '1 hour'` as unknown as Date,
      })
      .returning({ id: aiAgentFixWatches.id }),
  );
  return watch!.id;
}

function anchorSql(f: Fix, anchor: Anchor): SQL {
  switch (anchor) {
    case 'claim':
      return sql`(SELECT execution_started_at FROM action_intents WHERE id = ${f.intentId})`;
    case 'rec':
      return sql`(SELECT recovery_observed_at FROM ai_agent_fix_watches WHERE id = ${f.watchId})`;
    case 'due':
      return sql`(SELECT due_at FROM ai_agent_fix_watches WHERE id = ${f.watchId})`;
  }
}

async function checkRow(w: World, f: Fix, status: 'running' | 'stopped', anchor: Anchor, offsetSec: number): Promise<void> {
  await getTestDb().execute(sql`
    INSERT INTO service_process_check_results
      (org_id, device_id, watch_type, name, status, auto_restart_attempted, auto_restart_succeeded, "timestamp")
    VALUES (
      ${w.orgId}, ${w.deviceId}, 'service'::monitoring_watch_type, ${f.name}, ${status}::check_result_status,
      false, NULL::boolean,
      CAST((${anchorSql(f, anchor)}) + make_interval(secs => ${offsetSec}::double precision) AS timestamp)
    )`);
}

/** One restart graded `held`, proven and credited, its verdict and evidence `OLD_DAYS` old. */
async function seedCreditedFix(w: World): Promise<Fix> {
  const name = `Svc-${randomUUID().slice(0, 8)}`;
  const { intentId, runId } = await seedClaimed(w, name);
  await terminalizeCompleted(intentId);
  const watchId = await seedHeldWatch(w, intentId, runId);
  const f: Fix = { intentId, watchId, runId, name };
  await checkRow(w, f, 'stopped', 'claim', -300);
  await checkRow(w, f, 'running', 'rec', 0);
  await checkRow(w, f, 'running', 'due', -300);
  expect(await asSystem(() => runSql(sql`UPDATE action_intents SET wisp_verification = 'held' WHERE id = ${intentId}`))).toBe(1);
  await asSystem(() =>
    db.insert(aiAgentOpEvidence).values({
      orgId: w.orgId,
      agentId: w.agentId,
      namespace: 'policy_key',
      opKey: OP_KEY,
      ruleId: null,
      sourceKind: 'watch',
      sourceId: `${watchId}:${OP_KEY}`,
      metric: 'verified',
      runId,
      occurredAt: sql`now()` as unknown as Date,
    }),
  );
  expect(await asSystem(() => runSql(sql`
    UPDATE ai_agent_fix_watches
       SET wisp_proof_reserved_at = clock_timestamp(),
           wisp_proof_ownership_epoch = (SELECT ownership_epoch FROM devices WHERE id = ${w.deviceId})
     WHERE id = ${watchId} AND wisp_proof_reserved_at IS NULL`))).toBe(1);
  const [cmd] = await asSystem(() =>
    db
      .insert(deviceCommands)
      .values({ deviceId: w.deviceId, type: 'get_service', payload: { name }, status: 'completed' } as never)
      .returning({ id: deviceCommands.id }),
  );
  expect(await asSystem(() => runSql(sql`
    UPDATE ai_agent_fix_watches SET wisp_proof_command_id = ${cmd!.id} WHERE id = ${watchId}`))).toBe(1);
  await withTriggersOff([
    sql`UPDATE action_intents SET wisp_verified_at = wisp_verified_at - make_interval(days => ${OLD_DAYS}::int) WHERE id = ${intentId}`,
    sql`UPDATE ai_agent_op_evidence SET occurred_at = occurred_at - make_interval(days => ${OLD_DAYS}::int)
         WHERE source_kind = 'watch' AND source_id = ${`${watchId}:${OP_KEY}`}`,
  ]);
  return f;
}

/** Enough credited restarts, old enough, for the Wisp lane to be eligible. */
async function seedEligible(w: World): Promise<void> {
  for (let i = 0; i < BAR; i += 1) await seedCreditedFix(w);
}

/** A Wisp restart that fails after it was sent, through the release worker's real terminal transition. */
async function failWispAttempt(w: World): Promise<string> {
  const { intentId } = await seedClaimed(w, `Svc-${randomUUID().slice(0, 8)}`);
  const [row] = await asSystem(() => db.select().from(actionIntents).where(eq(actionIntents.id, intentId)));
  const won = await terminalizeIntent(row as ActionIntent, 'failed', {
    executedAt: new Date(),
    errorCode: 'tool_returned_error',
    wispDispatch: 'dispatched',
  });
  expect(won, 'the failure must commit').toBe(true);
  return intentId;
}

// ---------------------------------------------------------------------------
// The promotion path: route -> four-eyes -> decision -> release
// ---------------------------------------------------------------------------

async function tokenFor(w: World, who: Person): Promise<string> {
  const payload: Omit<TokenPayload, 'type'> = {
    sub: who.id,
    email: who.email,
    roleId: who.roleId,
    orgId: w.orgId,
    partnerId: w.partnerId,
    scope: 'organization',
    mfa: true,
    aep: 1,
    mep: 1,
    sid: randomUUID(),
  };
  return createAccessToken(payload);
}

function agentsApp(): Hono {
  const app = new Hono();
  app.route('/ai/agents', aiAgentsRoutes);
  return app;
}

function approvalsApp(): Hono {
  const app = new Hono();
  app.route('/approvals', approvalRoutes);
  return app;
}

async function postAs(w: World, who: Person, path: string, body: unknown, app = agentsApp()): Promise<Response> {
  return app.request(path, {
    method: 'POST',
    headers: { Authorization: `Bearer ${await tokenFor(w, who)}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

/** POST /ai/agents/graduation/promote as the requester. `lane` omitted when null. */
async function requestPromotion(w: World, lane: 'wisp' | 'ordinary' | null = 'wisp'): Promise<Response> {
  return postAs(w, w.requester, '/ai/agents/graduation/promote', {
    orgId: w.orgId,
    kind: KIND,
    opKey: OP_KEY,
    ...(lane ? { lane } : {}),
  });
}

async function raiseWispPromotion(w: World): Promise<string> {
  const res = await requestPromotion(w);
  expect(res.status, JSON.stringify(await res.clone().json())).toBe(201);
  return ((await res.json()) as { intentId: string }).intentId;
}

async function readIntent(intentId: string): Promise<ActionIntent> {
  const [row] = await asSystem(() => db.select().from(actionIntents).where(eq(actionIntents.id, intentId)));
  return row!;
}

async function approvalRowsOf(intentId: string) {
  return asSystem(() =>
    db
      .select()
      .from(approvalRequests)
      .where(eq(approvalRequests.intentId, intentId))
      .orderBy(asc(approvalRequests.createdAt)),
  );
}

async function approve(w: World, intentId: string, who: Person): Promise<void> {
  const rows = (await approvalRowsOf(intentId)).filter((row) => row.userId === who.id);
  expect(rows, 'the approver was fanned out to').toHaveLength(1);
  const res = await postAs(w, who, `/approvals/${rows[0]!.id}/approve`, {}, approvalsApp());
  expect(res.status, JSON.stringify(await res.clone().json())).toBe(200);
  expect((await readIntent(intentId)).status).toBe('approved');
}

/** The whole path, ending in a recorded promotion. */
async function promote(w: World): Promise<{ intentId: string; promotionId: string }> {
  const intentId = await raiseWispPromotion(w);
  await approve(w, intentId, w.approver!);
  await releaseApprovedIntent(intentId);
  const released = await readIntent(intentId);
  expect(released.status, `release failed: ${released.errorCode ?? ''} ${JSON.stringify(released.result ?? {})}`).toBe('completed');
  const rows = (await promotionRows(w.orgId)).filter((row) => row.promoting_intent_id === intentId);
  expect(rows).toHaveLength(1);
  return { intentId, promotionId: rows[0]!.id };
}

interface PromotionRow {
  id: string;
  org_id: string;
  agent_id: string;
  op_key: string;
  promoting_intent_id: string;
  requested_by_user_id: string;
  approved_by_user_id: string;
  promoted_at: string;
  revoked_at: string | null;
  revoked_by_user_id: string | null;
  revoked_via: string | null;
  revoked_reason: string | null;
}

async function promotionRows(orgId: string): Promise<PromotionRow[]> {
  return (await getTestDb().execute(sql`
    SELECT * FROM wisp_operation_promotions WHERE org_id = ${orgId} ORDER BY created_at, promoted_at`)) as unknown as PromotionRow[];
}

function reading(w: World) {
  return readWispPromotion(w.orgId, OP_KEY);
}

/** The stored result of a release that the handler refused: the refusal code. */
function refusalOf(intent: ActionIntent): string | null {
  const result = intent.result as { error?: unknown } | null;
  return typeof result?.error === 'string' ? result.error : null;
}

async function revokeAs(w: World, who: Person, promotionId: string): Promise<Response> {
  return postAs(w, who, '/ai/agents/graduation/revoke', {
    orgId: w.orgId,
    opKey: OP_KEY,
    lane: 'wisp',
    promotionId,
    reason: 'Not trusted for this customer yet',
  });
}

beforeEach(() => {
  h.demoteThrows = false;
  h.demoteCalls = 0;
  vi.stubEnv('IS_HOSTED', 'true');
  vi.stubEnv('BREEZE_AI_AGENTS_ENABLED', 'true');
  vi.stubEnv('BREEZE_WISP_ENABLED', 'true');
  vi.stubEnv('BREEZE_WISP_EVIDENCE_ENABLED', 'true');
  // The Wisp lane never needs the global policy-decide flag (plan D8).
  vi.stubEnv('BREEZE_AI_AGENTS_POLICY_DECIDE_ENABLED', 'false');
});

afterEach(() => {
  vi.unstubAllEnvs();
});

// ===========================================================================
// A13 — two different people
// ===========================================================================

describe('a Wisp promotion needs two different people (A13)', () => {
  it('sole operator with WebAuthn cannot self-approve', async () => {
    const w = await seedWorld({ soleOperator: true });
    // The requester holds a hardware-backed factor: it does not matter.
    await getTestDb().insert(userPasskeys).values({
      userId: w.requester.id,
      credentialId: `cred-${randomUUID()}`,
      publicKey: 'dGVzdC1wdWJsaWMta2V5',
      counter: 0,
      deviceType: 'singleDevice',
      backedUp: false,
      name: 'hardware key',
    });
    await seedEligible(w);

    // The real fan-out: no requester-owned row; the intent is cancelled, and
    // the route says so (409) instead of handing back an id that never moves.
    const res = await requestPromotion(w);
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'no_eligible_approvers' });
    const intents = await asSystem(() =>
      db.select().from(actionIntents)
        .where(and(eq(actionIntents.orgId, w.orgId), eq(actionIntents.actionName, 'manage_ai_agents'))),
    );
    expect(intents).toHaveLength(1);
    const intent = intents[0]!;
    expect(await approvalRowsOf(intent.id)).toEqual([]);
    expect(intent.status).toBe('cancelled');
    expect(intent.errorCode).toBe('no_eligible_approvers');
    expect(await promotionRows(w.orgId)).toEqual([]);

    // Contrast: the ordinary lane keeps the sole-operator fallback, so the
    // same operator gets the one requester-owned row there.
    vi.stubEnv('BREEZE_AI_AGENTS_POLICY_DECIDE_ENABLED', 'true');
    const ordinary = await requestPromotion(w, null);
    expect(ordinary.status).toBe(201);
    const ordinaryRows = await approvalRowsOf(((await ordinary.json()) as { intentId: string }).intentId);
    expect(ordinaryRows.map((row) => row.userId)).toEqual([w.requester.id]);
  });

  it('a direct self-approve of a Wisp promotion is refused self_approval_forbidden', async () => {
    const w = await seedWorld();
    await seedEligible(w);
    const intentId = await raiseWispPromotion(w);
    const [sibling] = await approvalRowsOf(intentId);
    expect(sibling!.userId).toBe(w.approver!.id);

    // The state a fan-out regression would leave: a requester-owned row.
    const forgedId = await asSystem(async () => {
      const { id: _ignored, ...rest } = sibling!;
      const [forged] = await db.insert(approvalRequests).values({ ...rest, userId: w.requester.id }).returning({ id: approvalRequests.id });
      return forged!.id;
    });

    const res = await postAs(w, w.requester, `/approvals/${forgedId}/approve`, {}, approvalsApp());
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ error: 'self_approval_forbidden' });
    expect((await readIntent(intentId)).status).toBe('pending_approval');
    expect(await promotionRows(w.orgId)).toEqual([]);
  });

  it('executor refuses same person', async () => {
    const w = await seedWorld();
    await seedEligible(w);
    const intentId = await raiseWispPromotion(w);
    await approve(w, intentId, w.approver!);
    // A decision forged in system scope that names the requester as the
    // approver, so the executor is reached before the table's CHECK.
    expect(await asSystem(() => runSql(sql`
      UPDATE action_intents SET decided_by_user_id = requested_by_user_id WHERE id = ${intentId}`))).toBe(1);

    await releaseApprovedIntent(intentId);

    const released = await readIntent(intentId);
    expect(released.status).toBe('failed');
    expect(released.errorCode).toBe('tool_returned_error');
    expect(refusalOf(released)).toBe('same_person');
    expect(await promotionRows(w.orgId)).toEqual([]);
  });

  it('an org with one eligible operator stays on Ask', async () => {
    const w = await seedWorld({ soleOperator: true });
    await seedEligible(w);
    const res = await requestPromotion(w);
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'no_eligible_approvers' });

    expect(await promotionRows(w.orgId)).toEqual([]);
    expect(await reading(w)).toEqual({ row: null, valid: false, invalidBy: null });
  });
});

// ===========================================================================
// A14 — only the executor grants, once per intent
// ===========================================================================

describe('only the promotion executor grants, once per intent (A14)', () => {
  it('the route raises a request and writes no promotion; the release records one, with both people', async () => {
    const w = await seedWorld();
    await seedEligible(w);
    const intentId = await raiseWispPromotion(w);
    expect(await promotionRows(w.orgId), 'the route grants nothing').toEqual([]);
    await approve(w, intentId, w.approver!);
    expect(await promotionRows(w.orgId), 'the decision grants nothing').toEqual([]);

    await releaseApprovedIntent(intentId);

    const rows = await promotionRows(w.orgId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      agent_id: w.agentId,
      op_key: OP_KEY,
      promoting_intent_id: intentId,
      requested_by_user_id: w.requester.id,
      approved_by_user_id: w.approver!.id,
      revoked_at: null,
    });
    // promoted_at is database time taken during the release, after the decision.
    const [order] = (await getTestDb().execute(sql`
      SELECT p.promoted_at > a.decided_at AS after_decision, p.promoted_at <= now() AS not_future
        FROM wisp_operation_promotions p JOIN action_intents a ON a.id = p.promoting_intent_id
       WHERE p.id = ${rows[0]!.id}`)) as unknown as Array<{ after_decision: boolean; not_future: boolean }>;
    expect(order).toEqual({ after_decision: true, not_future: true });
    expect(await reading(w)).toMatchObject({ valid: true, invalidBy: null, row: { id: rows[0]!.id } });
  });

  it('same intent twice → one row', async () => {
    const w = await seedWorld();
    await seedEligible(w);
    const { intentId, promotionId } = await promote(w);
    const again = () => authorizeSupervisedKey({ orgId: w.orgId, kind: KIND, opKey: OP_KEY, intentId, actorUserId: w.requester.id });

    // While it is valid: eligibility says it is already promoted.
    await expect(again()).rejects.toMatchObject({ code: 'already_promoted' });
    // Once it is revoked, the same approval still cannot record a second row:
    // its own grant and the revoke changed the promotion history it was bound
    // to, which the executor checks under the operation lock before the insert
    // (the insert's per-intent uniqueness, `already_granted`, stays behind it).
    expect((await revokeAs(w, w.requester, promotionId)).status).toBe(200);
    const refused = await again().catch((err: unknown) => err);
    expect(refused).toBeInstanceOf(SupervisedKeyGrantError);
    expect((refused as SupervisedKeyGrantError).code).toBe('content_changed');

    expect((await promotionRows(w.orgId)).filter((row) => row.promoting_intent_id === intentId)).toHaveLength(1);
  });
});

// ===========================================================================
// A15 — validity is derived at use
// ===========================================================================

describe('a promotion is valid only while no failure follows it (A15)', () => {
  it('a failure after promotion invalidates it', async () => {
    const w = await seedWorld();
    await seedEligible(w);
    const { promotionId } = await promote(w);
    expect(await reading(w)).toMatchObject({ valid: true, row: { id: promotionId } });

    await failWispAttempt(w);

    expect(await reading(w)).toMatchObject({ valid: false, invalidBy: 'adverse_after', row: { id: promotionId, revokedAt: null } });
  });

  it('acknowledging that failure does not revive it', async () => {
    const w = await seedWorld();
    await seedEligible(w);
    await promote(w);
    const failed = await failWispAttempt(w);
    const shown = await asSystem(() => readWispOperationSuspension(w.orgId, OP_KEY));
    expect(shown.map((item) => item.intentId)).toEqual([failed]);

    const ack = await asPerson(w, w.requester.id, () => acknowledgeWispAttempts({
      orgId: w.orgId,
      opKey: OP_KEY,
      attempts: shown.map(({ intentId, kind, adverseAt }) => ({ intentId, kind, adverseAt })),
      userId: w.requester.id,
      reason: 'restarted by hand',
    }, db));
    expect(ack).toMatchObject({ acknowledged: [failed], stillSuspended: false });

    expect(await reading(w)).toMatchObject({ valid: false, invalidBy: 'adverse_after' });
  });

  it('a demoter that throws leaves it invalid', async () => {
    const w = await seedWorld();
    await seedEligible(w);
    await promote(w);
    h.demoteThrows = true;

    await failWispAttempt(w);

    expect(h.demoteCalls, 'the failure path reached the demoter').toBeGreaterThan(0);
    expect(await reading(w)).toMatchObject({ valid: false, invalidBy: 'adverse_after' });
  });

  it('a replaced baseline invalidates it', async () => {
    const w = await seedWorld();
    await seedEligible(w);
    await promote(w);

    await asSystem(async () => {
      await db.update(aiAgents).set({ disabledAt: new Date() }).where(eq(aiAgents.id, w.agentId));
      await db.insert(aiAgents).values({
        partnerId: w.partnerId,
        orgId: null,
        kind: KIND,
        name: 'Wisp promotion (replacement)',
        enabled: true,
        mode: 'shadow',
        createdBy: w.requester.id,
      });
    });

    expect(await reading(w)).toMatchObject({ valid: false, invalidBy: 'baseline_replaced' });
  });
});

// ===========================================================================
// A17 — revoke by id; re-promotion is a new row
// ===========================================================================

describe('revoke names a promotion; re-promotion is a new row (A17)', () => {
  it('revoke then re-promote', async () => {
    const w = await seedWorld();
    await seedEligible(w);
    const first = await promote(w);

    const res = await revokeAs(w, w.requester, first.promotionId);
    expect(res.status, JSON.stringify(await res.clone().json())).toBe(200);
    const [revoked] = await promotionRows(w.orgId);
    expect(revoked).toMatchObject({
      id: first.promotionId,
      revoked_via: 'operator',
      revoked_by_user_id: w.requester.id,
      revoked_reason: 'Not trusted for this customer yet',
    });
    expect(await reading(w)).toMatchObject({ valid: false, invalidBy: 'revoked' });

    const second = await promote(w);
    expect(second.promotionId).not.toBe(first.promotionId);
    expect(await reading(w)).toMatchObject({ valid: true, row: { id: second.promotionId } });
  });

  it('a system-scope person revokes under their own name (no fault)', async () => {
    // A system-scope login's request context is `system`; the guard trigger
    // accepts an operator revoke there when it names a user. The writer must
    // revoke, recording that person, rather than fault.
    const w = await seedWorld();
    await seedEligible(w);
    const first = await promote(w);
    const outcome = await asSystem(() =>
      revokeWispPromotionByOperator({ orgId: w.orgId, promotionId: first.promotionId, reason: null }, { userId: w.approver!.id }),
    );
    expect(outcome).toBe('revoked');
    expect((await promotionRows(w.orgId))[0]).toMatchObject({
      id: first.promotionId,
      revoked_via: 'operator',
      revoked_by_user_id: w.approver!.id,
    });
  });

  it('a stale revoke does not touch the new promotion', async () => {
    const w = await seedWorld();
    await seedEligible(w);
    const first = await promote(w);
    expect((await revokeAs(w, w.requester, first.promotionId)).status).toBe(200);
    const second = await promote(w);

    const stale = await revokeAs(w, w.requester, first.promotionId);
    expect(stale.status).toBe(409);
    expect(await stale.json()).toEqual({ error: 'already_revoked' });
    expect((await promotionRows(w.orgId)).find((row) => row.id === second.promotionId)).toMatchObject({ revoked_at: null });
    expect(await reading(w)).toMatchObject({ valid: true, row: { id: second.promotionId } });

    const unknown = await revokeAs(w, w.requester, randomUUID());
    expect(unknown.status).toBe(404);
  });

  it('an approval that waited across a grant and a revoke is refused as changed', async () => {
    const w = await seedWorld();
    await seedEligible(w);
    // Two people's requests, both approved while no promotion exists: both bound "none yet".
    const secondRequester = await person(w.partnerId, w.orgId, [
      { resource: PERMISSIONS.AI_AGENTS_READ.resource, action: PERMISSIONS.AI_AGENTS_READ.action },
      { resource: PERMISSIONS.AI_AGENTS_WRITE.resource, action: PERMISSIONS.AI_AGENTS_WRITE.action },
    ], 'second-requester');
    const a = await raiseWispPromotion(w);
    const raisedB = await postAs(w, secondRequester, '/ai/agents/graduation/promote', { orgId: w.orgId, kind: KIND, opKey: OP_KEY, lane: 'wisp' });
    expect(raisedB.status, JSON.stringify(await raisedB.clone().json())).toBe(201);
    const b = ((await raisedB.json()) as { intentId: string }).intentId;
    expect(b).not.toBe(a);
    await approve(w, a, w.approver!);
    await approve(w, b, w.approver!);

    await releaseApprovedIntent(a);
    expect((await readIntent(a)).status).toBe('completed');
    const [granted] = await promotionRows(w.orgId);
    expect(granted!.promoting_intent_id).toBe(a);
    expect((await revokeAs(w, w.requester, granted!.id)).status).toBe(200);

    // The removal leaves no unrevoked row again, but the state B was approved
    // against ("no promotion was ever recorded") is not the state now.
    await releaseApprovedIntent(b);

    const released = await readIntent(b);
    expect({ status: released.status, errorCode: released.errorCode }).toEqual({ status: 'failed', errorCode: 'content_changed' });
    const rows = await promotionRows(w.orgId);
    expect(rows.map((row) => row.id)).toEqual([granted!.id]);
    expect(rows.filter((row) => row.revoked_at === null)).toEqual([]);
    expect(await reading(w)).toMatchObject({ valid: false, invalidBy: 'revoked', row: { id: granted!.id } });
  });
});

// ===========================================================================
// A19 — the ordinary lane is unchanged
// ===========================================================================

describe('the Wisp lane and the ordinary lane stay apart (A19)', () => {
  it('wisp lane leaves supervisedActionKeys and graduation rows unchanged', async () => {
    const w = await seedWorld();
    await seedEligible(w);
    await asSystem(() => db.insert(aiAgentGraduation).values({ orgId: w.orgId, agentId: w.agentId, opKey: OP_KEY, state: 'eligible' }));
    const snapshot = () => asSystem(async () => ({
      agents: await db
        .select({ id: aiAgents.id, orgId: aiAgents.orgId, actAssets: aiAgents.actAssets, updatedAt: aiAgents.updatedAt })
        .from(aiAgents)
        .where(eq(aiAgents.partnerId, w.partnerId))
        .orderBy(asc(aiAgents.id)),
      orgAgents: await db.select({ id: aiAgents.id }).from(aiAgents).where(eq(aiAgents.orgId, w.orgId)),
      graduation: await db.select().from(aiAgentGraduation).where(eq(aiAgentGraduation.orgId, w.orgId)),
    }));
    const before = await snapshot();

    await promote(w);

    expect(await snapshot()).toEqual(before);
  });

  it('a request without lane is the ordinary lane', async () => {
    const w = await seedWorld();
    vi.stubEnv('BREEZE_AI_AGENTS_POLICY_DECIDE_ENABLED', 'true');
    const res = await requestPromotion(w, null);
    expect(res.status).toBe(201);
    const intent = await readIntent(((await res.json()) as { intentId: string }).intentId);

    const args = { action: 'authorize_supervised_key', kind: KIND, opKey: OP_KEY, orgId: w.orgId };
    expect(intent.arguments).toEqual(args);
    expect(intent.argumentDigest).toBe(computeArgumentDigest(canonicalizeArguments(args)));
    const ordinaryPin = await asSystem(() => computeEffectDigestOutcome('manage_ai_agents', args, db));
    expect(intent.effectDigest).toBe((ordinaryPin as { digest: string }).digest);
    expect(await approvalRowsOf(intent.id)).toHaveLength(1);
    expect(await promotionRows(w.orgId)).toEqual([]);

    // The Wisp lane's intent differs in its arguments and so in its digest.
    const wisp = await readIntent(await raiseWispPromotion(w));
    expect(wisp.arguments).toEqual({ ...args, lane: 'wisp' });
    expect(wisp.argumentDigest).not.toBe(intent.argumentDigest);
  });
});

// ===========================================================================
// A1 — the flag
// ===========================================================================

describe('BREEZE_WISP_EVIDENCE_ENABLED gates the Wisp lane (A1)', () => {
  it('flag off refuses the wisp lane', async () => {
    const w = await seedWorld();
    await seedEligible(w);

    vi.stubEnv('BREEZE_WISP_EVIDENCE_ENABLED', 'false');
    const refused = await requestPromotion(w);
    expect(refused.status).toBe(409);
    expect(await refused.json()).toEqual({ error: 'wisp_evidence_disabled' });

    // Raised while it was on, released after it was turned off.
    vi.stubEnv('BREEZE_WISP_EVIDENCE_ENABLED', 'true');
    const intentId = await raiseWispPromotion(w);
    await approve(w, intentId, w.approver!);
    vi.stubEnv('BREEZE_WISP_EVIDENCE_ENABLED', 'false');
    await releaseApprovedIntent(intentId);

    const released = await readIntent(intentId);
    expect(released.status).toBe('failed');
    expect(refusalOf(released)).toBe('wisp_evidence_disabled');
    expect(await promotionRows(w.orgId)).toEqual([]);
  });

  it('the wisp lane works with the global policy-decide flag off', async () => {
    const w = await seedWorld();
    await seedEligible(w);
    expect(process.env.BREEZE_AI_AGENTS_POLICY_DECIDE_ENABLED).toBe('false');

    const { promotionId } = await promote(w);

    expect(await reading(w)).toMatchObject({ valid: true, row: { id: promotionId } });
  });

  it('a wisp request below the bar is refused at release with its blocked reason', async () => {
    const w = await seedWorld();
    await seedCreditedFix(w);
    const intentId = await raiseWispPromotion(w);
    await approve(w, intentId, w.approver!);
    await releaseApprovedIntent(intentId);

    const released = await readIntent(intentId);
    expect(released.status).toBe('failed');
    expect(refusalOf(released)).toBe('below_assessment_threshold');
    expect(await promotionRows(w.orgId)).toEqual([]);
  });
});

