/**
 * #12956 W02 Task 13 (Review Focus 1–5, R1; plan D5, D6, D8; wave map C7) —
 * the races, on real Postgres.
 *
 * Every race runs two real writers on two pooled `breeze_app` connections at
 * once. Nothing "waits a bit": the interleaving is forced by a THIRD
 * connection (the superuser, one connection) that holds a lock the writers
 * need at a chosen point, and the test proceeds only when the catalog shows
 * each writer blocked where the race needs it (`pg_blocking_pids`,
 * `pg_locks`). Each barrier also asserts WHERE the writer is blocked (the
 * statement it is waiting in), so a barrier that caught a writer somewhere
 * earlier fails loudly instead of passing vacuously.
 *
 *  1. Two grants racing one effect (20 rounds): both writers past the identity
 *     step, released together → exactly one row; the other names it.
 *  2. A failure committing during an acknowledgement: the acknowledgement
 *     holds the operation lock and is paused at its row lock; the failure's
 *     terminal write waits for it → the late failure stays unacknowledged and
 *     the operation stays suspended; the acknowledgement covered exactly what
 *     it was shown.
 *  3. A verdict racing a new proposal: the verdict transaction is paused after
 *     its watch CAS and stamp, before commit → the new proposal is guarded;
 *     once the verdict commits, it is a card.
 *  4. A crash between claim and refusal: the worker's backend is terminated
 *     after the claim and before commit (in the check read, and again inside
 *     the refusal's write) → the row is `approved`, nothing half-written; a
 *     crash after a passing check → `executing` → the reaper's `indeterminate`.
 *  5. A replay racing a new proposal (both orders, holder live or ended): the
 *     replay returns its own row; the new proposal is guarded or its own card;
 *     never two rows for one effect.
 *  6. Two workers racing one claim (R1): the loser loaded `approved`, its CAS
 *     waited on the winner's uncommitted claim and lost → no check read, no
 *     terminal write, no outbox event.
 *
 * Test doubles (each passes through to the real module unless a case arms it),
 * as `wispRelease.integration`: `executeTool` (no device; it makes the typed
 * report the real `manage_services` handler makes for an accepted agent
 * result), `readNewestServiceSample` (counted, with an optional pause inside
 * the claim transaction), `revalidateApprovedIntentForRelease` (an optional
 * fault after the claim committed), `enqueueFixWatchPhase1` (no queue here).
 * Proposals go through the real `createActionIntent`; the acknowledgement
 * through the real `acknowledgeWispAttempts` as the signed-in person; the
 * failure through the real `terminalizeIntent`; the verdict through the real
 * `checkFixWatchPhase2`; the release through the real `releaseApprovedIntent`.
 *
 * Time is moved only by test-only updates with triggers off
 * (`session_replication_role = replica`, superuser), relative to `now()`.
 */
import './setup';
import { getTestDb } from './setup';

import { randomUUID } from 'node:crypto';
import postgres from 'postgres';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq, sql, type SQL } from 'drizzle-orm';
import { Hono } from 'hono';

const h = vi.hoisted(() => ({
  toolCalls: 0,
  /** When set, the fake dispatch waits on it (a worker paused before its command is sent). */
  toolBarrier: null as null | Promise<void>,
  reads: 0,
  /** When set, runs inside the claim transaction before the real check read (a pause point). */
  readHook: null as null | (() => Promise<void>),
  revalidateFault: null as null | Error,
}));

vi.mock('../../services/aiTools', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/aiTools')>();
  return {
    ...actual,
    executeTool: async (...args: unknown[]) => {
      h.toolCalls += 1;
      if (h.toolBarrier) await h.toolBarrier;
      const opts = args[3] as { reportDeviceCommand?: (r: unknown) => void } | undefined;
      opts?.reportDeviceCommand?.({ provenance: 'agent_result', status: 'completed', commandId: randomUUID() });
      return JSON.stringify({ success: true, status: 'completed' });
    },
  };
});
vi.mock('../../services/wisp/serviceChecks', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/wisp/serviceChecks')>();
  return {
    ...actual,
    readNewestServiceSample: async (...args: Parameters<typeof actual.readNewestServiceSample>) => {
      h.reads += 1;
      if (h.readHook) await h.readHook();
      return actual.readNewestServiceSample(...args);
    },
  };
});
vi.mock('../../services/actionIntents/revalidateRelease', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/actionIntents/revalidateRelease')>();
  return {
    ...actual,
    revalidateApprovedIntentForRelease: async (...args: Parameters<typeof actual.revalidateApprovedIntentForRelease>) => {
      if (h.revalidateFault) throw h.revalidateFault;
      return actual.revalidateApprovedIntentForRelease(...args);
    },
  };
});
vi.mock('../../jobs/fixWatchWorker', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../jobs/fixWatchWorker')>();
  return { ...actual, enqueueFixWatchPhase1: async () => undefined };
});

import { db, withDbAccessContext, withSystemDbAccessContext } from '../../db';
import {
  actionIntents,
  aiAgentRuns,
  aiAgents,
  approvalRequests,
  devices,
  intentOutbox,
  wispGrantRevisions,
  wispGrants,
} from '../../db/schema';
import type { NewActionIntent } from '../../db/schema/actionIntents';
import type { AuthContext } from '../../middleware/auth';
import { buildAgentAuthContext } from '../../services/aiAgents/agentAuthContext';
import { createActionIntent } from '../../services/actionIntents/intentService';
import { checkFixWatchPhase1, checkFixWatchPhase2, createSweepFixWatchRow } from '../../services/aiAgents/fixWatch';
import { acknowledgeWispAttempts, readWispOperationSuspension } from '../../services/wisp/operationSuspension';
import { wispEffectIdentity, wispEffectLockKey, wispServiceNameRule } from '../../services/wisp/effectIdentity';
import { releaseApprovedIntent, terminalizeIntent } from '../../jobs/intentReleaseWorker';
import { reapStaleExecutingWispIntents } from '../../jobs/intentExpiryReaper';
import { approvalRoutes } from '../../routes/approvals';
import { createAccessToken, type TokenPayload } from '../../services/jwt';
import {
  assignUserToOrganization,
  createOrganization,
  createPartner,
  createRole,
  createSite,
  createUser,
  grantRolePermissions,
} from './db-utils';

