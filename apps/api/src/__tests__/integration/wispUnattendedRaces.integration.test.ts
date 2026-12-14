/**
 * #12956 W03b Task 7 (B2, B5, B8, B10, B16; plan D4, D5, D9; Review Focus 1,
 * 3) — the unattended decision and the claim (transaction L) racing the
 * writers they share rows and locks with, on real Postgres.
 *
 * Every racing party is the real code: the decision (`decideWispUnattended`),
 * the claim (`deliverWispUnattended`), the person's decide through the real
 * approvals route, the real device move (`moveDeviceOrgInTransaction`), the
 * real reinstall boundary (`runInstallIncarnationBoundary`), the kill switch
 * writer (`bumpAiKillState`), the grant writers (`pauseGrant`,
 * `updateGrantSettings`, `revokeGrant`), the person-approved Wisp claim
 * (`releaseApprovedIntent` → `claimWispServiceRestart`) and the ordinary
 * act-mode reservation (`revalidateActExecution`).
 *
 * Interleavings are forced with barriers only:
 *  - the decision's and the delivery's own test hooks, which pause a party
 *    while it holds its locks (the hook reads the paused backend's pid on its
 *    own transaction's connection);
 *  - a THIRD connection (the superuser) that holds one lock a party needs, so
 *    that party stops exactly there with every earlier lock held. L takes its
 *    locks in a fixed order (operation, exposure, kill row, grant row, device
 *    row, intent row), so holding the INTENT row stops L with the kill, grant
 *    and device locks held, and holding the OPERATION lock stops L before any
 *    of them.
 * A case moves on only when the catalog shows the expected party waiting
 * where the race needs it (`pg_stat_activity` + `pg_blocking_pids`), naming
 * what it waits in and on whom, so a writer caught somewhere else fails the
 * barrier loudly instead of passing vacuously. The only polling is that wait
 * (bounded), and one wait for the database clock to pass a stored deadline.
 *
 * After its claim commits, L is stopped by its `afterCommit` hook (a crash
 * after the claim, as wispUnattendedDelivery's B19 case), so nothing is sent:
 * these cases are about what the claim decides and what it holds.
 *
 * Not built here, with the reason:
 *  - Person vs policy, person first (approve and decline) and policy first
 *    then the person approving: `wispCardFirst.integration` (B2) covers them;
 *    this suite adds the two orders it lacks.
 *  - A delay past `release_by` before the binding statement on its own:
 *    `wispUnattendedDelivery.integration` (B8). Here only with a second,
 *    concurrent claimer.
 *  - A grant revision bump through the real refresh route: the refresh needs
 *    a step-up grant; the revision comparison is `wispUnattendedDelivery`'s
 *    B9 case. The grant writers here are pause, lowering and revoke.
 *  - Org erasure against L: `cascadeDeleteOrg` deletes one table per
 *    transaction (`tenantCascade.ts`, "each table in its OWN system-context
 *    transaction"), so it never holds an intent row while waiting for a
 *    device row; the 40P01 cycle is not reachable through it.
 *
 * Run (per-worktree test stack up):
 *   cd apps/api && npx vitest run --config vitest.integration.config.ts \
 *     src/__tests__/integration/wispUnattendedRaces.integration.test.ts
 */
import './setup';
import { getTestDb } from './setup';

import { randomUUID } from 'node:crypto';
import postgres from 'postgres';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import { Hono } from 'hono';

vi.mock('../../jobs/workerObservability', () => ({ attachWorkerObservability: vi.fn() }));

import { db, withDbAccessContext, withSystemDbAccessContext } from '../../db';
import { actionIntents, deviceCommands } from '../../db/schema';
import type { AuthContext } from '../../middleware/auth';
import { releaseApprovedIntent } from '../../jobs/intentReleaseWorker';
import { approvalRoutes } from '../../routes/approvals';
import { createAccessToken, type TokenPayload } from '../../services/jwt';
import { bumpAiKillState, _resetAiKillStateCacheForTest } from '../../services/aiKillState';
import { resolveActOperation } from '../../services/aiAgents/actManifest';
import { revalidateActExecution } from '../../services/aiAgents/actRevalidation';
import { resolveEffectiveAgentSystem } from '../../services/aiAgents/effectivePolicy';
import { moveDeviceOrgInTransaction } from '../../services/deviceOrgMove/moveDeviceOrgInTransaction';
import { runInstallIncarnationBoundary } from '../../services/deviceInstallBoundary';
import { pauseGrant, revokeGrant, updateGrantSettings } from '../../services/wisp/grants';
import { wispOperationLockKey } from '../../services/wisp/effectIdentity';
import { __setWispDecisionTestHooks, decideWispUnattended } from '../../services/wisp/unattendedDecision';
import { __setWispDeliveryTestHooks, deliverWispUnattended } from '../../services/wisp/unattendedDelivery';
import { createDevice, createOrganization, createSite } from './db-utils';
import {
  OP_KEY,
  armActing,
  asSystem,
  checkRow,
  installFakeAgent,
  proposeAndDecide,
  seedApprover,
  seedBaseWorld,
  seedRun,
  setDevice,
  setKill,
  withTriggersOff,
  type UnattendedBaseWorld,
  type WorldOptions,
} from './wispUnattendedFixtures';

type World = UnattendedBaseWorld & { approver: { roleId: string; email: string } };

const SECOND_SERVICE = 'W32Time';

// ===========================================================================
// Barriers: a third connection holds a lock; the catalog says who waits where
// (as wispPromotionRaces.integration)
// ===========================================================================

