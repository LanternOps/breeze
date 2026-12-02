/**
 * #12956 W03a Task 8 (A2, A16; Review Focus 1, 3, 6; plan D3, D4; wave map C7,
 * C12) — the promotion races, on real Postgres.
 *
 * As `wispRaces.integration`: two real writers on pooled `breeze_app`
 * connections at once, and the interleaving forced by a THIRD connection (the
 * superuser) that holds a lock a writer needs at a chosen point. A case moves
 * on only when the catalog shows each writer blocked where the race needs it
 * (`pg_blocking_pids`, `pg_locks`), and each barrier asserts WHAT the writer is
 * blocked in, so a writer caught somewhere earlier fails loudly instead of
 * passing vacuously.
 *
 *  1. Failure first: a dispatched failure (the release worker's real
 *     `terminalizeIntent`) holds `wisp-operation:<org>:<op>` and is paused
 *     before commit; the executor (`authorizeSupervisedKey`, Wisp lane) waits
 *     on that lock; the failure commits → the executor refuses and writes no
 *     row.
 *  2. Promotion first: the executor's transaction starts while a holder has
 *     the operation lock, then takes it and is paused before its insert; a
 *     failure waits on the executor; the executor commits, then the failure →
 *     the promotion reads invalid `adverse_after`, and `promoted_at` lies
 *     after the moment the executor got the lock (not at its transaction
 *     start).
 *  3. A `did_not_hold` verdict (the real `checkFixWatchPhase2`) on each side
 *     of the executor: the same two outcomes.
 *  4. An acknowledgement of an earlier failure, committed while the executor
 *     waits: no effect on validity; a later failure ends the promotion and
 *     acknowledging that one does not revive it.
 *  5. A stale operator revoke racing a re-promotion: the stale revoke names an
 *     already revoked promotion, runs while the re-promotion's row is written
 *     but uncommitted, and again after it committed → exactly one unrevoked
 *     row, and the stale revoke never touches it.
 *  6. Two proof sweeps on one watch, the second from a separate instance of
 *     the module (a second worker: no memory shared): both reach the
 *     reservation CAS and wait on the watch row → one `get_service` command,
 *     one proof.
 *  7. An operator revoke while a release waits on the operation lock: the
 *     release of a request approved while promotion P stood passes its own
 *     pin check, waits on the lock a holder has, P is revoked (a revoke takes
 *     no operation lock), the lock is released → the executor's pin check
 *     under the lock refuses `content_changed`; no unrevoked row.
 *
 * Every writer is the real one: the executor is called directly with an
 * intent raised by the real promote route and approved through the real
 * approvals route; failures go through `terminalizeIntent`, verdicts through
 * `checkFixWatchPhase2`, the acknowledgement through `acknowledgeWispAttempts`
 * as the signed-in person, revokes through `revokeWispPromotionByOperator` in
 * the person's context, and proofs through `sweepWispProofs`.
 *
 * The one double: the agent WebSocket push (`dispatchCommandToAgent`, no
 * socket exists in a test) is replaced by `h.agent`, which answers through the
 * real agent WebSocket handler, as `wispProof.integration`.
 *
 * Time is moved only by test-only updates with triggers off
 * (`session_replication_role = replica`, superuser), relative to `now()`.
 */
import './setup';
import { getTestDb } from './setup';

import { randomUUID } from 'node:crypto';
import postgres from 'postgres';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { asc, eq, sql, type SQL } from 'drizzle-orm';
import { Hono } from 'hono';

type Frame = { id: string; type: string; payload: Record<string, unknown> };

const h = vi.hoisted(() => ({
  /** Every push a proof read made: the frames the simulated agent received. */
  frames: [] as Array<{ agentId: string; frame: Frame }>,
  /** The simulated agent, run when a read is pushed (before the push returns). */
  agent: null as null | ((frame: Frame) => Promise<void>),
}));

vi.mock('../../services/agentCommandRelay', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/agentCommandRelay')>();
  return {
    ...actual,
    dispatchCommandToAgent: async (agentId: string, frame: Frame) => {
      h.frames.push({ agentId, frame });
      if (h.agent) await h.agent(frame);
      return { status: 'sent' };
    },
  };
});