const sys = withSystemDbAccessContext;
const DAY = 86_400_000;
const TOOL_NAME = 'manage_services';
const OP_KEY = 'manage_services:restart';
/** Rounds of the two-grant race (Review Focus 1). */
const GRANT_RACE_ROUNDS = 20;

function effectivePolicyFields() {
  return {
    enabled: true,
    mode: 'shadow' as const,
    model: null,
    toolAllowlist: [TOOL_NAME],
    protectedResources: { services: [], paths: [], registryKeys: [], deviceTags: [] },
    limits: {},
    triggers: {},
    recipients: { userIds: [], roleIds: [] },
    instructions: null,
    cooldownSeconds: 900,
  };
}

// ===========================================================================
// Fixture
// ===========================================================================

interface Fixture {
  partnerId: string;
  orgId: string;
  siteId: string;
  deviceId: string;
  agentId: string;
  /** Two grants of one grantor (partner-wide and org-scoped). */
  grants: { first: { id: string; revisionId: string }; second: { id: string; revisionId: string } };
  approver: { id: string; email: string; roleId: string };
  /** An alert run on the device, for proposals approved through the route (races 4 and 6). */
  alertRunId: string;
}

async function seed(): Promise<Fixture> {
  const partner = await createPartner();
  const org = await createOrganization({ partnerId: partner.id });
  const site = await createSite({ orgId: org.id });
  const role = await createRole({ scope: 'organization', orgId: org.id });
  await grantRolePermissions(role.id, [
    { resource: 'devices', action: 'execute' },
    { resource: 'approvals', action: 'decide' },
  ]);
  const approver = await createUser({ partnerId: partner.id, orgId: org.id, email: `approver-${randomUUID()}@wisp-races.test` });
  await assignUserToOrganization(approver.id, org.id, role.id);

  const unique = randomUUID().slice(0, 8);
  const [device] = await getTestDb().insert(devices).values({
    orgId: org.id,
    siteId: site.id,
    agentId: `wisp-races-agent-${unique}`,
    hostname: `wisp-races-${unique}`,
    osType: 'windows',
    osVersion: '11',
    architecture: 'x86_64',
    agentVersion: '0.0.0-test',
    status: 'online',
    enrolledAt: new Date(),
  }).returning({ id: devices.id });

  const seeded = await sys(async () => {
    const grant = async (orgId: string | null) => {
      const [g] = await db.insert(wispGrants).values({
        partnerId: partner.id, orgId, grantorUserId: approver.id, status: 'active',
        expiresAt: new Date(Date.now() + 30 * DAY),
      }).returning({ id: wispGrants.id });
      const [r] = await db.insert(wispGrantRevisions).values({
        grantId: g!.id, partnerId: partner.id, revision: 1,
        ceilingSnapshot: {
          version: 1, permissionKeys: ['ai_sessions:use'], orgIds: [org.id], siteIds: null, toolAllowlist: null, deniedTools: [],
        },
        factorProof: { method: 'step_up', verifiedAt: new Date().toISOString() },
      }).returning({ id: wispGrantRevisions.id });
      await db.update(wispGrants).set({ currentRevisionId: r!.id }).where(eq(wispGrants.id, g!.id));
      return { id: g!.id, revisionId: r!.id };
    };
    const first = await grant(null);
    const second = await grant(org.id);
    const [agent] = await db.insert(aiAgents).values({
      partnerId: partner.id, orgId: null, kind: 'triage', name: 'Wisp Races',
      ...effectivePolicyFields(), createdBy: approver.id,
    }).returning({ id: aiAgents.id });
    const [run] = await db.insert(aiAgentRuns).values({
      agentId: agent!.id,
      orgId: org.id,
      deviceId: device!.id,
      triggerKind: 'alert',
      dedupeKey: `wisp-races-${randomUUID()}`,
      modeAtStart: 'shadow',
      profile: 'assessment',
      policySnapshot: {
        schemaVersion: 1, agentId: agent!.id, kind: 'triage', effective: effectivePolicyFields(), resolvedAt: new Date().toISOString(),
      } as never,
    }).returning({ id: aiAgentRuns.id });
    return { first, second, agentId: agent!.id, alertRunId: run!.id };
  });

  return {
    partnerId: partner.id,
    orgId: org.id,
    siteId: site.id,
    deviceId: device!.id,
    agentId: seeded.agentId,
    grants: { first: seeded.first, second: seeded.second },
    approver: { id: approver.id, email: approver.email, roleId: role.id },
    alertRunId: seeded.alertRunId,
  };
}

/** A device-less, granted assessment run, as admission creates it. */
async function newRun(fx: Fixture, grant: 'first' | 'second' = 'first'): Promise<string> {
  const g = fx.grants[grant];
  const [run] = await sys(() => db.insert(aiAgentRuns).values({
    agentId: fx.agentId,
    orgId: fx.orgId,
    deviceId: null,
    triggerKind: 'schedule',
    dedupeKey: `wisp-races-${randomUUID()}`,
    modeAtStart: 'shadow',
    policySnapshot: {
      schemaVersion: 1, agentId: fx.agentId, kind: 'triage', effective: effectivePolicyFields(), resolvedAt: new Date().toISOString(),
    } as never,
    profile: 'assessment',
    grantId: g.id,
    grantRevisionId: g.revisionId,
    status: 'running' as never,
  }).returning({ id: aiAgentRuns.id }));
  return run!.id;
}