interface Holder {
  pid: number;
  release: () => Promise<void>;
}

let holders: Holder[] = [];
/** Every pause a case opened, opened again after the case so a failed barrier never leaves a transaction behind. */
let openGates: Array<() => void> = [];

/** One superuser connection, `statements` in a transaction, kept open until `release()`. */
async function hold(statements: string[]): Promise<Holder> {
  const client = postgres(process.env.DATABASE_URL ?? '', { max: 1, onnotice: () => {} });
  let unlock!: () => void;
  const gateP = new Promise<void>((r) => { unlock = r; });
  let ready!: (pid: number) => void;
  let failed!: (err: unknown) => void;
  const isReady = new Promise<number>((resolve, reject) => { ready = resolve; failed = reject; });
  const done = client.begin(async (tx) => {
    const [me] = await tx`SELECT pg_backend_pid() AS pid`;
    for (const statement of statements) await tx.unsafe(statement);
    ready(Number(me!.pid));
    await gateP;
  }).catch((err: unknown) => { failed(err); });
  const pid = await isReady;
  let released = false;
  const holder: Holder = {
    pid,
    release: async () => {
      if (released) return;
      released = true;
      unlock();
      await done;
      await client.end({ timeout: 5 });
    },
  };
  holders.push(holder);
  return holder;
}

const opLockSql = (orgId: string) =>
  `SELECT pg_advisory_xact_lock(hashtextextended('${wispOperationLockKey(orgId, OP_KEY)}', 0))`;
const exposureLockSql = (orgId: string) =>
  `SELECT pg_advisory_xact_lock(hashtextextended('ai-exposure:${orgId}', 0))`;
const intentRowLockSql = (intentId: string) => `SELECT id FROM action_intents WHERE id = '${intentId}' FOR UPDATE`;

interface Waiter { pid: number; query: string; blockers: number[] }

/** Writers run as `breeze_app`; holders and the harness as the superuser. */
async function lockWaiters(): Promise<Waiter[]> {
  const rows = (await getTestDb().execute(sql`
    SELECT pid, query, pg_blocking_pids(pid) AS blockers
      FROM pg_stat_activity
     WHERE datname = current_database() AND usename = 'breeze_app' AND cardinality(pg_blocking_pids(pid)) > 0`,
  )) as unknown as Array<{ pid: number; query: string; blockers: number[] }>;
  return rows.map((r) => ({ pid: Number(r.pid), query: r.query, blockers: (r.blockers ?? []).map(Number) }));
}

/**
 * Waits (bounded) until a `breeze_app` backend is blocked by `blockedBy` in a
 * statement matching `query`, and returns it. `except` excludes backends
 * already identified as another party.
 */
async function untilWaiting(
  what: string,
  query: RegExp,
  blockedBy: number,
  except: number[] = [],
  ms = 15_000,
): Promise<Waiter> {
  const deadline = Date.now() + ms;
  for (;;) {
    const found = (await lockWaiters()).find((w) =>
      query.test(w.query) && w.blockers.includes(blockedBy) && !except.includes(w.pid));
    if (found) return found;
    if (Date.now() > deadline) {
      const waiting = await getTestDb().execute(sql`
        SELECT l.pid, l.locktype, l.relation::regclass::text AS relation, l.mode, l.transactionid::text AS xid,
               left(a.query, 120) AS query, pg_blocking_pids(l.pid) AS blockers
          FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid
         WHERE NOT l.granted AND a.datname = current_database()`);
      throw new Error(`barrier: ${what} was not seen waiting behind backend ${blockedBy} within ${ms} ms; ungranted locks: ${JSON.stringify(waiting)}`);
    }
    await new Promise((r) => setTimeout(r, 25));
  }
}