import { db, withDbAccessContext, withSystemDbAccessContext } from '../../db';
import {
  actionIntents,
  aiAgentFixWatches,
  aiAgentOpEvidence,
  aiAgentRuns,
  aiAgents,
  approvalRequests,
  deviceCommands,
  devices,
  wispGrantRevisions,
  wispGrants,
} from '../../db/schema';
import type { ActionIntent, NewActionIntent } from '../../db/schema/actionIntents';
import type { WispCeilingSnapshot } from '../../db/schema/wisp';
import { aiAgentsRoutes } from '../../routes/aiAgents';
import { approvalRoutes } from '../../routes/approvals';
import { createAgentWsHandlers } from '../../routes/agentWs';
import { releaseApprovedIntent, terminalizeIntent } from '../../jobs/intentReleaseWorker';
import { authorizeSupervisedKey, SupervisedKeyGrantError } from '../../services/aiAgents/supervisedKeyGrant';
import { checkFixWatchPhase1, checkFixWatchPhase2, createSweepFixWatchRow } from '../../services/aiAgents/fixWatch';
import { readWispPromotion, revokeWispPromotionByOperator } from '../../services/wisp/promotions';
import { acknowledgeWispAttempts, readWispOperationSuspension } from '../../services/wisp/operationSuspension';
import { wispOperationLockKey } from '../../services/wisp/effectIdentity';
import * as proofModule from '../../services/wisp/serviceProof';
import { createAccessToken, type TokenPayload } from '../../services/jwt';
import { PERMISSIONS } from '../../services/permissions';
import {
  assignUserToOrganization,
  assignUserToPartner,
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
const EFFECT_KEY = `sha256:${'d'.repeat(64)}`;
const PROMOTE_THRESHOLD = 5;
const SWEEP_PROMOTE_THRESHOLD = 6;
/** Wisp's bar: the larger of the two thresholds. */
const BAR = Math.max(PROMOTE_THRESHOLD, SWEEP_PROMOTE_THRESHOLD);
/** Credited verdicts are this old: past the 14-day minimum age, inside the 30-day window. */
const OLD_DAYS = 20;
const DAY = 86_400_000;

// ===========================================================================
// Barriers: a third connection holds a lock; the catalog says who waits where
// (as wispRaces.integration)
// ===========================================================================

interface Holder {
  pid: number;
  release: () => Promise<void>;
}

/** Opens one superuser connection, runs `statements` in a transaction, and keeps it open until `release()`. */
async function hold(statements: string[]): Promise<Holder> {
  const client = postgres(process.env.DATABASE_URL ?? '', { max: 1, onnotice: () => {} });
  let unlock!: () => void;
  const gate = new Promise<void>((r) => { unlock = r; });
  let ready!: (pid: number) => void;
  let failed!: (err: unknown) => void;
  const isReady = new Promise<number>((resolve, reject) => { ready = resolve; failed = reject; });
  const done = client.begin(async (tx) => {
    const [me] = await tx`SELECT pg_backend_pid() AS pid`;
    for (const statement of statements) await tx.unsafe(statement);
    ready(Number(me!.pid));
    await gate;
  }).catch((err: unknown) => { failed(err); });
  const pid = await isReady;
  let released = false;
  return {
    pid,
    release: async () => {
      if (released) return;
      released = true;
      unlock();
      await done;
      await client.end({ timeout: 5 });
    },
  };
}

let holders: Holder[] = [];
async function holding(statements: string[]): Promise<Holder> {
  const holder = await hold(statements);
  holders.push(holder);
  return holder;
}

async function waitUntil(what: string, check: () => Promise<boolean>, ms = 15_000): Promise<void> {
  const deadline = Date.now() + ms;
  for (;;) {
    if (await check()) return;
    if (Date.now() > deadline) throw new Error(`barrier: ${what} did not happen within ${ms} ms`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

interface Waiter { pid: number; query: string; blockers: number[] }

/** Writers run as `breeze_app`; holders and the harness as the superuser (see wispRaces.integration). */
const WRITER_ROLE = sql`'breeze_app'`;

async function lockWaiters(): Promise<Waiter[]> {
  const rows = (await getTestDb().execute(sql`
    SELECT pid, query, pg_blocking_pids(pid) AS blockers
      FROM pg_stat_activity
     WHERE datname = current_database() AND usename = ${WRITER_ROLE} AND cardinality(pg_blocking_pids(pid)) > 0`,
  )) as unknown as Array<{ pid: number; query: string; blockers: number[] }>;
  return rows.map((r) => ({ pid: Number(r.pid), query: r.query, blockers: (r.blockers ?? []).map(Number) }));
}

async function waitersBlockedBy(pid: number): Promise<Waiter[]> {
  return (await lockWaiters()).filter((w) => w.blockers.includes(pid));
}

/** The writer waiting for the OPERATION lock (`hashtextextended`; the graduation lock uses `hashtext`) behind `pid`. */
async function operationLockWaiterBehind(pid: number): Promise<Waiter | undefined> {
  return (await waitersBlockedBy(pid)).find((w) => /pg_advisory_xact_lock\(hashtextextended/i.test(w.query));
}

/** Whether `pid` holds an advisory lock (granted). */
async function holdsAdvisory(pid: number): Promise<boolean> {
  const rows = (await getTestDb().execute(sql`
    SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND granted AND pid = ${pid}`)) as unknown as unknown[];
  return rows.length > 0;
}

/** The transaction start (`now()` of that transaction) of a backend, as timestamptz text. */
async function xactStartOf(pid: number): Promise<string> {
  const [row] = (await getTestDb().execute(sql`
    SELECT xact_start::text AS at FROM pg_stat_activity WHERE pid = ${pid}`)) as unknown as Array<{ at: string | null }>;
  expect(row?.at, `backend ${pid} is inside a transaction`).toBeTruthy();
  return row!.at!;
}

async function dbClock(): Promise<string> {
  const [row] = (await getTestDb().execute(sql`SELECT clock_timestamp()::text AS at`)) as unknown as Array<{ at: string }>;
  return row!.at;
}

async function within<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      p,
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`${what} did not settle within ${ms} ms`)), ms); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

type Settled<T> = { ok: true; value: T } | { ok: false; error: unknown };

/** Settles a promise into a value or the error it rejected with (never throws), and flags when it did. */
function settle<T>(p: Promise<T>): { result: Promise<Settled<T>>; done: () => boolean } {
  let settled = false;
  const result = p.then(
    (value) => ({ ok: true as const, value }),
    (error: unknown) => ({ ok: false as const, error }),
  ).finally(() => { settled = true; });
  return { result, done: () => settled };
}

function errorText(r: Settled<unknown>): string {
  return r.ok ? '' : String((r as { error: unknown }).error);
}

// ===========================================================================
// The promotion world (as wispPromotion.integration)
// ===========================================================================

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
  requester: Person;
  approver: Person;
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

async function person(partnerId: string, orgId: string, perms: Array<{ resource: string; action: string }>, label: string): Promise<Person> {
  const role = await createRole({ scope: 'organization', orgId });
  await grantRolePermissions(role.id, perms);
  const user = await createUser({ partnerId, orgId, email: `${label}-${randomUUID()}@wisp-promotion-races.test` });
  await assignUserToOrganization(user.id, orgId, role.id);
  return { id: user.id, email: user.email, roleId: role.id };
}

async function seedWorld(): Promise<World> {
  const partner = await createPartner();
  const org = await createOrganization({ partnerId: partner.id });
  const site = await createSite({ orgId: org.id });
  const device = await createDevice({ orgId: org.id, siteId: site.id });
  const requester = await person(partner.id, org.id, [
    { resource: PERMISSIONS.AI_AGENTS_READ.resource, action: PERMISSIONS.AI_AGENTS_READ.action },
    { resource: PERMISSIONS.AI_AGENTS_WRITE.resource, action: PERMISSIONS.AI_AGENTS_WRITE.action },
    { resource: PERMISSIONS.APPROVALS_DECIDE.resource, action: PERMISSIONS.APPROVALS_DECIDE.action },
  ], 'requester');
  const approver = await person(partner.id, org.id, [
    { resource: PERMISSIONS.APPROVALS_DECIDE.resource, action: PERMISSIONS.APPROVALS_DECIDE.action },
  ], 'approver');
  const [agent] = await asSystem(() =>
    db
      .insert(aiAgents)
      .values({
        partnerId: partner.id,
        orgId: null,
        kind: KIND,
        name: 'Wisp promotion races',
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

async function seedRun(w: World): Promise<string> {
  const [run] = await asSystem(() =>
    db
      .insert(aiAgentRuns)
      .values({
        agentId: w.agentId,
        orgId: w.orgId,
        triggerKind: 'alert',
        dedupeKey: `wisp-promotion-races-${randomUUID()}`,
        modeAtStart: 'shadow',
        // Recipients resolve to nobody: a recurrence notice sends nothing.
        policySnapshot: { schemaVersion: 1, effective: { recipients: { userIds: [], roleIds: [] } } } as never,
      })
      .returning({ id: aiAgentRuns.id }),
  );
  return run!.id;
}

/** A Wisp restart attempt of `name` claimed three hours ago (`executing`), in system scope. */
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
    arguments: { deviceId: w.deviceId, action: 'restart', serviceName: name },
    argumentDigest: 'd'.repeat(64),
    targetSummary: 'Restart a service',
    impactSummary: 'The service restarts',
    reason: 'Wisp promotion race fixture',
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

async function readIntentRow(intentId: string): Promise<ActionIntent> {
  const [row] = await asSystem(() => db.select().from(actionIntents).where(eq(actionIntents.id, intentId)));
  return row!;
}

type CheckAnchor = 'claim' | 'done' | 'rec' | 'due';

function anchorSql(intentId: string, watchId: string, anchor: CheckAnchor): SQL {
  switch (anchor) {
    case 'claim':
      return sql`(SELECT execution_started_at FROM action_intents WHERE id = ${intentId})`;
    case 'done':
      return sql`(SELECT status_changed_at FROM action_intents WHERE id = ${intentId})`;
    case 'rec':
      return sql`(SELECT recovery_observed_at FROM ai_agent_fix_watches WHERE id = ${watchId})`;
    case 'due':
      return sql`(SELECT due_at FROM ai_agent_fix_watches WHERE id = ${watchId})`;
  }
}

/** One service check row of `name`, ingested `offsetSec` from an anchor, stored as the heartbeat's `DEFAULT now()` stores it. */
async function checkRow(
  where: { orgId: string; deviceId: string },
  at: { intentId: string; watchId: string; name: string },
  status: 'running' | 'stopped',
  anchor: CheckAnchor,
  offsetSec: number,
): Promise<void> {
  await getTestDb().execute(sql`
    INSERT INTO service_process_check_results
      (org_id, device_id, watch_type, name, status, auto_restart_attempted, auto_restart_succeeded, "timestamp")
    VALUES (
      ${where.orgId}, ${where.deviceId}, 'service'::monitoring_watch_type, ${at.name}, ${status}::check_result_status,
      false, NULL::boolean,
      CAST((${anchorSql(at.intentId, at.watchId, anchor)}) + make_interval(secs => ${offsetSec}::double precision) AS timestamp)
    )`);
}

/** One restart graded `held`, proven and credited, its verdict and evidence `OLD_DAYS` old (as wispPromotion.integration). */
async function seedCreditedFix(w: World): Promise<void> {
  const name = `Svc-${randomUUID().slice(0, 8)}`;
  const { intentId, runId } = await seedClaimed(w, name);
  expect(await asSystem(() => runSql(sql`
    UPDATE action_intents SET status = 'completed', executed_at = now(), wisp_dispatch = 'dispatched'
     WHERE id = ${intentId}`))).toBe(1);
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
  const watchId = watch!.id;
  const at = { intentId, watchId, name };
  await checkRow(w, at, 'stopped', 'claim', -300);
  await checkRow(w, at, 'running', 'rec', 0);
  await checkRow(w, at, 'running', 'due', -300);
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
}

/** Enough credited restarts, old enough, for the Wisp lane to be eligible. */
async function seedEligible(w: World): Promise<void> {
  for (let i = 0; i < BAR; i += 1) await seedCreditedFix(w);
}

/**
 * A Wisp restart graded by wave 2's real phases up to the verdict: completed
 * (dispatched), its watch opened by `createSweepFixWatchRow`, every time moved
 * four hours back, phase 1 recorded a recovery, and a `stopped` row inside the
 * hold window, so phase 2 will stamp `did_not_hold`.
 */
async function dueToNotHold(w: World): Promise<{ intentId: string; watchId: string }> {
  const name = `Dnh-${randomUUID().slice(0, 8)}`;
  const { intentId, runId } = await seedClaimed(w, name);
  // As the release worker leaves it (executing → completed, dispatched), claimed two minutes before.
  await withTriggersOff([sql`UPDATE action_intents SET execution_started_at = now() - interval '2 minutes' WHERE id = ${intentId}`]);
  expect(await asSystem(() => runSql(sql`
    UPDATE action_intents SET status = 'completed', executed_at = now(), wisp_dispatch = 'dispatched'
     WHERE id = ${intentId}`))).toBe(1);
  const watchId = (await asSystem(() => createSweepFixWatchRow({
    intentId, orgId: w.orgId, runId, agentId: w.agentId, deviceId: w.deviceId,
    subjectKind: 'service_down', subjectKey: name, opKey: OP_KEY,
  })))!;
  expect(watchId).toBeTruthy();
  await withTriggersOff([
    sql`UPDATE action_intents
           SET execution_started_at = execution_started_at - interval '4 hours',
               executed_at = executed_at - interval '4 hours',
               status_changed_at = status_changed_at - interval '4 hours',
               created_at = created_at - interval '4 hours'
         WHERE id = ${intentId}`,
    sql`UPDATE ai_agent_fix_watches SET created_at = created_at - interval '4 hours' WHERE id = ${watchId}`,
  ]);
  const at = { intentId, watchId, name };
  await checkRow(w, at, 'stopped', 'claim', -300);
  await checkRow(w, at, 'running', 'done', 1);
  await checkRow(w, at, 'running', 'done', 60);
  await expect(checkFixWatchPhase1(watchId)).resolves.toEqual({ action: 'recovered' });
  await checkRow(w, at, 'stopped', 'rec', 1200);
  await checkRow(w, at, 'running', 'due', -300);
  return { intentId, watchId };
}

/** A Wisp restart claimed and still executing: its terminal `failed` is the failure under race. */
async function executingAttempt(w: World): Promise<ActionIntent> {
  const { intentId } = await seedClaimed(w, `Svc-${randomUUID().slice(0, 8)}`);
  return readIntentRow(intentId);
}

/** The release worker's real terminal transition of a Wisp attempt whose restart was sent and failed. */
function fail(row: ActionIntent): Promise<boolean> {
  return terminalizeIntent(row, 'failed', {
    executedAt: new Date(),
    errorCode: 'tool_returned_error',
    wispDispatch: 'dispatched',
  });
}

// --- the promotion request: route -> four-eyes -> decision ------------------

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

async function postAs(w: World, who: Person, path: string, body: unknown, app: Hono): Promise<Response> {
  return app.request(path, {
    method: 'POST',
    headers: { Authorization: `Bearer ${await tokenFor(w, who)}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

/**
 * A Wisp promotion intent raised by the requester (POST
 * /ai/agents/graduation/promote, lane `wisp`) and approved by the second
 * person (POST /approvals/:id/approve): what the executor reads.
 */
async function approvedPromotionIntent(w: World): Promise<string> {
  const agentsApp = new Hono();
  agentsApp.route('/ai/agents', aiAgentsRoutes);
  const res = await postAs(w, w.requester, '/ai/agents/graduation/promote', { orgId: w.orgId, kind: KIND, opKey: OP_KEY, lane: 'wisp' }, agentsApp);
  expect(res.status, JSON.stringify(await res.clone().json())).toBe(201);
  const intentId = ((await res.json()) as { intentId: string }).intentId;

  const rows = await asSystem(() =>
    db.select().from(approvalRequests).where(eq(approvalRequests.intentId, intentId)).orderBy(asc(approvalRequests.createdAt)));
  const mine = rows.filter((row) => row.userId === w.approver.id);
  expect(mine, 'the approver was fanned out to').toHaveLength(1);
  const approvalsApp = new Hono();
  approvalsApp.route('/approvals', approvalRoutes);
  const decided = await postAs(w, w.approver, `/approvals/${mine[0]!.id}/approve`, {}, approvalsApp);
  expect(decided.status, JSON.stringify(await decided.clone().json())).toBe(200);
  const intent = await readIntentRow(intentId);
  expect({ status: intent.status, requestedBy: intent.requestedByUserId, decidedBy: intent.decidedByUserId })
    .toEqual({ status: 'approved', requestedBy: w.requester.id, decidedBy: w.approver.id });
  return intentId;
}

/** The Wisp-lane executor, as the release handler calls it. */
function execute(w: World, intentId: string) {
  return authorizeSupervisedKey({ orgId: w.orgId, kind: KIND, opKey: OP_KEY, intentId, actorUserId: w.approver.id });
}

interface PromotionRow {
  id: string;
  promoting_intent_id: string;
  promoted_at: string;
  revoked_at: string | null;
  revoked_by_user_id: string | null;
  revoked_via: string | null;
}

/** Committed promotion rows of the org (superuser: no RLS). */
async function promotionRows(orgId: string): Promise<PromotionRow[]> {
  return (await getTestDb().execute(sql`
    SELECT id, promoting_intent_id, promoted_at::text AS promoted_at, revoked_at::text AS revoked_at,
           revoked_by_user_id, revoked_via
      FROM wisp_operation_promotions WHERE org_id = ${orgId} ORDER BY created_at, promoted_at`)) as unknown as PromotionRow[];
}

function reading(w: World) {
  return readWispPromotion(w.orgId, OP_KEY);
}

function refusalCode(r: Settled<unknown>): string | undefined {
  if (r.ok) return undefined;
  const error = (r as { error: unknown }).error;
  return error instanceof SupervisedKeyGrantError ? error.code : `not a refusal: ${String(error)}`;
}

/**
 * Which refusal the executor must give once the adverse event `adverseIntentId`
 * committed before its eligibility read, and why, from the committed rows.
 *
 * The lane's window starts at the newest adverse time (`wispCredit.ts`), which
 * is this event's database time (`status_changed_at` for a failure,
 * `wisp_verified_at` for `did_not_hold`), so every credited verdict (older)
 * falls outside it: `below_assessment_threshold`. The event's own evidence row
 * (`failed` / `recurred`) is stamped by the API's clock (`occurredAt: new
 * Date()`) after the database stamped the adverse time; when it lands after
 * that time it is inside the window and `has_failures` comes first. Which one
 * depends only on the two stored times, read here.
 */
async function expectedRefusal(adverseIntentId: string, metric: 'failed' | 'recurred'): Promise<{
  code: 'has_failures' | 'below_assessment_threshold';
  evidenceAfterCutoff: boolean;
}> {
  const [row] = (await getTestDb().execute(sql`
    SELECT EXISTS (
             SELECT 1 FROM ai_agent_op_evidence e
              WHERE e.org_id = a.org_id AND e.run_id = a.requesting_agent_run_id
                AND e.op_key = ${OP_KEY} AND e.metric = ${metric}
                AND e.occurred_at > (CASE WHEN a.wisp_verification = 'did_not_hold' THEN a.wisp_verified_at ELSE a.status_changed_at END)
           ) AS after_cutoff,
           EXISTS (
             SELECT 1 FROM ai_agent_op_evidence e
              WHERE e.org_id = a.org_id AND e.run_id = a.requesting_agent_run_id
                AND e.op_key = ${OP_KEY} AND e.metric = ${metric}
           ) AS recorded
      FROM action_intents a WHERE a.id = ${adverseIntentId}`)) as unknown as Array<{ after_cutoff: boolean; recorded: boolean }>;
  expect(row!.recorded, `the adverse event wrote its ${metric} evidence row`).toBe(true);
  return { code: row!.after_cutoff ? 'has_failures' : 'below_assessment_threshold', evidenceAfterCutoff: row!.after_cutoff };
}

/** The newest adverse time of the org's operation equals the given attempt's adverse time. */
async function expectNewestAdverseIs(w: World, intentId: string): Promise<void> {
  const [row] = (await getTestDb().execute(sql`
    SELECT (CASE WHEN wisp_verification = 'did_not_hold' THEN wisp_verified_at ELSE status_changed_at END) =
           (SELECT max(CASE WHEN b.wisp_verification = 'did_not_hold' THEN b.wisp_verified_at ELSE b.status_changed_at END)
              FROM action_intents b
             WHERE b.org_id = ${w.orgId} AND b.trigger_kind = 'wisp_assessment'
               AND ((b.status = 'failed' AND b.wisp_dispatch = 'dispatched') OR b.wisp_verification = 'did_not_hold')) AS newest
      FROM action_intents WHERE id = ${intentId}`)) as unknown as Array<{ newest: boolean }>;
  expect(row!.newest, 'the raced event is the newest adverse attempt').toBe(true);
}

/** Whether the executor, holding the operation lock, is paused in front of the promotion table. */
async function pausedAtPromotionTable(gatePid: number): Promise<Waiter> {
  await waitUntil('the executor waits on the promotion table', async () =>
    (await waitersBlockedBy(gatePid)).some((x) => /wisp_operation_promotions/.test(x.query)));
  const waiter = (await waitersBlockedBy(gatePid)).find((x) => /wisp_operation_promotions/.test(x.query))!;
  expect(await holdsAdvisory(waiter.pid), 'the executor holds the operation and graduation locks').toBe(true);
  return waiter;
}

// ===========================================================================
// The proof world (as wispProof.integration)
// ===========================================================================

const GRANTOR_KEYS = ['ai_sessions:use', 'devices:read', 'devices:execute'];

interface ProofWorld {
  partnerId: string;
  orgId: string;
  siteId: string;
  deviceId: string;
  agentWsId: string;
  aiAgentId: string;
  grant: { id: string; revisionId: string };
  grantorId: string;
}

const perm = (key: string) => {
  const [resource, action] = key.split(':') as [string, string];
  return { resource, action };
};

async function seedProofWorld(): Promise<ProofWorld> {
  const partner = await createPartner();
  const org = await createOrganization({ partnerId: partner.id });
  const site = await createSite({ orgId: org.id });
  const grantor = await createUser({ partnerId: partner.id, email: `wisp-races-grantor-${randomUUID()}@wisp.test` });
  const role = await createRole({ scope: 'partner', partnerId: partner.id });
  await grantRolePermissions(role.id, GRANTOR_KEYS.map(perm));
  await assignUserToPartner(grantor.id, partner.id, role.id, 'all');

  const agentWsId = `wisp-races-agent-${randomUUID().slice(0, 8)}`;
  const [device] = await getTestDb().insert(devices).values({
    orgId: org.id,
    siteId: site.id,
    agentId: agentWsId,
    hostname: `wisp-races-${agentWsId}`,
    osType: 'windows',
    osVersion: '11',
    architecture: 'x86_64',
    agentVersion: '0.0.0-test',
    status: 'online',
    enrolledAt: new Date(),
  }).returning({ id: devices.id });

  const snapshot: WispCeilingSnapshot = {
    version: 1, permissionKeys: GRANTOR_KEYS, orgIds: [org.id], siteIds: [site.id],
    toolAllowlist: null, deniedTools: [], partnerWide: true,
  };
  const seeded = await asSystem(async () => {
    const [g] = await db.insert(wispGrants).values({
      partnerId: partner.id, orgId: null, grantorUserId: grantor.id, status: 'active',
      expiresAt: new Date(Date.now() + 30 * DAY),
    }).returning({ id: wispGrants.id });
    const [r] = await db.insert(wispGrantRevisions).values({
      grantId: g!.id, partnerId: partner.id, revision: 1, ceilingSnapshot: snapshot,
      factorProof: { method: 'step_up', verifiedAt: new Date().toISOString() },
    }).returning({ id: wispGrantRevisions.id });
    await db.update(wispGrants).set({ currentRevisionId: r!.id }).where(eq(wispGrants.id, g!.id));
    const [agent] = await db.insert(aiAgents).values({
      orgId: org.id, partnerId: null, kind: 'triage', name: 'Wisp proof races', createdBy: grantor.id,
    }).returning({ id: aiAgents.id });
    return { grant: { id: g!.id, revisionId: r!.id }, aiAgentId: agent!.id };
  });

  return {
    partnerId: partner.id,
    orgId: org.id,
    siteId: site.id,
    deviceId: device!.id,
    agentWsId,
    aiAgentId: seeded.aiAgentId,
    grant: seeded.grant,
    grantorId: grantor.id,
  };
}

/** A Wisp restart of `Spooler`, graded `held` by wave 2's real phases, proposed by a run under the world's grant. */
async function heldAttempt(pw: ProofWorld): Promise<{ intentId: string; watchId: string }> {
  const name = 'Spooler';
  const { intentId, runId } = await asSystem(async () => {
    const [run] = await db.insert(aiAgentRuns).values({
      agentId: pw.aiAgentId,
      orgId: pw.orgId,
      triggerKind: 'alert',
      dedupeKey: `wisp-proof-races-${randomUUID()}`,
      modeAtStart: 'shadow',
      grantId: pw.grant.id,
      grantRevisionId: pw.grant.revisionId,
      policySnapshot: { schemaVersion: 1, effective: { recipients: { userIds: [], roleIds: [] } } } as never,
    }).returning({ id: aiAgentRuns.id });
    const values: NewActionIntent = {
      orgId: pw.orgId,
      partnerId: pw.partnerId,
      requestedByUserId: null,
      requestingApiKeyId: null,
      requestingAgentRunId: run!.id,
      source: 'ai_agent',
      originPrincipalKind: 'ai_agent',
      originPrincipalId: pw.aiAgentId,
      actionName: 'manage_services',
      actionVersion: 1,
      arguments: { deviceId: pw.deviceId, action: 'restart', serviceName: name },
      argumentDigest: 'b'.repeat(64),
      targetSummary: 'Restart a service',
      impactSummary: 'The service restarts',
      reason: 'Wisp proof race fixture',
      riskTier: 3,
      idempotencyKey: `wisp-proposal:${run!.id}:0`,
      correlationId: randomUUID(),
      expiresAt: new Date(Date.now() + 60 * 60 * 1000),
      scopeKind: 'device',
      scopeDeviceId: pw.deviceId,
      decidedByUserId: pw.grantorId,
      status: 'executing',
      executionStartedAt: sql`now() - interval '2 minutes'` as unknown as Date,
      triggerKind: 'wisp_assessment',
      assessmentAutonomy: 'ask',
      assessmentAutonomyReason: 'grant_live:ask',
      wispOpKey: OP_KEY,
      wispEffectKey: EFFECT_KEY,
    };
    const [intent] = await db.insert(actionIntents).values(values).returning({ id: actionIntents.id });
    const stored = {
      status: 'completed',
      exitCode: 0,
      stdout: JSON.stringify({ name, action: 'restart', success: true }),
      commandId: randomUUID(),
      provenance: 'agent_result',
    };
    await db.execute(sql`UPDATE action_intents
                            SET status = 'completed', executed_at = now(), wisp_dispatch = 'dispatched',
                                result = ${JSON.stringify(stored)}::jsonb
                          WHERE id = ${intent!.id}`);
    return { intentId: intent!.id, runId: run!.id };
  });
  const watchId = (await asSystem(() => createSweepFixWatchRow({
    intentId, orgId: pw.orgId, runId, agentId: pw.aiAgentId, deviceId: pw.deviceId,
    subjectKind: 'service_down', subjectKey: name, opKey: OP_KEY,
  })))!;
  expect(watchId).toBeTruthy();
  await withTriggersOff([
    sql`UPDATE action_intents
           SET execution_started_at = execution_started_at - interval '4 hours',
               executed_at = executed_at - interval '4 hours',
               status_changed_at = status_changed_at - interval '4 hours',
               created_at = created_at - interval '4 hours'
         WHERE id = ${intentId}`,
    sql`UPDATE ai_agent_fix_watches SET created_at = created_at - interval '4 hours' WHERE id = ${watchId}`,
  ]);
  const at = { intentId, watchId, name };
  await checkRow(pw, at, 'stopped', 'claim', -300);
  await checkRow(pw, at, 'running', 'done', 1);
  await checkRow(pw, at, 'running', 'done', 60);
  await expect(checkFixWatchPhase1(watchId)).resolves.toEqual({ action: 'recovered' });
  await checkRow(pw, at, 'running', 'due', -300);
  await expect(checkFixWatchPhase2(watchId)).resolves.toEqual({ action: 'held_qualified' });
  return { intentId, watchId };
}

/** The agent answers a read through the real agent WebSocket handler: `GetService` success, the name as sent, `Running`. */
function answersRunning(pw: ProofWorld): (frame: Frame) => Promise<void> {
  return async (frame) => {
    const fakeWs = { send: () => {} } as unknown as Parameters<ReturnType<typeof createAgentWsHandlers>['onMessage']>[1];
    const handlers = createAgentWsHandlers(pw.agentWsId, {
      agentId: pw.agentWsId, siteId: pw.siteId, installIncarnation: 1, deviceId: pw.deviceId, orgId: pw.orgId, partnerId: pw.partnerId,
    });
    const name = String(frame.payload.name);
    await handlers.onOpen({}, fakeWs);
    await handlers.onMessage({
      data: JSON.stringify({
        type: 'command_result',
        commandId: frame.id,
        status: 'completed',
        exitCode: 0,
        stdout: JSON.stringify({ name, displayName: name, status: 'Running', startupType: 'Automatic' }),
        durationMs: 3,
      }),
    } as MessageEvent, fakeWs);
    await handlers.onClose({}, fakeWs);
  };
}

/**
 * A second, separate instance of the proof module: what a second worker
 * process runs. Same database and drivers, no shared module memory.
 */
async function secondWorker(): Promise<typeof proofModule> {
  const specifier = '../../services/wisp/serviceProof.ts?worker=second';
  return (await import(/* @vite-ignore */ specifier)) as typeof proofModule;
}

// ===========================================================================

beforeEach(() => {
  h.frames = [];
  h.agent = null;
  holders = [];
  vi.stubEnv('IS_HOSTED', 'true');
  vi.stubEnv('BREEZE_AI_AGENTS_ENABLED', 'true');
  vi.stubEnv('BREEZE_WISP_ENABLED', 'true');
  vi.stubEnv('BREEZE_WISP_EVIDENCE_ENABLED', 'true');
  // The Wisp lane never needs the global policy-decide flag (plan D8).
  vi.stubEnv('BREEZE_AI_AGENTS_POLICY_DECIDE_ENABLED', 'false');
});

afterEach(async () => {
  // A failed case must not leave a lock held over the next test's TRUNCATE.
  for (const holder of holders) await holder.release().catch(() => undefined);
  holders = [];
  vi.unstubAllEnvs();
});

// ===========================================================================
// 1. Failure first (A16, Review Focus 1)
// ===========================================================================

describe('race 1 — failure first: the executor waits on the operation lock while a failure commits', () => {
  it('the executor refuses (from the failure, read under the lock) and writes no row', async () => {
    const w = await seedWorld();
    await seedEligible(w);
    const intentId = await approvedPromotionIntent(w);
    const attempt = await executingAttempt(w);

    // The failure: the operation lock, its CAS, then paused at its terminal outbox write.
    const outboxGate = await holding(['LOCK TABLE intent_outbox IN ACCESS EXCLUSIVE MODE']);
    const failure = settle(fail(attempt));
    await waitUntil('the failure waits on its outbox write', async () => (await waitersBlockedBy(outboxGate.pid)).length === 1);
    const [failureWaiter] = await waitersBlockedBy(outboxGate.pid);
    expect(failureWaiter!.query).toMatch(/intent_outbox/);
    expect(await holdsAdvisory(failureWaiter!.pid), 'the failure holds the operation lock').toBe(true);
    expect((await readIntentRow(attempt.id)).status, 'the failure is not committed').toBe('executing');

    // The executor: it must wait for the failure. (Had it no operation lock,
    // it would run to the end now, reading the attempt as still executing.)
    const executor = settle(execute(w, intentId));
    await waitUntil('the executor waits on the operation lock, or settles', async () =>
      executor.done() || (await operationLockWaiterBehind(failureWaiter!.pid)) !== undefined);

    await outboxGate.release();
    const failed = await within(failure.result, 15_000, 'the failure');
    const result = await within(executor.result, 15_000, 'the executor');

    expect(failed).toEqual({ ok: true, value: true });
    expect((await readIntentRow(attempt.id)).wispDispatch).toBe('dispatched');
    await expectNewestAdverseIs(w, attempt.id);
    const expected = await expectedRefusal(attempt.id, 'failed');
    expect(result.ok, 'the executor refused').toBe(false);
    expect(refusalCode(result), `the failure starts the window; its evidence is ${expected.evidenceAfterCutoff ? 'inside' : 'not inside'} it`)
      .toBe(expected.code);
    expect(await promotionRows(w.orgId)).toEqual([]);
    expect(await reading(w)).toEqual({ row: null, valid: false, invalidBy: null });
  }, 120_000);
});

// ===========================================================================
// 2. Promotion first (A16, Review Focus 1)
// ===========================================================================

describe('race 2 — promotion first: a failure waits on the executor, then commits', () => {
  it('the promotion reads invalid adverse_after; promoted_at is taken after the lock, not at transaction start', async () => {
    const w = await seedWorld();
    await seedEligible(w);
    const intentId = await approvedPromotionIntent(w);
    const attempt = await executingAttempt(w);

    // The executor's transaction starts while a holder has the operation lock.
    const opLock = await holding([`SELECT pg_advisory_xact_lock(hashtextextended('${wispOperationLockKey(w.orgId, OP_KEY)}', 0))`]);
    const executor = settle(execute(w, intentId));
    await waitUntil('the executor waits on the operation lock', async () => (await operationLockWaiterBehind(opLock.pid)) !== undefined);
    const executorPid = (await operationLockWaiterBehind(opLock.pid))!.pid;
    const executorStart = await xactStartOf(executorPid);
    // A database time after the executor's transaction began and before it can take the lock.
    const beforeLock = await dbClock();

    // Pause it again once it holds the lock: before its read of the promotion table, so before its insert.
    const tableGate = await holding(['LOCK TABLE wisp_operation_promotions IN ACCESS EXCLUSIVE MODE']);
    await opLock.release();
    const paused = await pausedAtPromotionTable(tableGate.pid);
    expect(paused.pid).toBe(executorPid);

    // The failure now waits for the executor's operation lock.
    const failure = settle(fail(attempt));
    await waitUntil('the failure waits on the executor', async () => (await operationLockWaiterBehind(executorPid)) !== undefined);
    expect(failure.done()).toBe(false);

    await tableGate.release();
    const result = await within(executor.result, 15_000, 'the executor');
    const failed = await within(failure.result, 15_000, 'the failure');
    expect(result.ok, errorText(result)).toBe(true);
    expect(failed).toEqual({ ok: true, value: true });

    const rows = await promotionRows(w.orgId);
    expect(rows.map((r) => r.promoting_intent_id)).toEqual([intentId]);
    const promotionId = rows[0]!.id;

    // Database time, in order: the executor's transaction start, a moment
    // before it held the lock, its stamp, then the failure's adverse time.
    const [order] = (await getTestDb().execute(sql`
      SELECT ${executorStart}::timestamptz < ${beforeLock}::timestamptz AS started_before_mark,
             p.promoted_at > ${beforeLock}::timestamptz AS stamped_after_lock,
             a.status_changed_at > p.promoted_at AS failure_after_promotion
        FROM wisp_operation_promotions p, action_intents a
       WHERE p.id = ${promotionId} AND a.id = ${attempt.id}`)) as unknown as Array<Record<string, boolean>>;
    expect(order).toEqual({ started_before_mark: true, stamped_after_lock: true, failure_after_promotion: true });

    expect(await reading(w)).toMatchObject({ valid: false, invalidBy: 'adverse_after', row: { id: promotionId, revokedAt: null } });
  }, 120_000);
});

// ===========================================================================
// 3. A did_not_hold verdict on each side of the executor (A16)
// ===========================================================================

describe('race 3 — a did_not_hold verdict on each side of the executor', () => {
  it('verdict first: the executor waits on the verdict, then refuses; no row', async () => {
    const w = await seedWorld();
    await seedEligible(w);
    const intentId = await approvedPromotionIntent(w);
    const dnh = await dueToNotHold(w);

    // The verdict: the operation lock, the watch CAS, the stamp, then paused at its evidence write.
    const evidenceGate = await holding(['LOCK TABLE ai_agent_op_evidence IN ACCESS EXCLUSIVE MODE']);
    const verdict = settle(checkFixWatchPhase2(dnh.watchId));
    await waitUntil('the verdict waits on its evidence write', async () => (await waitersBlockedBy(evidenceGate.pid)).length === 1);
    const [verdictWaiter] = await waitersBlockedBy(evidenceGate.pid);
    expect(verdictWaiter!.query).toMatch(/ai_agent_op_evidence/);
    expect(await holdsAdvisory(verdictWaiter!.pid), 'the verdict holds the operation lock').toBe(true);
    expect((await readIntentRow(dnh.intentId)).wispVerification, 'no verdict is committed yet').toBeNull();

    const executor = settle(execute(w, intentId));
    await waitUntil('the executor waits on the operation lock, or settles', async () =>
      executor.done() || (await operationLockWaiterBehind(verdictWaiter!.pid)) !== undefined);

    await evidenceGate.release();
    expect(await within(verdict.result, 15_000, 'the verdict')).toEqual({ ok: true, value: { action: 'recurred' } });
    const result = await within(executor.result, 15_000, 'the executor');

    expect((await readIntentRow(dnh.intentId)).wispVerification).toBe('did_not_hold');
    await expectNewestAdverseIs(w, dnh.intentId);
    const expected = await expectedRefusal(dnh.intentId, 'recurred');
    expect(result.ok, 'the executor refused').toBe(false);
    expect(refusalCode(result), `the verdict starts the window; its evidence is ${expected.evidenceAfterCutoff ? 'inside' : 'not inside'} it`)
      .toBe(expected.code);
    expect(await promotionRows(w.orgId)).toEqual([]);
  }, 120_000);

  it('promotion first: the verdict waits on the executor, then commits → adverse_after', async () => {
    const w = await seedWorld();
    await seedEligible(w);
    const intentId = await approvedPromotionIntent(w);
    const dnh = await dueToNotHold(w);

    const tableGate = await holding(['LOCK TABLE wisp_operation_promotions IN ACCESS EXCLUSIVE MODE']);
    const executor = settle(execute(w, intentId));
    const paused = await pausedAtPromotionTable(tableGate.pid);

    const verdict = settle(checkFixWatchPhase2(dnh.watchId));
    await waitUntil('the verdict waits on the executor', async () => (await operationLockWaiterBehind(paused.pid)) !== undefined);
    expect(verdict.done()).toBe(false);

    await tableGate.release();
    const result = await within(executor.result, 15_000, 'the executor');
    expect(result.ok, errorText(result)).toBe(true);
    expect(await within(verdict.result, 15_000, 'the verdict')).toEqual({ ok: true, value: { action: 'recurred' } });

    const rows = await promotionRows(w.orgId);
    expect(rows.map((r) => r.promoting_intent_id)).toEqual([intentId]);
    const [order] = (await getTestDb().execute(sql`
      SELECT a.wisp_verified_at > p.promoted_at AS verdict_after_promotion
        FROM wisp_operation_promotions p, action_intents a
       WHERE p.id = ${rows[0]!.id} AND a.id = ${dnh.intentId}`)) as unknown as Array<{ verdict_after_promotion: boolean }>;
    expect(order).toEqual({ verdict_after_promotion: true });
    expect(await reading(w)).toMatchObject({ valid: false, invalidBy: 'adverse_after', row: { id: rows[0]!.id } });
  }, 120_000);
});

// ===========================================================================
// 4. An acknowledgement while the executor waits (Review Focus 6, A15)
// ===========================================================================

describe('race 4 — an acknowledgement commits while the executor waits', () => {
  it('no effect on validity: the promotion after it is valid; a later failure ends it and acknowledging that does not revive it', async () => {
    const w = await seedWorld();
    // An earlier failure, older than every credited verdict (they are OLD_DAYS old).
    const earlier = await executingAttempt(w);
    expect(await fail(earlier)).toBe(true);
    await withTriggersOff([
      sql`UPDATE action_intents SET status_changed_at = status_changed_at - make_interval(days => ${OLD_DAYS + 5}::int),
                                    executed_at = executed_at - make_interval(days => ${OLD_DAYS + 5}::int)
           WHERE id = ${earlier.id}`,
      // Its evidence row (stamped by the API's clock, possibly a moment after the
      // database stamped the failure) is moved one day further, before the cutoff.
      sql`UPDATE ai_agent_op_evidence SET occurred_at = occurred_at - make_interval(days => ${OLD_DAYS + 6}::int)
           WHERE run_id = ${earlier.requestingAgentRunId} AND metric = 'failed'`,
    ]);
    await seedEligible(w);
    const intentId = await approvedPromotionIntent(w);

    const shown = await asPerson(w, w.requester.id, () => readWispOperationSuspension(w.orgId, OP_KEY));
    expect(shown.map((s) => s.intentId)).toEqual([earlier.id]);

    // The acknowledgement holds the operation lock, paused at its row lock.
    const rowGate = await holding([`SELECT id FROM action_intents WHERE id = '${earlier.id}' FOR UPDATE`]);
    const ack = settle(asPerson(w, w.requester.id, () => acknowledgeWispAttempts({
      orgId: w.orgId,
      opKey: OP_KEY,
      attempts: shown.map(({ intentId: id, kind, adverseAt }) => ({ intentId: id, kind, adverseAt })),
      userId: w.requester.id,
      reason: 'restarted by hand',
    }, db)));
    await waitUntil('the acknowledgement waits on its row lock', async () => (await waitersBlockedBy(rowGate.pid)).length === 1);
    const [ackWaiter] = await waitersBlockedBy(rowGate.pid);
    expect(ackWaiter!.query).toMatch(/FOR UPDATE/i);
    expect(await holdsAdvisory(ackWaiter!.pid), 'the acknowledgement holds the operation lock').toBe(true);

    const executor = settle(execute(w, intentId));
    await waitUntil('the executor waits on the acknowledgement', async () => (await operationLockWaiterBehind(ackWaiter!.pid)) !== undefined);

    await rowGate.release();
    const acked = await within(ack.result, 15_000, 'the acknowledgement');
    const result = await within(executor.result, 15_000, 'the executor');
    expect(acked).toEqual({ ok: true, value: { acknowledged: [earlier.id], alreadyAcknowledged: [], stillSuspended: false } });
    expect(result.ok, errorText(result)).toBe(true);

    const [promotion] = await promotionRows(w.orgId);
    expect(promotion!.promoting_intent_id).toBe(intentId);
    const [order] = (await getTestDb().execute(sql`
      SELECT p.promoted_at > a.wisp_ack_at AS promoted_after_ack
        FROM wisp_operation_promotions p, action_intents a
       WHERE p.id = ${promotion!.id} AND a.id = ${earlier.id}`)) as unknown as Array<{ promoted_after_ack: boolean }>;
    expect(order).toEqual({ promoted_after_ack: true });
    // The earlier failure is older than the promotion: acknowledged or not, it does not end it.
    expect(await reading(w)).toEqual(expect.objectContaining({ valid: true, invalidBy: null }));

    // A failure after the promotion ends it; acknowledging that failure does not revive it.
    const later = await executingAttempt(w);
    expect(await fail(later)).toBe(true);
    expect(await reading(w)).toMatchObject({ valid: false, invalidBy: 'adverse_after', row: { id: promotion!.id } });
    const shownLater = await asPerson(w, w.requester.id, () => readWispOperationSuspension(w.orgId, OP_KEY));
    expect(shownLater.map((s) => s.intentId)).toEqual([later.id]);
    const ackLater = await asPerson(w, w.requester.id, () => acknowledgeWispAttempts({
      orgId: w.orgId,
      opKey: OP_KEY,
      attempts: shownLater.map(({ intentId: id, kind, adverseAt }) => ({ intentId: id, kind, adverseAt })),
      userId: w.requester.id,
      reason: 'restarted by hand',
    }, db));
    expect(ackLater).toMatchObject({ acknowledged: [later.id], stillSuspended: false });
    expect(await reading(w)).toMatchObject({ valid: false, invalidBy: 'adverse_after', row: { id: promotion!.id } });
  }, 120_000);
});

// ===========================================================================
// 5. A stale operator revoke racing a re-promotion (A17)
// ===========================================================================

describe('race 5 — a stale operator revoke racing a re-promotion', () => {
  it('exactly one unrevoked row at the end; the stale revoke never touches the new one', async () => {
    const w = await seedWorld();
    await seedEligible(w);
    // The first promotion through the real release (which also ends its intent).
    const first = await approvedPromotionIntent(w);
    await releaseApprovedIntent(first);
    expect((await readIntentRow(first)).status).toBe('completed');
    const [p1] = await promotionRows(w.orgId);
    expect(p1!.promoting_intent_id).toBe(first);

    // One operator removes it; a second operator's page still shows it.
    const revokeP1 = (who: Person) => asPerson(w, who.id, () =>
      revokeWispPromotionByOperator({ orgId: w.orgId, promotionId: p1!.id, reason: 'Not trusted yet' }, { userId: who.id }));
    expect(await revokeP1(w.requester)).toBe('revoked');

    const second = await approvedPromotionIntent(w);

    // The re-promotion is paused after its insert, before commit: its audit
    // write (its own connection, awaited) is held.
    const auditGate = await holding(['LOCK TABLE audit_logs IN ACCESS EXCLUSIVE MODE']);
    const executor = settle(execute(w, second));
    await waitUntil('the re-promotion has inserted and waits on its audit write', async () => {
      if (!(await waitersBlockedBy(auditGate.pid)).some((x) => /audit_logs/.test(x.query))) return false;
      const open = (await getTestDb().execute(sql`
        SELECT pid FROM pg_stat_activity
         WHERE datname = current_database() AND usename = ${WRITER_ROLE}
           AND state = 'idle in transaction' AND query ~* 'insert into wisp_operation_promotions'`)) as unknown as unknown[];
      return open.length === 1;
    });
    expect(await promotionRows(w.orgId), 'the new row is not committed yet').toHaveLength(1);

    // The stale revoke, during the uncommitted re-promotion: nothing to revoke, and it does not wait.
    expect(await within(revokeP1(w.approver), 15_000, 'the stale revoke during the re-promotion')).toBe('already_revoked');

    await auditGate.release();
    const result = await within(executor.result, 15_000, 'the re-promotion');
    expect(result.ok, errorText(result)).toBe(true);
    const p2Id = (result as { ok: true; value: { promotionId: string } }).value.promotionId;

    // The stale revoke again, after the re-promotion committed.
    expect(await revokeP1(w.approver)).toBe('already_revoked');

    const rows = await promotionRows(w.orgId);
    expect(rows.map((r) => ({ id: r.id, revoked: r.revoked_at !== null, by: r.revoked_by_user_id, via: r.revoked_via }))).toEqual([
      { id: p1!.id, revoked: true, by: w.requester.id, via: 'operator' },
      { id: p2Id, revoked: false, by: null, via: null },
    ]);
    expect(rows.filter((r) => r.revoked_at === null)).toHaveLength(1);
    expect(await reading(w)).toMatchObject({ valid: true, invalidBy: null, row: { id: p2Id } });
  }, 120_000);
});

// ===========================================================================
// 7. A revoke while the release waits on the operation lock
// ===========================================================================

describe('race 7 — an operator revoke lands while the release waits on the operation lock', () => {
  it('the release, past its own pin check, is refused as changed under the lock; no unrevoked row', async () => {
    const w = await seedWorld();
    await seedEligible(w);
    const first = await approvedPromotionIntent(w);
    await releaseApprovedIntent(first);
    expect((await readIntentRow(first)).status).toBe('completed');
    const [p] = await promotionRows(w.orgId);
    expect(p!.promoting_intent_id).toBe(first);

    // A second request, approved while P stands: it is bound to P, unrevoked.
    const second = await approvedPromotionIntent(w);

    // The real release of it: its pin check passes (P still stands), then
    // its executor waits on the operation lock a holder has.
    const opLock = await holding([`SELECT pg_advisory_xact_lock(hashtextextended('${wispOperationLockKey(w.orgId, OP_KEY)}', 0))`]);
    const release = settle(releaseApprovedIntent(second));
    await waitUntil('the release waits on the operation lock', async () => (await operationLockWaiterBehind(opLock.pid)) !== undefined);
    expect((await readIntentRow(second)).status, 'the release claimed the intent and passed its pin check').toBe('executing');

    // An operator removes P meanwhile. The revoke takes no operation lock: it does not wait.
    const revoked = await within(
      asPerson(w, w.requester.id, () =>
        revokeWispPromotionByOperator({ orgId: w.orgId, promotionId: p!.id, reason: 'Not trusted yet' }, { userId: w.requester.id })),
      15_000,
      'the revoke',
    );
    expect(revoked).toBe('revoked');
    expect(release.done(), 'the release is still waiting').toBe(false);

    await opLock.release();
    const result = await within(release.result, 30_000, 'the release');
    expect(result.ok, errorText(result)).toBe(true);

    const released = await readIntentRow(second);
    expect({
      status: released.status,
      errorCode: released.errorCode,
      refusal: (released.result as { error?: unknown } | null)?.error,
    }).toEqual({ status: 'failed', errorCode: 'tool_returned_error', refusal: 'content_changed' });
    const rows = await promotionRows(w.orgId);
    expect(rows.map((r) => r.id)).toEqual([p!.id]);
    expect(rows.filter((r) => r.revoked_at === null)).toEqual([]);
  }, 120_000);
});

// ===========================================================================
// 6. Two proof sweeps on one watch (A2, Review Focus 3)
// ===========================================================================

describe('race 6 — two proof sweeps on one watch', () => {
  it('two workers reach the reservation together → one get_service command, one proof', async () => {
    const pw = await seedProofWorld();
    const a = await heldAttempt(pw);
    h.agent = answersRunning(pw);

    const workerB = await secondWorker();
    expect(workerB.sweepWispProofs, 'the second worker is its own module instance').not.toBe(proofModule.sweepWispProofs);

    // Hold the watch row: both sweeps read their candidate page and consent,
    // then wait in the reservation's compare-and-set.
    const rowGate = await holding([`SELECT id FROM ai_agent_fix_watches WHERE id = '${a.watchId}' FOR UPDATE`]);
    const sweepA = settle(proofModule.sweepWispProofs(10));
    const sweepB = settle(workerB.sweepWispProofs(10));
    // The first waits on the gate's transaction; the second queues on the
    // first's tuple lock (Postgres blocks it on the first waiter, not the gate).
    const atReservation = async () => (await lockWaiters()).filter((x) => /wisp_proof_reserved_at = clock_timestamp\(\)/.test(x.query));
    await waitUntil('both sweeps wait in the reservation, or both settled', async () =>
      (sweepA.done() && sweepB.done()) || (await atReservation()).length === 2);
    if (!(sweepA.done() && sweepB.done())) {
      const waiting = await atReservation();
      expect(waiting.some((x) => x.blockers.includes(rowGate.pid)), 'one waits on the held watch row').toBe(true);
      expect(waiting.every((x) => x.blockers.includes(rowGate.pid) || waiting.some((y) => x.blockers.includes(y.pid))),
        'the other waits on the gate or behind the first').toBe(true);
    }
    expect(h.frames, 'nothing was sent before the reservation').toEqual([]);

    await rowGate.release();
    const ra = await within(sweepA.result, 30_000, 'sweep A');
    const rb = await within(sweepB.result, 30_000, 'sweep B');
    expect(ra.ok, errorText(ra)).toBe(true);
    expect(rb.ok, errorText(rb)).toBe(true);
    const proven = (ra as { ok: true; value: number }).value + (rb as { ok: true; value: number }).value;

    const commands = (await getTestDb().execute(sql`
      SELECT id FROM device_commands WHERE device_id = ${pw.deviceId} AND type = 'get_service'`)) as unknown as Array<{ id: string }>;
    expect(commands, 'exactly one get_service command').toHaveLength(1);
    expect(h.frames).toHaveLength(1);
    const [proof] = (await getTestDb().execute(sql`
      SELECT wisp_proof_reserved_at IS NOT NULL AS reserved, wisp_proof_command_id AS command_id
        FROM ai_agent_fix_watches WHERE id = ${a.watchId}`)) as unknown as Array<{ reserved: boolean; command_id: string | null }>;
    expect(proof).toEqual({ reserved: true, command_id: commands[0]!.id });
    expect(proven, 'at most one proof').toBe(1);
  }, 120_000);
});