function agentAuth(fx: Fixture, runId: string, deviceId: string | null): AuthContext {
  return buildAgentAuthContext(
    { id: fx.agentId, orgId: null, partnerId: fx.partnerId, name: 'Wisp Races', kind: 'triage' },
    { id: runId, orgId: fx.orgId, deviceId, deviceSiteId: deviceId ? fx.siteId : null },
    { id: fx.orgId, partnerId: fx.partnerId },
  );
}

/** One Ask proposal through the real createActionIntent (the run's ordinal 0 unless given). */
function propose(fx: Fixture, runId: string, serviceName = 'Spooler') {
  return createActionIntent(agentAuth(fx, runId, null), {
    toolName: TOOL_NAME,
    input: { deviceId: fx.deviceId, action: 'restart', serviceName },
    source: 'ai_agent',
    orgId: fx.orgId,
    scope: { deviceId: fx.deviceId },
    reason: 'Wisp race test',
    wispAssessment: { level: 'ask', reason: 'grant_live:ask', ordinal: 0, concernId: null },
  });
}

type Proposal = Awaited<ReturnType<typeof propose>>;

function effectKeyOf(fx: Fixture, serviceName = 'Spooler'): string {
  const identity = wispEffectIdentity(
    TOOL_NAME,
    { deviceId: fx.deviceId, action: 'restart', serviceName },
    wispServiceNameRule('windows'),
  );
  if (!identity.ok) throw new Error('unkeyable');
  return identity.effectKey;
}

async function readIntent(id: string) {
  const [row] = await sys(() => db.select().from(actionIntents).where(eq(actionIntents.id, id)).limit(1));
  return row!;
}

async function rowsForRun(runId: string) {
  return sys(() => db.select({ id: actionIntents.id }).from(actionIntents).where(eq(actionIntents.requestingAgentRunId, runId)));
}

/** Every Wisp row of one effect on the fixture's device (superuser: no RLS, committed rows only). */
async function rowsOfEffect(fx: Fixture, serviceName = 'Spooler'): Promise<Array<{ id: string; status: string }>> {
  return (await getTestDb().execute(sql`
    SELECT id, status FROM action_intents
     WHERE org_id = ${fx.orgId} AND scope_device_id = ${fx.deviceId}
       AND wisp_effect_key = ${effectKeyOf(fx, serviceName)} AND trigger_kind = 'wisp_assessment'
     ORDER BY created_at, id`)) as unknown as Array<{ id: string; status: string }>;
}

async function sysUpdate(statement: SQL): Promise<void> {
  await sys(() => db.execute(statement));
}

async function outboxEvents(intentId: string): Promise<string[]> {
  const rows = await sys(() => db.select({ eventType: intentOutbox.eventType }).from(intentOutbox)
    .where(eq(intentOutbox.intentId, intentId)));
  return rows.map((r) => r.eventType).sort();
}

// ===========================================================================
// Barriers: a third connection holds a lock; the catalog says who waits where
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