const OP_LOCK_WAIT = /pg_advisory_xact_lock\(hashtextextended/i;
// A blocked read of action_intents is a row-lock wait. The full-row select's text is cut at
// track_activity_query_size before its FOR UPDATE, so it is matched by a column only that table has.
const INTENT_ROW_WAIT = /(from "action_intents"[\s\S]*for update)|^select "id", "org_id"[\s\S]*"wisp_command_id"/i;
const DEVICE_KEY_SHARE_WAIT = /from devices[\s\S]*for key share/i;
const DEVICE_FOR_UPDATE_WAIT = /from "devices"[\s\S]*for update/i;

interface Gate {
  /** Resolves with the paused party's backend pid once it reached the hook. */
  reached: Promise<number>;
  release: () => void;
  hook: () => Promise<void>;
}

/** A hook that pauses its caller until `release()`, reporting the caller's backend (its transaction's connection). */
function gate(): Gate {
  let markReached!: (pid: number) => void;
  let release!: () => void;
  const reached = new Promise<number>((r) => { markReached = r; });
  const released = new Promise<void>((r) => { release = r; });
  openGates.push(release);
  return {
    reached,
    release,
    hook: async () => {
      const [row] = (await db.execute(sql`SELECT pg_backend_pid() AS pid`)) as unknown as Array<{ pid: number }>;
      markReached(Number(row!.pid));
      await released;
    },
  };
}

type Settled<T> = { ok: true; value: T } | { ok: false; error: unknown };

function settle<T>(p: Promise<T>): Promise<Settled<T>> {
  return p.then(
    (value) => ({ ok: true as const, value }),
    (error: unknown) => ({ ok: false as const, error }),
  );
}

/** A deadlock is never a designed outcome in this suite. */
function expectNoDeadlock(r: Settled<unknown>, who: string): void {
  if (!r.ok) {
    const text = String((r as { error: unknown }).error);
    const code = ((r as { error: { code?: string; cause?: { code?: string } } }).error)?.code
      ?? ((r as { error: { cause?: { code?: string } } }).error)?.cause?.code;
    expect(code, `${who} deadlocked: ${text}`).not.toBe('40P01');
    expect(text, `${who}`).not.toMatch(/deadlock/i);
  }
}

/** L stops right after its commit (the claim), before anything is sent. */
class StopAfterClaim extends Error {
  constructor() { super('stopped after the claim (test)'); }
}

function stopAfterClaim(): void {
  __setWispDeliveryTestHooks({ afterCommit: () => { throw new StopAfterClaim(); } });
}

// ===========================================================================
// The world
// ===========================================================================

beforeEach(async () => {
  holders = [];
  openGates = [];
  await setKill(false);
  _resetAiKillStateCacheForTest();
});

afterEach(async () => {
  for (const open of openGates) open();
  openGates = [];
  for (const holder of holders) await holder.release().catch(() => undefined);
  holders = [];
  vi.unstubAllEnvs();
  __setWispDecisionTestHooks({});
  __setWispDeliveryTestHooks({});
});

afterAll(async () => {
  const relay = await import('../../services/agentCommandRelay');
  await relay.shutdownAgentCommandRelayQueue();
});

async function q<T>(statement: ReturnType<typeof sql>): Promise<T[]> {
  return (await getTestDb().execute(statement)) as unknown as T[];
}

async function world(opts: WorldOptions = {}): Promise<World> {
  const w = await seedBaseWorld(opts);
  armActing(w.orgId);
  // A person who could decide the card: without one the card closes at creation.
  const approver = await seedApprover(w);
  return { ...w, approver };
}

/** One proposal through the real creation path and the real decision; asserts it was authorised. */
async function authorized(w: World, o: { runId?: string } = {}): Promise<string> {
  const intentId = await proposeAndDecide(w, o);
  const row = await readIntent(intentId);
  expect(row.status, 'the decision authorised the proposal').toBe('approved');
  expect(row.decidedVia).toBe('policy');
  return intentId;
}

async function readIntent(id: string) {
  const [row] = await asSystem(() => db.select().from(actionIntents).where(eq(actionIntents.id, id)).limit(1));
  return row!;
}

async function commandsFor(deviceId: string) {
  return getTestDb().select().from(deviceCommands).where(eq(deviceCommands.deviceId, deviceId));
}

const ledger = (orgId: string) => q<{ id: string; source: string; device_id: string; intent_id: string | null }>(sql`
  SELECT id, source, device_id, intent_id FROM ai_unattended_exposure WHERE org_id = ${orgId} ORDER BY reserved_at, id`);
const approvals = (intentId: string) => q<{ user_id: string; status: string }>(sql`
  SELECT user_id, status FROM approval_requests WHERE intent_id = ${intentId} ORDER BY created_at, id`);
const outbox = async (intentId: string) =>
  (await q<{ event_type: string }>(sql`SELECT event_type FROM intent_outbox WHERE intent_id = ${intentId}`)).map((r) => r.event_type).sort();
const policyAudit = (intentId: string) => q<{ id: string }>(sql`
  SELECT id FROM audit_logs WHERE resource_id = ${intentId} AND initiated_by = 'policy'`);

/** A withdrawn attempt: cancelled with the reason, no command, the terminal outbox row. */
async function expectWithdrawn(w: World, intentId: string, reason: string): Promise<void> {
  const row = await readIntent(intentId);
  expect({ status: row.status, errorCode: row.errorCode, command: row.wispCommandId }).toEqual({
    status: 'cancelled', errorCode: `wisp_withdrawn:${reason}`, command: null,
  });
  expect(await commandsFor(w.deviceId)).toEqual([]);
  expect(await outbox(intentId)).toContain('intent_cancelled');
}

/** The claim committed under the state L read: executing, bound to the one command, which is `sent`. */
async function expectClaimed(w: World, intentId: string): Promise<string> {
  const row = await readIntent(intentId);
  const cmds = await commandsFor(w.deviceId);
  expect(cmds, 'exactly one command').toHaveLength(1);
  expect({ status: row.status, command: row.wispCommandId }).toEqual({ status: 'executing', command: cmds[0]!.id });
  return cmds[0]!.id;
}

/** Starts L for an authorised attempt and waits until it holds every share lock and waits on the intent row a holder has. */
async function lHeldBeforeTheIntent(w: World, intentId: string): Promise<{ l: Promise<Settled<unknown>>; lPid: number; intentHolder: Holder }> {
  const intentHolder = await hold([intentRowLockSql(intentId)]);
  stopAfterClaim();
  const l = settle(deliverWispUnattended(intentId));
  const lWait = await untilWaiting('L locking the intent row', INTENT_ROW_WAIT, intentHolder.pid);
  return { l, lPid: lWait.pid, intentHolder };
}

/** Starts L and waits until it waits on the operation lock a holder has (after its unlocked routing read, before any other lock). */
async function lBeforeItsLocks(w: World, intentId: string): Promise<{ l: Promise<Settled<unknown>>; opHolder: Holder }> {
  const opHolder = await hold([opLockSql(w.orgId)]);
  const l = settle(deliverWispUnattended(intentId));
  await untilWaiting('L taking the operation lock', OP_LOCK_WAIT, opHolder.pid);
  return { l, opHolder };
}

// --- writers ---------------------------------------------------------------

async function targetOrg(w: World): Promise<{ orgId: string; siteId: string }> {
  const org = await createOrganization({ partnerId: w.partnerId });
  const site = await createSite({ orgId: org.id });
  return { orgId: org.id, siteId: site!.id };
}

/** The real move, in its own transaction; `pauseBeforeCommit` keeps it open (its pid reported) until the gate opens. */
function moveDevice(
  w: World,
  target: { orgId: string; siteId: string },
  pauseBeforeCommit?: { reached: (pid: number) => void; until: Promise<void> },
): Promise<void> {
  return withSystemDbAccessContext(() => db.transaction(async (tx) => {
    await moveDeviceOrgInTransaction(tx, {
      deviceId: w.deviceId, sourceOrgId: w.orgId, targetOrgId: target.orgId,
      targetSiteId: target.siteId, targetOrgName: 'target', deviceLinkGroupId: null,
      acceptCurrencyMismatch: false, actor: { userId: w.userId, allowedSiteIds: undefined },
      stepUp: null, via: 'generic_move',
    });
    if (pauseBeforeCommit) {
      const [row] = (await tx.execute(sql`SELECT pg_backend_pid() AS pid`)) as unknown as Array<{ pid: number }>;
      pauseBeforeCommit.reached(Number(row!.pid));
      await pauseBeforeCommit.until;
    }
  }));
}

/** The real reinstall boundary (n → n+1), in its own system transaction. */
async function reinstall(w: World): Promise<void> {
  const [row] = await q<{ n: number }>(sql`SELECT install_incarnation AS n FROM devices WHERE id = ${w.deviceId}`);
  await withSystemDbAccessContext(() => runInstallIncarnationBoundary({
    deviceId: w.deviceId, expectedIncarnation: Number(row!.n), actorUserId: null,
  }));
}

function grantorAuth(w: World): AuthContext {
  return {
    principal: { kind: 'user_session' },
    user: { id: w.grantorId, email: 'grantor@example.com', name: 'Grantor', isPlatformAdmin: false },
    token: { sid: randomUUID(), mfa: true } as never,
    partnerId: w.partnerId,
    orgId: null,
    scope: 'partner',
    accessibleOrgIds: [w.orgId],
    partnerOrgAccess: 'all',
    orgCondition: () => undefined,
    canAccessOrg: (id: string) => id === w.orgId,
  } as AuthContext;
}

function asGrantor<T>(w: World, fn: () => Promise<T>): Promise<T> {
  return withDbAccessContext({
    scope: 'partner', orgId: null, accessibleOrgIds: [w.orgId], accessiblePartnerIds: [w.partnerId],
    userId: w.grantorId, currentPartnerId: w.partnerId,
  }, fn);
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

// ===========================================================================
// 1. Person vs policy: the two orders wispCardFirst does not cover (B2)
// ===========================================================================

describe('person vs policy: the orders wispCardFirst does not cover (B2)', () => {
  it('the policy holds the row before its compare-and-set, the person DECLINES and waits: the policy wins, the decline writes nothing', async () => {
    const w = await world();
    const intentId = await proposeAndDecide(w, { decide: false });
    const g = gate();
    __setWispDecisionTestHooks({ beforeAuthorize: g.hook });
    const policy = settle(decideWispUnattended(intentId));
    const policyPid = await g.reached;
    const person = settle(personDecides(w, intentId, 'deny'));
    await untilWaiting('the person\'s decline locking the intent', INTENT_ROW_WAIT, policyPid);
    g.release();

    const policyResult = await policy;
    expectNoDeadlock(policyResult, 'the decision');
    expect(policyResult).toEqual({ ok: true, value: 'authorized' });
    const answer = await person;
    expectNoDeadlock(answer, 'the person');
    expect(answer.ok && answer.value.status, JSON.stringify(answer)).not.toBe(200);

    const row = await readIntent(intentId);
    expect(row).toMatchObject({
      status: 'approved', decidedVia: 'policy', policyDecisionState: 'authorized', decidedByUserId: null,
      wispUnattendedReason: 'authorized',
    });
    expect((await approvals(intentId)).every((a) => a.status === 'expired')).toBe(true);
    expect(await outbox(intentId)).toEqual(['intent_approved', 'intent_created']);
    expect(await policyAudit(intentId)).toHaveLength(1);
    expect((await ledger(w.orgId)).filter((r) => r.intent_id === intentId)).toHaveLength(1);
  }, 30_000);

  it('a refusal holds the row before its commit, the person APPROVES and waits: the refusal is recorded, then the person wins; nothing policy-side', async () => {
    const w = await world({ orgNames: ['SomethingElse'] });
    const intentId = await proposeAndDecide(w, { decide: false });
    const g = gate();
    __setWispDecisionTestHooks({ afterRefusalWrite: g.hook });
    const policy = settle(decideWispUnattended(intentId));
    const policyPid = await g.reached;
    const person = settle(personDecides(w, intentId, 'approve'));
    await untilWaiting('the person\'s approval locking the intent', INTENT_ROW_WAIT, policyPid);
    g.release();

    const policyResult = await policy;
    expectNoDeadlock(policyResult, 'the decision');
    expect(policyResult).toEqual({ ok: true, value: 'refused' });
    const answer = await person;
    expectNoDeadlock(answer, 'the person');
    expect(answer.ok && answer.value.status, JSON.stringify(answer)).toBe(200);

    const row = await readIntent(intentId);
    expect(row).toMatchObject({
      status: 'approved', decidedByUserId: w.approverId, policyDecisionState: 'human_required',
      wispUnattendedReason: 'person:policy:service_not_listed', wispDecisionPromotionId: null, policyReservationId: null,
    });
    expect(row.decidedVia).not.toBe('policy');
    expect(await ledger(w.orgId)).toEqual([]);
    expect(await policyAudit(intentId)).toEqual([]);
    expect((await approvals(intentId)).find((a) => a.user_id === w.approverId)!.status).toBe('approved');
  }, 30_000);
});

// ===========================================================================
// 2. Device move and reinstall vs the claim (B5)
// ===========================================================================

describe('device move vs the claim (B5): no deadlock, one coherent outcome', () => {
  it('the move commits while L waits for the operation lock: L withdraws claim:scope_mismatch, no command', async () => {
    const w = await world();
    await installFakeAgent(w);
    const intentId = await authorized(w);
    const target = await targetOrg(w);
    const { l, opHolder } = await lBeforeItsLocks(w, intentId);
    await moveDevice(w, target);
    await opHolder.release();

    const result = await l;
    expectNoDeadlock(result, 'L');
    expect(result).toEqual({ ok: true, value: { outcome: 'withdrawn', reason: 'claim:scope_mismatch' } });
    await expectWithdrawn(w, intentId, 'claim:scope_mismatch');
  }, 30_000);

  it('the move holds the device row first: L waits on its key-share lock, the move commits, L withdraws claim:scope_mismatch', async () => {
    const w = await world();
    await installFakeAgent(w);
    const intentId = await authorized(w);
    const target = await targetOrg(w);
    let moveReached!: (pid: number) => void;
    const movePid = new Promise<number>((r) => { moveReached = r; });
    let commitMove!: () => void;
    const until = new Promise<void>((r) => { commitMove = r; });
    openGates.push(commitMove);
    const move = settle(moveDevice(w, target, { reached: moveReached, until }));
    const mPid = await movePid;

    const l = settle(deliverWispUnattended(intentId));
    await untilWaiting('L key-share locking the device', DEVICE_KEY_SHARE_WAIT, mPid);
    commitMove();

    const moved = await move;
    expectNoDeadlock(moved, 'the move');
    expect(moved.ok, JSON.stringify(moved)).toBe(true);
    const result = await l;
    expectNoDeadlock(result, 'L');
    expect(result).toEqual({ ok: true, value: { outcome: 'withdrawn', reason: 'claim:scope_mismatch' } });
    await expectWithdrawn(w, intentId, 'claim:scope_mismatch');
  }, 30_000);

  it('L holds the device key-share lock first: the move waits until L commits, then moves; the command bound before the move is the only one', async () => {
    const w = await world();
    await installFakeAgent(w);
    const intentId = await authorized(w);
    const target = await targetOrg(w);
    const { l, lPid, intentHolder } = await lHeldBeforeTheIntent(w, intentId);

    const move = settle(moveDevice(w, target));
    await untilWaiting('the move locking the device', DEVICE_FOR_UPDATE_WAIT, lPid);
    expect((await readIntent(intentId)).status, 'nothing moved while L holds the device').toBe('approved');
    await intentHolder.release();

    const result = await l;
    expectNoDeadlock(result, 'L');
    expect(!result.ok && (result as { error: unknown }).error instanceof StopAfterClaim, String(!result.ok && (result as { error: unknown }).error)).toBe(true);
    const moved = await move;
    expectNoDeadlock(moved, 'the move');
    expect(moved.ok, JSON.stringify(moved)).toBe(true);

    const commandId = await expectClaimed(w, intentId);
    const [cmd] = await commandsFor(w.deviceId);
    expect(cmd!.status, 'a sent command is not cancelled by the move').toBe('sent');
    const row = await readIntent(intentId);
    // The move ran after the claim: it tombstoned the live intent's device pointer.
    expect(row.scopeDeviceId).toBeNull();
    expect(row.wispCommandId).toBe(commandId);
    const [device] = await q<{ org_id: string }>(sql`SELECT org_id FROM devices WHERE id = ${w.deviceId}`);
    expect(device!.org_id).toBe(target.orgId);
  }, 30_000);
});

describe('device reinstall vs the claim (B5)', () => {
  it('the reinstall commits while L waits for the operation lock: L withdraws claim:scope_mismatch, no command', async () => {
    const w = await world();
    await installFakeAgent(w);
    const intentId = await authorized(w);
    const { l, opHolder } = await lBeforeItsLocks(w, intentId);
    await reinstall(w);
    await opHolder.release();

    const result = await l;
    expectNoDeadlock(result, 'L');
    expect(result).toEqual({ ok: true, value: { outcome: 'withdrawn', reason: 'claim:scope_mismatch' } });
    await expectWithdrawn(w, intentId, 'claim:scope_mismatch');
  }, 30_000);

  it('L holds the device key-share lock first: the reinstall waits until L commits, then supersedes the one bound command', async () => {
    const w = await world();
    await installFakeAgent(w);
    const intentId = await authorized(w);
    const { l, lPid, intentHolder } = await lHeldBeforeTheIntent(w, intentId);

    const boundary = settle(reinstall(w));
    await untilWaiting('the reinstall locking the device', DEVICE_FOR_UPDATE_WAIT, lPid);
    await intentHolder.release();

    const result = await l;
    expectNoDeadlock(result, 'L');
    expect(!result.ok && (result as { error: unknown }).error instanceof StopAfterClaim).toBe(true);
    const done = await boundary;
    expectNoDeadlock(done, 'the reinstall');
    expect(done.ok, JSON.stringify(done)).toBe(true);

    const row = await readIntent(intentId);
    const cmds = await commandsFor(w.deviceId);
    expect(cmds).toHaveLength(1);
    expect(row.status).toBe('executing');
    expect(row.wispCommandId).toBe(cmds[0]!.id);
    // The boundary ran after the claim: it supersedes the old install's open command and tombstones the intent.
    expect(cmds[0]!.status).toBe('cancelled');
    expect((cmds[0]!.result as { reason?: string } | null)?.reason).toBe('superseded_by_reattach');
    expect(row.scopeDeviceId).toBeNull();
  }, 30_000);
});

// ===========================================================================
// 3. Kill and grant writers before and after L's share locks (B5)
// ===========================================================================

type Writer = { name: string; run: (w: World) => Promise<unknown>; table: RegExp };

const WRITERS: Record<'kill' | 'pause' | 'lower' | 'revoke', Writer> = {
  kill: { name: 'the kill switch engaged', run: () => bumpAiKillState(true, 'race test'), table: /update "ai_kill_state"/i },
  pause: { name: 'the grant paused', run: (w) => pauseGrant(w.grantId, 'budget_exhausted'), table: /update "wisp_grants"/i },
  lower: {
    name: 'the grant lowered to Ask',
    run: (w) => asGrantor(w, () => updateGrantSettings({ auth: grantorAuth(w), grantId: w.grantId, patch: { assessmentAutonomy: 'ask' } })),
    table: /update "wisp_grants"/i,
  },
  revoke: {
    name: 'the grant revoked',
    run: (w) => asGrantor(w, () => revokeGrant({ auth: grantorAuth(w), grantId: w.grantId })),
    table: /update "wisp_grants"/i,
  },
};

describe('kill and grant writers that commit before L takes its share locks (B5): withdrawn', () => {
  it.each([
    ['kill', 'kill:engaged'],
    ['pause', 'grant:paused'],
    ['lower', 'grant:level'],
    ['revoke', 'grant:ended'],
  ] as const)('%s while L waits for the operation lock → withdrawn %s', async (key, reason) => {
    const w = await world();
    await installFakeAgent(w);
    const intentId = await authorized(w);
    const { l, opHolder } = await lBeforeItsLocks(w, intentId);
    const wrote = await settle(WRITERS[key].run(w));
    expect(wrote.ok, `${WRITERS[key].name}: ${JSON.stringify(wrote)}`).toBe(true);
    await opHolder.release();

    const result = await l;
    expectNoDeadlock(result, 'L');
    expect(result).toEqual({ ok: true, value: { outcome: 'withdrawn', reason } });
    await expectWithdrawn(w, intentId, reason);
  }, 30_000);

  it('the kill switch engaged and cleared while L waits for the operation lock → withdrawn kill:epoch_changed', async () => {
    const w = await world();
    await installFakeAgent(w);
    const intentId = await authorized(w);
    const { l, opHolder } = await lBeforeItsLocks(w, intentId);
    await bumpAiKillState(true, 'race test');
    await bumpAiKillState(false, 'race test');
    await opHolder.release();

    const result = await l;
    expectNoDeadlock(result, 'L');
    expect(result).toEqual({ ok: true, value: { outcome: 'withdrawn', reason: 'kill:epoch_changed' } });
    await expectWithdrawn(w, intentId, 'kill:epoch_changed');
  }, 30_000);
});

describe('kill and grant writers that start after L holds its share locks (B5): the writer waits, the attempt is claimed under the old state', () => {
  it.each(['kill', 'pause', 'lower', 'revoke'] as const)('%s waits on L, then commits after the claim', async (key) => {
    const w = await world();
    await installFakeAgent(w);
    const intentId = await authorized(w);
    const { l, lPid, intentHolder } = await lHeldBeforeTheIntent(w, intentId);

    const writer = settle(WRITERS[key].run(w));
    await untilWaiting(WRITERS[key].name, WRITERS[key].table, lPid);
    await intentHolder.release();

    const result = await l;
    expectNoDeadlock(result, 'L');
    expect(!result.ok && (result as { error: unknown }).error instanceof StopAfterClaim, JSON.stringify(result)).toBe(true);
    const wrote = await writer;
    expectNoDeadlock(wrote, WRITERS[key].name);
    expect(wrote.ok, JSON.stringify(wrote)).toBe(true);

    await expectClaimed(w, intentId);
    // The writer's own change committed after the claim.
    if (key === 'kill') {
      expect((await q<{ killed: boolean }>(sql`SELECT killed FROM ai_kill_state WHERE id = 'global'`))[0]!.killed).toBe(true);
    } else {
      const [grant] = await q<{ status: string; assessment_autonomy: string }>(sql`
        SELECT status, assessment_autonomy FROM wisp_grants WHERE id = ${w.grantId}`);
      const want = { pause: { status: 'paused' }, lower: { assessment_autonomy: 'ask' }, revoke: { status: 'revoked' } }[key];
      expect(grant).toMatchObject(want);
    }
  }, 30_000);
});

// ===========================================================================
// 4. The person-approved Wisp claim vs the unattended last check, one row (B10)
// ===========================================================================

describe('the person-approved claim (claimWispServiceRestart) vs the last check on one row (B10)', () => {
  it('the person-approved claim takes the operation lock first: it owns the row, L finds nothing to do; no command', async () => {
    const w = await world();
    await installFakeAgent(w);
    const intentId = await authorized(w);
    const opHolder = await hold([opLockSql(w.orgId)]);

    const generic = settle(releaseApprovedIntent(intentId));
    const genericWait = await untilWaiting('the person-approved claim taking the operation lock', OP_LOCK_WAIT, opHolder.pid);
    // B10: the lock comes BEFORE the claim's compare-and-set, so nothing is claimed while it waits.
    expect((await readIntent(intentId)).status, 'the person-approved claim waits for the lock before its CAS').toBe('approved');
    stopAfterClaim();
    const l = settle(deliverWispUnattended(intentId));
    await untilWaiting('L taking the operation lock', OP_LOCK_WAIT, opHolder.pid, [genericWait.pid]);
    await opHolder.release();

    const genericResult = await generic;
    expectNoDeadlock(genericResult, 'the person-approved claim');
    const result = await l;
    expectNoDeadlock(result, 'L');
    expect(result).toEqual({ ok: true, value: { outcome: 'not_applicable' } });

    // The claim's CAS won (the generic release then refuses a policy-decided row before sending).
    const row = await readIntent(intentId);
    expect(row.wispCommandId).toBeNull();
    expect(row.status).not.toBe('approved');
    expect(row.status).not.toBe('cancelled');
    expect(await commandsFor(w.deviceId)).toEqual([]);
  }, 30_000);

  it('L takes the operation lock first: the person-approved claim waits on it, then loses its compare-and-set; one command', async () => {
    const w = await world();
    await installFakeAgent(w);
    const intentId = await authorized(w);
    const g = gate();
    __setWispDeliveryTestHooks({ beforeBind: g.hook, afterCommit: () => { throw new StopAfterClaim(); } });
    const l = settle(deliverWispUnattended(intentId));
    const lPid = await g.reached;

    const generic = settle(releaseApprovedIntent(intentId));
    await untilWaiting('the person-approved claim taking the operation lock', OP_LOCK_WAIT, lPid);
    g.release();

    const result = await l;
    expectNoDeadlock(result, 'L');
    expect(!result.ok && (result as { error: unknown }).error instanceof StopAfterClaim, JSON.stringify(result)).toBe(true);
    const genericResult = await generic;
    expectNoDeadlock(genericResult, 'the person-approved claim');
    expect(genericResult.ok, JSON.stringify(genericResult)).toBe(true);

    await expectClaimed(w, intentId);
    const row = await readIntent(intentId);
    expect(row.errorCode).toBeNull();
  }, 30_000);
});

// ===========================================================================
// 5. A second, concurrent claimer of one attempt (B8, B19)
// ===========================================================================

describe('two claimers of one attempt (B8, B19)', () => {
  it('the second waits for the first\'s operation lock and finds the row bound: one command', async () => {
    const w = await world();
    await installFakeAgent(w);
    const intentId = await authorized(w);
    const g = gate();
    let calls = 0;
    __setWispDeliveryTestHooks({
      beforeBind: async () => { calls += 1; if (calls === 1) await g.hook(); },
      afterCommit: () => { throw new StopAfterClaim(); },
    });
    const first = settle(deliverWispUnattended(intentId));
    const firstPid = await g.reached;
    const second = settle(deliverWispUnattended(intentId));
    await untilWaiting('the second claimer taking the operation lock', OP_LOCK_WAIT, firstPid);
    g.release();

    const a = await first;
    const b = await second;
    expectNoDeadlock(a, 'the first claimer');
    expectNoDeadlock(b, 'the second claimer');
    expect(!a.ok && (a as { error: unknown }).error instanceof StopAfterClaim).toBe(true);
    expect(b).toEqual({ ok: true, value: { outcome: 'not_applicable' } });
    expect(calls).toBe(1);
    await expectClaimed(w, intentId);
  }, 30_000);

  it('the first is held past release_by before its binding statement: it withdraws lease_expired, the second finds nothing; no command', async () => {
    const w = await world();
    await installFakeAgent(w);
    const intentId = await authorized(w);
    await withTriggersOff([sql`UPDATE action_intents SET release_by = clock_timestamp() + interval '1 second' WHERE id = ${intentId}`]);
    const g = gate();
    let calls = 0;
    __setWispDeliveryTestHooks({ beforeBind: async () => { calls += 1; if (calls === 1) await g.hook(); } });
    const first = settle(deliverWispUnattended(intentId));
    const firstPid = await g.reached;
    const second = settle(deliverWispUnattended(intentId));
    await untilWaiting('the second claimer taking the operation lock', OP_LOCK_WAIT, firstPid);
    // The database clock passes the stored lease (bounded).
    for (let i = 0; ; i += 1) {
      const [row] = await q<{ past: boolean }>(sql`SELECT clock_timestamp() > release_by AS past FROM action_intents WHERE id = ${intentId}`);
      if (row!.past) break;
      if (i > 200) throw new Error('release_by never passed');
      await new Promise((r) => setTimeout(r, 25));
    }
    g.release();

    const a = await first;
    const b = await second;
    expectNoDeadlock(a, 'the first claimer');
    expectNoDeadlock(b, 'the second claimer');
    expect(a).toEqual({ ok: true, value: { outcome: 'withdrawn', reason: 'lease_expired' } });
    expect(b).toEqual({ ok: true, value: { outcome: 'not_applicable' } });
    await expectWithdrawn(w, intentId, 'lease_expired');
  }, 30_000);
});

// ===========================================================================
// 6. The last day slot and the last fleet slot (B16)
// ===========================================================================

describe('the last day slot: two Wisp decisions (B16)', () => {
  it('the second decision waits for the first, then refuses cap:day; one reservation', async () => {
    const w = await world({
      partnerNames: [ 'Spooler', SECOND_SERVICE ], orgNames: [ 'Spooler', SECOND_SERVICE ],
      limits: { maxPolicyDecisionsPerDay: 1 },
    });
    await checkRow(w, SECOND_SERVICE, 'stopped', -30);
    const a = await proposeAndDecide(w, { decide: false });
    const runB = await seedRun(w);
    const b = await proposeAndDecide({ ...w, serviceName: SECOND_SERVICE }, { runId: runB, decide: false });

    const g = gate();
    let calls = 0;
    __setWispDecisionTestHooks({ beforeAuthorize: async () => { calls += 1; if (calls === 1) await g.hook(); } });
    const first = settle(decideWispUnattended(a));
    const firstPid = await g.reached;
    const second = settle(decideWispUnattended(b));
    await untilWaiting('the second decision taking the operation lock', OP_LOCK_WAIT, firstPid);
    g.release();

    const ra = await first;
    const rb = await second;
    expectNoDeadlock(ra, 'the first decision');
    expectNoDeadlock(rb, 'the second decision');
    expect(ra).toEqual({ ok: true, value: 'authorized' });
    expect(rb).toEqual({ ok: true, value: 'refused' });
    expect((await readIntent(b)).wispUnattendedReason).toBe('person:cap:day');
    const rows = await ledger(w.orgId);
    expect(rows.map((r) => [r.source, r.intent_id])).toEqual([['policy_intent', a]]);
  }, 30_000);
});

describe('the last fleet slot: a Wisp decision and an ordinary act-mode reservation (B16)', () => {
  /** Two contract devices at 50 %: one device's worth of fleet exposure. The baseline agent in act mode for the act lane. */
  async function fleetWorld() {
    const w = await world({ limits: { maxFleetPercentPerDay: 50 } });
    const other = await createDevice({ orgId: w.orgId, siteId: w.siteId });
    await setDevice(other.id, { os: 'windows', status: 'online' });
    const intentId = await proposeAndDecide(w, { decide: false });
    await getTestDb().execute(sql`UPDATE ai_agents SET mode = 'act' WHERE id IN (${w.agentId}, ${w.orgAgentId})`);
    const resolved = await resolveEffectiveAgentSystem(w.orgId, 'triage');
    expect(resolved, 'the act lane resolves an effective agent').not.toBeNull();
    const actRunId = await seedRun(w, { modeAtStart: 'act', profile: 'full' });
    const input = { action: 'restart', serviceName: 'Spooler', deviceId: other.id };
    const op = resolveActOperation('manage_services', input);
    expect(op, 'manage_services restart is an act-manifest operation').not.toBeNull();
    const actLane = () => revalidateActExecution({
      run: { id: actRunId, orgId: w.orgId, agentId: resolved!.agentId, agentKind: 'triage', deviceId: other.id, deviceSiteId: w.siteId },
      op: op!,
      toolName: 'manage_services',
      input,
      reserved: { count: 0 },
    });
    return { w, intentId, otherDeviceId: other.id, actLane };
  }

  async function expectWithinFleetCap(orgId: string): Promise<void> {
    const devicesExposed = new Set((await ledger(orgId)).map((r) => r.device_id));
    expect(devicesExposed.size, 'distinct devices reserved never exceed the fleet allowance (1)').toBeLessThanOrEqual(1);
  }

  it('the decision holds the exposure lock: the act lane waits, then finds the slot taken and proposes instead', async () => {
    const { w, intentId, actLane } = await fleetWorld();
    const g = gate();
    __setWispDecisionTestHooks({ beforeAuthorize: g.hook });
    const decision = settle(decideWispUnattended(intentId));
    const decisionPid = await g.reached;
    const act = settle(actLane());
    await untilWaiting('the act lane taking the exposure lock', OP_LOCK_WAIT, decisionPid);
    g.release();

    const rd = await decision;
    const ra = await act;
    expectNoDeadlock(rd, 'the decision');
    expectNoDeadlock(ra, 'the act lane');
    expect(rd).toEqual({ ok: true, value: 'authorized' });
    expect(ra).toEqual({ ok: true, value: { ok: false, downgrade: 'propose' } });
    expect((await ledger(w.orgId)).map((r) => [r.source, r.device_id])).toEqual([['policy_intent', w.deviceId]]);
    await expectWithinFleetCap(w.orgId);
  }, 30_000);

  it('the act lane reserves first: the decision waits for the exposure lock, then refuses cap:fleet', async () => {
    const { w, intentId, otherDeviceId, actLane } = await fleetWorld();
    const exposureHolder = await hold([exposureLockSql(w.orgId)]);
    const act = settle(actLane());
    const actWait = await untilWaiting('the act lane taking the exposure lock', OP_LOCK_WAIT, exposureHolder.pid);
    const decision = settle(decideWispUnattended(intentId));
    await untilWaiting('the decision taking the exposure lock', OP_LOCK_WAIT, exposureHolder.pid, [actWait.pid]);
    await exposureHolder.release();

    const ra = await act;
    const rd = await decision;
    expectNoDeadlock(ra, 'the act lane');
    expectNoDeadlock(rd, 'the decision');
    expect(ra.ok && (ra.value as { ok: boolean }).ok, JSON.stringify(ra)).toBe(true);
    expect(rd).toEqual({ ok: true, value: 'refused' });
    const row = await readIntent(intentId);
    expect(row.wispUnattendedReason).toBe('person:cap:fleet');
    expect(row.status).toBe('pending_approval');
    expect((await ledger(w.orgId)).map((r) => [r.source, r.device_id])).toEqual([['act', otherDeviceId]]);
    await expectWithinFleetCap(w.orgId);
  }, 30_000);
});