async function waitUntil(what: string, check: () => Promise<boolean>, ms = 15_000): Promise<void> {
  const deadline = Date.now() + ms;
  for (;;) {
    if (await check()) return;
    if (Date.now() > deadline) throw new Error(`barrier: ${what} did not happen within ${ms} ms`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

interface Waiter { pid: number; query: string; blockers: number[] }

/**
 * The writers under test run as `breeze_app`; the holders and the harness run
 * as the superuser. Counting only `breeze_app` backends keeps anything else
 * waiting on this database — e.g. another integration run queued on the
 * cross-session run lock (`testUtils/integrationRunLock.ts`, a superuser
 * session) — out of every barrier.
 */
const WRITER_ROLE = sql`'breeze_app'`;

/** Every writer backend of this database that is waiting on a lock, with what it runs and who blocks it. */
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

/** Writer backends waiting for an advisory lock (the effect or operation lock). */
async function advisoryWaiters(): Promise<number[]> {
  const rows = (await getTestDb().execute(sql`
    SELECT l.pid FROM pg_locks l
      JOIN pg_stat_activity a ON a.pid = l.pid
     WHERE l.locktype = 'advisory' AND NOT l.granted AND a.datname = current_database() AND a.usename = ${WRITER_ROLE}`,
  )) as unknown as Array<{ pid: number }>;
  return rows.map((r) => Number(r.pid));
}

/** Whether `pid` holds an advisory lock (granted). */
async function holdsAdvisory(pid: number): Promise<boolean> {
  const rows = (await getTestDb().execute(sql`
    SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND granted AND pid = ${pid}`)) as unknown as unknown[];
  return rows.length > 0;
}

/** Whether another transaction holds a row lock on the intent (an uncommitted UPDATE or FOR UPDATE). */
async function rowLockedElsewhere(intentId: string): Promise<boolean> {
  try {
    await getTestDb().transaction(async (tx) => {
      await tx.execute(sql`SELECT 1 FROM action_intents WHERE id = ${intentId} FOR UPDATE NOWAIT`);
    });
    return false;
  } catch (err) {
    if (pgCode(err) === '55P03') return true;
    throw err;
  }
}

/** The SQLSTATE of a driver error, through any wrapping. */
function pgCode(err: unknown): string | undefined {
  for (let e: unknown = err; e; e = (e as { cause?: unknown }).cause) {
    const code = (e as { code?: unknown }).code;
    if (typeof code === 'string') return code;
  }
  return undefined;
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

/** Settles a promise into a value or the error it rejected with (never throws). */
function settle<T>(p: Promise<T>): Promise<{ ok: true; value: T } | { ok: false; error: unknown }> {
  return p.then((value) => ({ ok: true as const, value }), (error: unknown) => ({ ok: false as const, error }));
}

let holders: Holder[] = [];
async function holding(statements: string[]): Promise<Holder> {
  const holder = await hold(statements);
  holders.push(holder);
  return holder;
}

let fx: Fixture;

beforeEach(async () => {
  h.toolCalls = 0;
  h.toolBarrier = null;
  h.reads = 0;
  h.readHook = null;
  h.revalidateFault = null;
  holders = [];
  vi.stubEnv('BREEZE_AI_AGENTS_ENABLED', 'true');
  vi.stubEnv('BREEZE_AI_AGENTS_POLICY_DECIDE_ENABLED', 'false');
  fx = await seed();
});

afterEach(async () => {
  // A failed case must not leave a lock held over the next test's TRUNCATE.
  for (const holder of holders) await holder.release().catch(() => undefined);
  holders = [];
  vi.unstubAllEnvs();
});

// ===========================================================================
// 1. Two grants racing one effect (Review Focus 1, D5)
// ===========================================================================

describe('race 1 — two grants racing one effect', () => {
  it(`exactly one row each round, the other names it (${GRANT_RACE_ROUNDS} rounds)`, async () => {
    for (let round = 0; round < GRANT_RACE_ROUNDS; round += 1) {
      const serviceName = `Svc-${round}`;
      const runA = await newRun(fx, 'first');
      const runB = await newRun(fx, 'second');

      // The holder read joins ai_agent_fix_watches: holding that table stops
      // the first writer AFTER its effect lock, in the holder read, while the
      // second waits for the effect lock. (Without the effect lock both would
      // stop in the holder read, both see nothing, and both insert.)
      const gate = await holding(['LOCK TABLE ai_agent_fix_watches IN ACCESS EXCLUSIVE MODE']);
      const a = settle(propose(fx, runA, serviceName));
      const b = settle(propose(fx, runB, serviceName));
      await waitUntil(`round ${round}: both writers blocked`, async () => (await lockWaiters()).length >= 2);
      const atTable = await waitersBlockedBy(gate.pid);
      expect(atTable.length, `round ${round}: a writer is in the holder read`).toBeGreaterThanOrEqual(1);
      for (const w of atTable) expect(w.query, 'blocked in the holder read, past the identity step').toMatch(/wisp_effect_key/);
      await gate.release();

      const results = [await a, await b];
      for (const r of results) expect(r.ok, r.ok ? '' : String((r as { error: unknown }).error)).toBe(true);
      const [ra, rb] = results.map((r) => (r as { ok: true; value: Proposal }).value);
      const stored = await rowsOfEffect(fx, serviceName);
      expect(stored, `round ${round}: one row for the effect`).toHaveLength(1);
      const winner = stored[0]!.id;
      const guarded = [ra!, rb!].filter((r) => r.effectGuardedBy);
      const cards = [ra!, rb!].filter((r) => !r.effectGuardedBy);
      expect(cards.map((r) => ({ id: r.id, status: r.status })), `round ${round}: one card`).toEqual([{ id: winner, status: 'pending_approval' }]);
      expect(guarded.map((r) => ({ id: r.id, by: r.effectGuardedBy })), `round ${round}: the other names it`)
        .toEqual([{ id: winner, by: { intentId: winner, status: 'pending_approval' } }]);
      expect((await rowsForRun(runA)).length + (await rowsForRun(runB)).length).toBe(1);
    }
  }, 180_000);
});

// ===========================================================================
// 2. A failure committing during an acknowledgement (Review Focus 2, D8)
// ===========================================================================

/** A Wisp attempt of the restart, inserted in system scope with the given lifecycle state. */
async function seedAttempt(runId: string, over: Partial<NewActionIntent>): Promise<string> {
  return sys(async () => {
    const values: NewActionIntent = {
      orgId: fx.orgId,
      partnerId: fx.partnerId,
      requestedByUserId: null,
      requestingApiKeyId: null,
      requestingAgentRunId: runId,
      source: 'ai_agent',
      originPrincipalKind: 'ai_agent',
      originPrincipalId: fx.agentId,
      actionName: TOOL_NAME,
      actionVersion: 1,
      arguments: { deviceId: fx.deviceId, action: 'restart', serviceName: 'Spooler' },
      argumentDigest: 'c'.repeat(64),
      targetSummary: 'Restart Spooler',
      impactSummary: 'The service restarts',
      reason: 'Wisp race fixture',
      riskTier: 3,
      idempotencyKey: `wisp-proposal:${runId}:0`,
      correlationId: randomUUID(),
      expiresAt: new Date(Date.now() + 60 * 60 * 1000),
      scopeKind: 'device',
      scopeDeviceId: fx.deviceId,
      decidedByUserId: fx.approver.id,
      triggerKind: 'wisp_assessment',
      assessmentAutonomy: 'ask',
      assessmentAutonomyReason: 'grant_live:ask',
      wispOpKey: OP_KEY,
      wispEffectKey: effectKeyOf(fx),
      status: 'executing',
      executionStartedAt: new Date(Date.now() - 60_000),
      ...over,
    };
    const [row] = await db.insert(actionIntents).values(values).returning({ id: actionIntents.id });
    return row!.id;
  });
}

function asPerson<T>(fn: () => Promise<T>): Promise<T> {
  return withDbAccessContext(
    {
      scope: 'organization',
      orgId: fx.orgId,
      accessibleOrgIds: [fx.orgId],
      accessiblePartnerIds: [],
      userId: fx.approver.id,
      currentPartnerId: fx.partnerId,
    },
    fn,
  );
}

async function ackOf(id: string): Promise<{ acked: boolean; by: string | null }> {
  const [row] = (await getTestDb().execute(sql`
    SELECT wisp_ack_at IS NOT NULL AS acked, wisp_ack_by_user_id AS by FROM action_intents WHERE id = ${id}`,
  )) as unknown as Array<{ acked: boolean; by: string | null }>;
  return row!;
}

describe('race 2 — a failure commits during an acknowledgement', () => {
  it('the late failure stays unacknowledged, the operation stays suspended, and the acknowledgement covered exactly what it was shown', async () => {
    // A: a failure the person is shown. B: an attempt of the same operation, still executing.
    const shownId = await seedAttempt(await newRun(fx), { status: 'executing' });
    await sysUpdate(sql`UPDATE action_intents SET status = 'failed', executed_at = now(), wisp_dispatch = 'dispatched',
                         error_code = 'tool_returned_error' WHERE id = ${shownId}`);
    const lateId = await seedAttempt(await newRun(fx), { status: 'executing' });

    const page = await asPerson(() => readWispOperationSuspension(fx.orgId, OP_KEY));
    expect(page.map((p) => p.intentId)).toEqual([shownId]);
    const shown = page.map(({ intentId, kind, adverseAt }) => ({ intentId, kind, adverseAt }));

    // Pause the acknowledgement at its row lock: it has taken the operation lock, read nothing yet.
    const rowGate = await holding([`SELECT id FROM action_intents WHERE id = '${shownId}' FOR UPDATE`]);
    const ack = settle(asPerson(() => acknowledgeWispAttempts(
      { orgId: fx.orgId, opKey: OP_KEY, attempts: shown, userId: fx.approver.id, reason: 'restarted by hand' }, db,
    )));
    await waitUntil('the acknowledgement waits on its row lock', async () => (await waitersBlockedBy(rowGate.pid)).length === 1);
    const [ackWaiter] = await waitersBlockedBy(rowGate.pid);
    expect(ackWaiter!.query).toMatch(/FOR UPDATE/i);

    // B fails after its command was sent: the real terminal write (operation lock, CAS, outbox, evidence).
    const lateRow = await readIntent(lateId);
    let lateSettled = false;
    const failure = settle(terminalizeIntent(lateRow, 'failed', {
      errorCode: 'tool_returned_error',
      executedAt: new Date(),
      wispDispatch: 'dispatched',
    })).finally(() => { lateSettled = true; });
    // Either the failure waits for the operation lock (the correct order), or
    // — had the acknowledgement no lock — it commits right now, mid-acknowledgement.
    await waitUntil('the failure waits on the operation lock, or commits', async () =>
      lateSettled || (await advisoryWaiters()).length >= 1);

    await rowGate.release();
    const ackResult = await within(ack, 15_000, 'the acknowledgement');
    const failResult = await within(failure, 15_000, 'the late failure');
    expect(ackResult.ok, ackResult.ok ? '' : String((ackResult as { error: unknown }).error)).toBe(true);
    expect(failResult).toEqual({ ok: true, value: true });

    // The acknowledgement covered exactly what it was shown.
    expect((ackResult as { ok: true; value: unknown }).value).toEqual({
      acknowledged: [shownId],
      alreadyAcknowledged: [],
      stillSuspended: false,
    });
    expect(await ackOf(shownId)).toEqual({ acked: true, by: fx.approver.id });
    // The late failure is adverse, unacknowledged, and suspends the operation.
    const late = await readIntent(lateId);
    expect({ status: late.status, dispatch: late.wispDispatch }).toEqual({ status: 'failed', dispatch: 'dispatched' });
    expect(await ackOf(lateId)).toEqual({ acked: false, by: null });
    const after = await sys(() => readWispOperationSuspension(fx.orgId, OP_KEY));
    expect(after.map((a) => ({ id: a.intentId, kind: a.kind }))).toEqual([{ id: lateId, kind: 'failed' }]);
  }, 60_000);
});

// ===========================================================================
// 3. A verdict racing a new proposal (Review Focus 3, D5, D7)
// ===========================================================================

/** A row of the holder's service, ingested `offsetSec` from an anchor of the holder attempt (UTC, in SQL). */
async function checkRowAt(intentId: string, watchId: string, status: 'running' | 'stopped', anchor: 'claim' | 'done' | 'due', offsetSec: number) {
  const at = anchor === 'claim'
    ? sql`(SELECT execution_started_at FROM action_intents WHERE id = ${intentId})`
    : anchor === 'done'
      ? sql`(SELECT status_changed_at FROM action_intents WHERE id = ${intentId})`
      : sql`(SELECT due_at FROM ai_agent_fix_watches WHERE id = ${watchId})`;
  await getTestDb().execute(sql`
    INSERT INTO service_process_check_results (org_id, device_id, watch_type, name, status, "timestamp")
    VALUES (${fx.orgId}, ${fx.deviceId}, 'service', 'Spooler', ${status}::check_result_status,
            ((${at}) + make_interval(secs => ${offsetSec}::double precision)) AT TIME ZONE 'UTC')`);
}

describe('race 3 — a verdict racing a new proposal', () => {
  it('guarded until the verdict commits (never a card while the holder has no verdict), then a card', async () => {
    // The holder: a real proposal, released and completed (dispatched), with
    // the watch the release worker opens, four hours ago; phase one recorded a
    // recovery and phase two is due with a fresh running endpoint → `held`.
    const runA = await newRun(fx);
    const holder = await propose(fx, runA);
    expect(holder.status).toBe('pending_approval');
    await sysUpdate(sql`UPDATE action_intents SET status = 'approved', decided_at = now() WHERE id = ${holder.id}`);
    await sysUpdate(sql`UPDATE action_intents SET status = 'executing', execution_started_at = now() - interval '2 minutes' WHERE id = ${holder.id}`);
    await sysUpdate(sql`UPDATE action_intents SET status = 'completed', executed_at = now(), wisp_dispatch = 'dispatched' WHERE id = ${holder.id}`);
    const watchId = (await sys(() => createSweepFixWatchRow({
      intentId: holder.id, orgId: fx.orgId, runId: runA, agentId: fx.agentId, deviceId: fx.deviceId,
      subjectKind: 'service_down', subjectKey: 'Spooler', opKey: OP_KEY,
    })))!;
    await getTestDb().transaction(async (tx) => {
      await tx.execute(sql`SET LOCAL session_replication_role = replica`);
      await tx.execute(sql`
        UPDATE action_intents
           SET execution_started_at = execution_started_at - interval '4 hours',
               executed_at = executed_at - interval '4 hours',
               status_changed_at = status_changed_at - interval '4 hours',
               created_at = created_at - interval '4 hours'
         WHERE id = ${holder.id}`);
      await tx.execute(sql`UPDATE ai_agent_fix_watches SET created_at = created_at - interval '4 hours' WHERE id = ${watchId}`);
    });
    await checkRowAt(holder.id, watchId, 'stopped', 'claim', -300);
    await checkRowAt(holder.id, watchId, 'running', 'done', 1);
    await checkRowAt(holder.id, watchId, 'running', 'done', 60);
    await expect(checkFixWatchPhase1(watchId)).resolves.toEqual({ action: 'recovered' });
    await checkRowAt(holder.id, watchId, 'running', 'due', -300);

    // Pause the verdict transaction after its watch CAS and its stamp, before
    // commit: its next write is the evidence row.
    const evidenceGate = await holding(['LOCK TABLE ai_agent_op_evidence IN ACCESS EXCLUSIVE MODE']);
    const verdict = settle(checkFixWatchPhase2(watchId));
    await waitUntil('the verdict transaction waits on its evidence write', async () =>
      (await waitersBlockedBy(evidenceGate.pid)).length === 1);
    const [verdictWaiter] = await waitersBlockedBy(evidenceGate.pid);
    expect(verdictWaiter!.query).toMatch(/ai_agent_op_evidence/);
    expect(await holdsAdvisory(verdictWaiter!.pid), 'the verdict holds the operation lock').toBe(true);
    expect(await rowLockedElsewhere(holder.id), 'the verdict has stamped the holder (uncommitted)').toBe(true);
    const committed = await readIntent(holder.id);
    expect(committed.wispVerification, 'no verdict is committed yet').toBeNull();

    // A new proposal while the verdict is in flight: guarded by the holder.
    const runB = await newRun(fx, 'second');
    const during = await within(propose(fx, runB), 15_000, 'the proposal during the verdict');
    expect(during.effectGuardedBy).toEqual({ intentId: holder.id, status: 'completed' });
    expect(during.id).toBe(holder.id);
    expect(await rowsForRun(runB), 'a guarded proposal stores nothing').toHaveLength(0);
    expect((await readIntent(holder.id)).wispVerification, 'still no verdict when it was guarded').toBeNull();

    await evidenceGate.release();
    const verdictResult = await within(verdict, 15_000, 'the verdict');
    expect(verdictResult).toEqual({ ok: true, value: { action: 'held_qualified' } });
    expect((await readIntent(holder.id)).wispVerification).toBe('held');

    // The verdict committed: the same proposal is now its own card.
    const after = await propose(fx, runB);
    expect(after.effectGuardedBy).toBeUndefined();
    expect(after.status).toBe('pending_approval');
    expect((await rowsForRun(runB)).map((r) => r.id)).toEqual([after.id]);
  }, 60_000);
});

// ===========================================================================
// Releases through the route (races 4 and 6), as wispRelease.integration
// ===========================================================================

/** The agent proposes the restart; the approver approves through the real route; the row is stamped as a Wisp proposal. */
async function approvedWispRestart(): Promise<string> {
  const deviceId = fx.deviceId;
  const snapshot = await createActionIntent(agentAuth(fx, fx.alertRunId, deviceId), {
    toolName: TOOL_NAME,
    input: { deviceId, action: 'restart', serviceName: 'Spooler' },
    source: 'ai_agent',
    scope: { deviceId },
  });
  expect(snapshot.status).toBe('pending_approval');
  const [approval] = await sys(() =>
    db.select({ id: approvalRequests.id }).from(approvalRequests).where(eq(approvalRequests.intentId, snapshot.id)));
  const payload: Omit<TokenPayload, 'type'> = {
    sub: fx.approver.id, email: fx.approver.email, roleId: fx.approver.roleId, orgId: fx.orgId,
    partnerId: fx.partnerId, scope: 'organization', mfa: true, aep: 1, mep: 1, sid: randomUUID(),
  };
  const app = new Hono();
  app.route('/approvals', approvalRoutes);
  const res = await app.request(`/approvals/${approval!.id}/approve`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${await createAccessToken(payload)}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({}),
  });
  expect(res.status, JSON.stringify(await res.clone().json())).toBe(200);

  await getTestDb().transaction(async (tx) => {
    await tx.execute(sql`SET LOCAL session_replication_role = replica`);
    await tx.execute(sql`
      UPDATE action_intents
         SET trigger_kind = 'wisp_assessment',
             assessment_autonomy = 'ask',
             assessment_autonomy_reason = 'grant_default',
             wisp_op_key = ${OP_KEY},
             wisp_effect_key = ${effectKeyOf(fx)}
       WHERE id = ${snapshot.id}::uuid`);
  });
  const row = await readIntent(snapshot.id);
  expect({ status: row.status, started: row.executionStartedAt }).toEqual({ status: 'approved', started: null });
  return snapshot.id;
}

/** One service check row of the device, ingested `ageSeconds` ago (UTC). */
async function checkRow(status: 'running' | 'stopped', ageSeconds = 60): Promise<void> {
  await getTestDb().execute(sql`
    INSERT INTO service_process_check_results (org_id, device_id, watch_type, name, status, "timestamp")
    VALUES (${fx.orgId}, ${fx.deviceId}, 'service', 'Spooler', ${status},
            (now() AT TIME ZONE 'UTC') - make_interval(secs => ${ageSeconds}::double precision))`);
}

/** Arms the check-read pause: resolves with the backend pid of the claim transaction once it is inside. */
function pauseInCheckRead(): { reached: Promise<number>; open: () => void } {
  let open!: () => void;
  const gate = new Promise<void>((r) => { open = r; });
  let reached!: (pid: number) => void;
  const reachedP = new Promise<number>((r) => { reached = r; });
  h.readHook = async () => {
    h.readHook = null; // one pause only
    const [me] = (await db.execute(sql`SELECT pg_backend_pid() AS pid`)) as unknown as Array<{ pid: number }>;
    reached(Number(me!.pid));
    await gate;
  };
  return { reached: reachedP, open };
}

async function terminate(pid: number): Promise<void> {
  const [row] = (await getTestDb().execute(sql`SELECT pg_terminate_backend(${pid}) AS ok`)) as unknown as Array<{ ok: boolean }>;
  expect(row!.ok, `backend ${pid} terminated`).toBe(true);
}

async function expectUntouchedApproval(id: string): Promise<void> {
  const row = await readIntent(id);
  expect({ status: row.status, started: row.executionStartedAt, errorCode: row.errorCode, dispatch: row.wispDispatch })
    .toEqual({ status: 'approved', started: null, errorCode: null, dispatch: null });
  expect(await outboxEvents(id)).not.toContain('intent_failed');
  expect(h.toolCalls, 'nothing was sent').toBe(0);
}

// ===========================================================================
// 4. A crash between claim and refusal (Review Focus 4, D6)
// ===========================================================================

describe('race 4 — a crash between claim and refusal', () => {
  it('the worker dies in the check read, after the claim → approved, nothing half-written; a retry decides', async () => {
    await checkRow('running');
    const id = await approvedWispRestart();

    const pause = pauseInCheckRead();
    const worker = settle(releaseApprovedIntent(id));
    const pid = await within(pause.reached, 15_000, 'the claim transaction reaching its check read');
    // The claim has run: its row lock is held, or (were it committed on its own) the row says so.
    expect(await rowLockedElsewhere(id) || (await readIntent(id)).status === 'executing', 'the claim has run').toBe(true);

    await terminate(pid);
    pause.open();
    const died = await within(worker, 15_000, 'the killed worker');
    expect(died.ok, 'the worker died').toBe(false);

    await expectUntouchedApproval(id);
    // The job's retry claims it and decides: the service is running → refused, not sent.
    await releaseApprovedIntent(id);
    const row = await readIntent(id);
    expect({ status: row.status, errorCode: row.errorCode, dispatch: row.wispDispatch })
      .toEqual({ status: 'failed', errorCode: 'wisp_service_running', dispatch: 'not_dispatched' });
    expect(h.toolCalls).toBe(0);
  }, 60_000);

  it('the worker dies inside the refusal write, after its CAS → approved, nothing half-written', async () => {
    await checkRow('running');
    const id = await approvedWispRestart();

    // The refusal's last write is its terminal outbox event: hold that table.
    const outboxGate = await holding(['LOCK TABLE intent_outbox IN ACCESS EXCLUSIVE MODE']);
    const worker = settle(releaseApprovedIntent(id));
    await waitUntil('the refusal waits on its outbox write', async () => (await waitersBlockedBy(outboxGate.pid)).length === 1);
    const [refusal] = await waitersBlockedBy(outboxGate.pid);
    expect(refusal!.query).toMatch(/intent_outbox/);
    expect(await holdsAdvisory(refusal!.pid), 'inside terminalizeIntent: the operation lock is held').toBe(true);
    expect(await rowLockedElsewhere(id), 'the refusal CAS has run (uncommitted)').toBe(true);

    await terminate(refusal!.pid);
    await outboxGate.release();
    const died = await within(worker, 15_000, 'the killed worker');
    expect(died.ok, 'the worker died').toBe(false);

    await expectUntouchedApproval(id);
  }, 60_000);

  it('a crash after a passing check → executing, and the reaper ends it indeterminate', async () => {
    await checkRow('stopped');
    const id = await approvedWispRestart();
    h.revalidateFault = new Error('worker died after the check');
    await expect(releaseApprovedIntent(id)).rejects.toBe(h.revalidateFault);
    const claimed = await readIntent(id);
    expect({ status: claimed.status, started: claimed.executionStartedAt !== null }).toEqual({ status: 'executing', started: true });

    await sysUpdate(sql`UPDATE action_intents SET execution_started_at = now() - interval '30 minutes' WHERE id = ${id}::uuid`);
    expect(await sys(() => reapStaleExecutingWispIntents())).toBe(1);
    const row = await readIntent(id);
    expect({ status: row.status, errorCode: row.errorCode, dispatch: row.wispDispatch })
      .toEqual({ status: 'failed', errorCode: 'execution_lost', dispatch: 'indeterminate' });
    expect(h.toolCalls).toBe(0);
  }, 60_000);
});

// ===========================================================================
// 5. A replay racing a new proposal (D5: the own row first, under the lock)
// ===========================================================================

/**
 * Holds the effect lock, starts `first`, waits until it queues on the lock,
 * starts `second`, waits until both queue, then releases: the lock is granted
 * in queue order, so `first` decides before `second`.
 */
async function raceInOrder<A, B>(effectKey: string, first: () => Promise<A>, second: () => Promise<B>) {
  const lockKey = wispEffectLockKey(fx.orgId, fx.deviceId, effectKey);
  const gate = await holding([`SELECT pg_advisory_xact_lock(hashtextextended('${lockKey}', 0))`]);
  const p1 = settle(first());
  await waitUntil('the first writer queues on the effect lock', async () => (await waitersBlockedBy(gate.pid)).length === 1);
  const p2 = settle(second());
  await waitUntil('both writers queue on the effect lock', async () => (await advisoryWaiters()).length === 2);
  for (const w of await lockWaiters()) expect(w.query).toMatch(/pg_advisory_xact_lock/);
  await gate.release();
  const r1 = await within(p1, 15_000, 'the first writer');
  const r2 = await within(p2, 15_000, 'the second writer');
  if (!r1.ok) throw r1.error;
  if (!r2.ok) throw r2.error;
  return [r1.value, r2.value] as const;
}

describe('race 5 — a replay racing a new proposal', () => {
  it('the holder ended, the new proposal first: it is a card; the replay still returns its own row', async () => {
    const runA = await newRun(fx);
    const a = await propose(fx, runA);
    await sysUpdate(sql`UPDATE action_intents SET status = 'rejected', decided_at = now() WHERE id = ${a.id}`);
    const runB = await newRun(fx, 'second');

    const [fresh, replay] = await raceInOrder(effectKeyOf(fx), () => propose(fx, runB), () => propose(fx, runA));

    expect(fresh.effectGuardedBy).toBeUndefined();
    expect(fresh.status).toBe('pending_approval');
    expect({ id: replay.id, replayed: replay.replayed, status: replay.status, guardedBy: replay.effectGuardedBy })
      .toEqual({ id: a.id, replayed: true, status: 'rejected', guardedBy: undefined });
    expect((await rowsForRun(runA)).map((r) => r.id)).toEqual([a.id]);
    expect((await rowsForRun(runB)).map((r) => r.id)).toEqual([fresh.id]);
    expect((await rowsOfEffect(fx)).filter((r) => r.status === 'pending_approval').map((r) => r.id)).toEqual([fresh.id]);
  }, 60_000);

  it('the holder ended, the replay first: the replay returns its own row; the new proposal is a card', async () => {
    const runA = await newRun(fx);
    const a = await propose(fx, runA);
    await sysUpdate(sql`UPDATE action_intents SET status = 'rejected', decided_at = now() WHERE id = ${a.id}`);
    const runB = await newRun(fx, 'second');

    const [replay, fresh] = await raceInOrder(effectKeyOf(fx), () => propose(fx, runA), () => propose(fx, runB));

    expect({ id: replay.id, replayed: replay.replayed, status: replay.status, guardedBy: replay.effectGuardedBy })
      .toEqual({ id: a.id, replayed: true, status: 'rejected', guardedBy: undefined });
    expect(fresh.effectGuardedBy).toBeUndefined();
    expect(fresh.status).toBe('pending_approval');
    expect((await rowsForRun(runA)).map((r) => r.id)).toEqual([a.id]);
    expect((await rowsForRun(runB)).map((r) => r.id)).toEqual([fresh.id]);
  }, 60_000);

  it('the holder live: the new proposal is guarded by it; the replay returns it as its own; one row', async () => {
    const runA = await newRun(fx);
    const a = await propose(fx, runA);
    const runB = await newRun(fx, 'second');

    const [fresh, replay] = await raceInOrder(effectKeyOf(fx), () => propose(fx, runB), () => propose(fx, runA));

    expect({ id: fresh.id, guardedBy: fresh.effectGuardedBy }).toEqual({ id: a.id, guardedBy: { intentId: a.id, status: 'pending_approval' } });
    expect({ id: replay.id, replayed: replay.replayed, status: replay.status, guardedBy: replay.effectGuardedBy })
      .toEqual({ id: a.id, replayed: true, status: 'pending_approval', guardedBy: undefined });
    expect(await rowsForRun(runB)).toHaveLength(0);
    expect((await rowsOfEffect(fx)).map((r) => r.id)).toEqual([a.id]);
  }, 60_000);
});

// ===========================================================================
// 6. Two workers racing one claim (R1, Review Focus 5)
// ===========================================================================

describe('race 6 — two workers racing one claim (R1)', () => {
  it('the loser loaded approved, lost the CAS to an uncommitted claim, and wrote nothing', async () => {
    await checkRow('stopped');
    const id = await approvedWispRestart();
    const outboxBefore = await outboxEvents(id);

    // Worker A claims and stops inside its claim transaction, before its check read.
    const pause = pauseInCheckRead();
    let openTool!: () => void;
    h.toolBarrier = new Promise<void>((r) => { openTool = r; });
    const workerA = settle(releaseApprovedIntent(id));
    const pidA = await within(pause.reached, 15_000, 'worker A reaching its check read');
    expect(h.reads).toBe(1);

    // Worker B loads the same row — still `approved` to it — and its claim waits on A's uncommitted one.
    let bSettled = false;
    const workerB = settle(releaseApprovedIntent(id)).finally(() => { bSettled = true; });
    await waitUntil('worker B waits on A\'s claim', async () => (await waitersBlockedBy(pidA)).length === 1);
    const [bWaiter] = await waitersBlockedBy(pidA);
    // W03b (B10): the claim takes the operation lock before its CAS, so B
    // waits on A's operation lock (held by A's uncommitted claim), not yet on
    // the row; either way B cannot claim before A commits.
    expect(bWaiter!.query, 'B is blocked on the operation lock ahead of its claim CAS').toMatch(/pg_advisory_xact_lock\(hashtextextended/i);
    expect(bSettled).toBe(false);

    // A reads (stopped → admitted) and commits its claim; B's CAS now loses.
    pause.open();
    const b = await within(workerB, 15_000, 'worker B');
    expect(b.ok, b.ok ? '' : String((b as { error: unknown }).error)).toBe(true);
    // A is paused before its command is sent: everything below is B's doing, or not.
    await waitUntil('worker A reached dispatch', async () => h.toolCalls === 1);

    expect(h.reads, 'the losing worker read no check row').toBe(1);
    const mid = await readIntent(id);
    expect({ status: mid.status, errorCode: mid.errorCode, dispatch: mid.wispDispatch })
      .toEqual({ status: 'executing', errorCode: null, dispatch: null });
    expect(await outboxEvents(id), 'the losing worker wrote no outbox event').toEqual(outboxBefore);

    openTool();
    const a = await within(workerA, 15_000, 'worker A');
    expect(a.ok, a.ok ? '' : String((a as { error: unknown }).error)).toBe(true);
    const done = await readIntent(id);
    expect({ status: done.status, errorCode: done.errorCode, dispatch: done.wispDispatch })
      .toEqual({ status: 'completed', errorCode: null, dispatch: 'dispatched' });
    expect(h.toolCalls).toBe(1);
    expect(h.reads).toBe(1);
    const terminalEvents = (await outboxEvents(id)).filter((e) => !outboxBefore.includes(e));
    expect(terminalEvents, 'exactly one terminal event, the winner\'s').toEqual(['intent_completed']);
  }, 60_000);
});
