/**
 * #12956 W03a Task 5 (A9–A12; plan D5, D6; wave map C7 "Proof", C10) — what
 * Wisp's own lane counts, on a live database.
 *
 * Credit (D5): a Wisp `verified` evidence row counts only when its watch's
 * intent was graded `held`, the watch has a recorded proof
 * (`wisp_proof_command_id`), and, when it is counted, the hold window
 * `(recovery_observed_at, due_at]` holds no `stopped` row and no auto-restart
 * flag. When retention has removed the window, the credit rests on the same
 * check the proof read made before it recorded the command.
 *
 * Eligibility (D6, `evaluateWispPromotion`): the window starts after the newest
 * adverse Wisp attempt of (org, op), acknowledged or not, legacy rows included;
 * `has_failures` = any failed/recurred evidence of any lane in that window; the
 * bar is max(promoteThreshold, sweepPromoteThreshold); the 14-day age runs from
 * the earliest credited success; `already_promoted` comes from the caller.
 *
 * Fixtures are written the way the writers leave them, in system scope through
 * the real lifecycle triggers (claim, terminal transition with its
 * disposition, verdict, proof reservation, a `get_service` command, the proof).
 * Times are the database's: anchors are computed in SQL, and only a test-only
 * move into the past runs with triggers off (`session_replication_role =
 * replica`, superuser), as wave 2's suites do.
 *
 * Per-test fixtures (`./setup` truncates the tenant tables before each test).
 */
import './setup';
import { getTestDb } from './setup';

import { randomUUID } from 'node:crypto';
import postgres from 'postgres';
import { afterEach, describe, expect, it } from 'vitest';
import { eq, sql, type SQL } from 'drizzle-orm';
import { db, withDbAccessContext, withSystemDbAccessContext } from '../../db';
import { actionIntents, aiAgentFixWatches, aiAgentOpEvidence, aiAgentRuns, aiAgents, deviceCommands } from '../../db/schema';
import type { NewActionIntent } from '../../db/schema/actionIntents';
import type { AiAgentFixWatchState } from '../../db/schema/aiAgentFixWatches';
import { canonicalPolicyKey } from '../../services/actionIntents/canonicalPolicyKey';
import {
  evaluateWispPromotion,
  loadWispAssessmentGraduation,
  loadWispAssessmentGraduations,
} from '../../services/aiAgents/graduationService';
import { executeOrgMerge } from '../../services/orgMerge';
import { readWispPromotion } from '../../services/wisp/promotions';
import { loadWispPilotPromotion } from '../../services/wisp/trustReport';
import { loadWispWatchTarget, readWispHoldWindow } from '../../services/wisp/serviceVerification';
import { holdWindowKeepsCredit, newestWispAdverseAt, readWispLane } from '../../services/wisp/wispCredit';
import { moveDeviceOrgInTransaction } from '../../services/deviceOrgMove/moveDeviceOrgInTransaction';
import { createDevice, createOrganization, createPartner, createSite, createUser } from './db-utils';

const OP_KEY = 'manage_services:restart';
const EFFECT_KEY = `sha256:${'b'.repeat(64)}`;
const PROMOTE_THRESHOLD = 5;
const SWEEP_PROMOTE_THRESHOLD = 6;
/** Wisp's bar: the larger of the two thresholds. */
const BAR = Math.max(PROMOTE_THRESHOLD, SWEEP_PROMOTE_THRESHOLD);
/** Past the 14-day minimum age, inside the 30-day window. */
const OLD_DAYS = 20;

interface World {
  orgId: string;
  partnerId: string;
  userId: string;
  siteId: string;
  deviceId: string;
  /** The partner baseline triage agent: the agent every evidence row is keyed by. */
  agentId: string;
}

interface Fix {
  intentId: string;
  watchId: string;
  runId: string;
  name: string;
}

type Anchor = 'claim' | 'rec' | 'due';

async function seedWorld(): Promise<World> {
  const partner = await createPartner();
  const org = await createOrganization({ partnerId: partner.id });
  const user = await createUser({ partnerId: partner.id, orgId: org.id, email: `wisp-credit-${randomUUID()}@example.com` });
  const site = await createSite({ orgId: org.id });
  const device = await createDevice({ orgId: org.id, siteId: site.id });
  const [agent] = await asSystem(() =>
    db
      .insert(aiAgents)
      .values({
        partnerId: partner.id,
        orgId: null,
        kind: 'triage',
        name: 'Wisp credit',
        enabled: true,
        mode: 'shadow',
        limits: { promoteThreshold: PROMOTE_THRESHOLD, sweepPromoteThreshold: SWEEP_PROMOTE_THRESHOLD },
        createdBy: user.id,
      })
      .returning({ id: aiAgents.id }),
  );
  return { orgId: org.id, partnerId: partner.id, userId: user.id, siteId: site.id, deviceId: device.id, agentId: agent!.id };
}

function asSystem<T>(fn: () => Promise<T>): Promise<T> {
  return withSystemDbAccessContext(fn);
}

/** The signed-in person: org scope with the user id set (what `breeze_current_user_id()` reads). */
function asPerson<T>(w: World, fn: () => Promise<T>): Promise<T> {
  return withDbAccessContext(
    {
      scope: 'organization',
      orgId: w.orgId,
      accessibleOrgIds: [w.orgId],
      accessiblePartnerIds: [],
      userId: w.userId,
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
/**
 * One real org move of the device (the route's transaction body), every
 * constraint and trigger enforced: the held watch stays in its org with the
 * same device id (#13033).
 */
async function moveDeviceAway(w: { orgId: string; userId: string; deviceId: string }, orgId: string, siteId: string): Promise<void> {
  await withSystemDbAccessContext(() => db.transaction((tx) => moveDeviceOrgInTransaction(tx, {
    deviceId: w.deviceId, sourceOrgId: w.orgId, targetOrgId: orgId, targetSiteId: siteId,
    targetOrgName: 'Target', deviceLinkGroupId: null, acceptCurrencyMismatch: false,
    actor: { userId: w.userId, allowedSiteIds: undefined }, stepUp: null, via: 'generic_move',
  })));
}

async function withTriggersOff(statements: SQL[]): Promise<void> {
  await getTestDb().transaction(async (tx) => {
    await tx.execute(sql`SET LOCAL session_replication_role = replica`);
    for (const statement of statements) await tx.execute(statement);
  });
}

async function seedRun(w: World): Promise<string> {
  const [run] = await asSystem(() =>
    db
      .insert(aiAgentRuns)
      .values({
        agentId: w.agentId,
        orgId: w.orgId,
        triggerKind: 'alert',
        dedupeKey: `wisp-credit-${randomUUID()}`,
        modeAtStart: 'shadow',
        policySnapshot: { schemaVersion: 1 } as never,
      })
      .returning({ id: aiAgentRuns.id }),
  );
  return run!.id;
}

/** A Wisp restart attempt claimed three hours ago (`executing`), in system scope. */
async function seedClaimed(w: World, name: string, over: Partial<NewActionIntent> = {}): Promise<{ intentId: string; runId: string }> {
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
    argumentDigest: 'b'.repeat(64),
    targetSummary: 'Restart a service',
    impactSummary: 'The service restarts',
    reason: 'Wisp credit fixture',
    riskTier: 3,
    idempotencyKey: `wisp-proposal:${runId}:0`,
    correlationId: randomUUID(),
    expiresAt: new Date(Date.now() + 60 * 60 * 1000),
    scopeKind: 'device',
    scopeDeviceId: w.deviceId,
    decidedByUserId: w.userId,
    triggerKind: 'wisp_assessment',
    assessmentAutonomy: 'ask',
    assessmentAutonomyReason: 'grant_live:ask',
    wispOpKey: OP_KEY,
    wispEffectKey: EFFECT_KEY,
    status: 'executing',
    executionStartedAt: sql`now() - interval '3 hours'` as unknown as Date,
    ...over,
  };
  const [row] = await asSystem(() => db.insert(actionIntents).values(values).returning({ id: actionIntents.id }));
  return { intentId: row!.id, runId };
}

/** The release worker's terminal transition: system scope, one statement, with its disposition. */
async function terminalize(
  intentId: string,
  to: 'completed' | 'failed',
  dispatch: 'dispatched' | null,
): Promise<void> {
  expect(await asSystem(() => runSql(sql`
    UPDATE action_intents
       SET status = ${to}, executed_at = now(), wisp_dispatch = ${dispatch},
           error_code = ${to === 'failed' ? 'tool_returned_error' : null}
     WHERE id = ${intentId}`))).toBe(1);
}

/** The watch the release opened, already graded to `state`: recovery two hours ago, due one hour ago. */
async function seedGradedWatch(w: World, intentId: string, runId: string, state: AiAgentFixWatchState): Promise<string> {
  const [watch] = await asSystem(() =>
    db
      .insert(aiAgentFixWatches)
      .values({
        orgId: w.orgId,
        partnerId: w.partnerId,
        agentId: w.agentId,
        runId,
        deviceId: w.deviceId,
        state,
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

async function stampVerdict(intentId: string, verdict: 'held' | 'did_not_hold' | 'unknown'): Promise<void> {
  expect(await asSystem(() => runSql(sql`UPDATE action_intents SET wisp_verification = ${verdict} WHERE id = ${intentId}`))).toBe(1);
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

/** One service check row, ingested `offsetSec` from an anchor (computed in SQL, the column's frame). */
async function checkRow(
  w: World,
  f: Fix,
  status: 'running' | 'stopped',
  anchor: Anchor,
  offsetSec: number,
  flags: { attempted?: boolean; succeeded?: boolean } = {},
  storedName: string = f.name,
): Promise<void> {
  await getTestDb().execute(sql`
    INSERT INTO service_process_check_results
      (org_id, device_id, watch_type, name, status, auto_restart_attempted, auto_restart_succeeded, "timestamp")
    VALUES (
      ${w.orgId}, ${w.deviceId}, 'service'::monitoring_watch_type, ${storedName}, ${status}::check_result_status,
      ${flags.attempted ?? false}, ${flags.succeeded ?? null}::boolean,
      CAST((${anchorSql(f, anchor)}) + make_interval(secs => ${offsetSec}::double precision) AS timestamp)
    )`);
}

/** The hold window as wave 2 graded it `held`: the stop that admitted the release, recovery, a fresh running endpoint. */
async function cleanWindow(w: World, f: Fix): Promise<void> {
  await checkRow(w, f, 'stopped', 'claim', -300);
  await checkRow(w, f, 'running', 'rec', 0);
  await checkRow(w, f, 'running', 'due', -300);
}

/** The proof read, as Task 4 records it: reserve (system), a later get_service command, then its id. */
async function prove(w: World, f: Fix): Promise<void> {
  expect(await asSystem(() => runSql(sql`
    UPDATE ai_agent_fix_watches
       SET wisp_proof_reserved_at = clock_timestamp(),
           wisp_proof_ownership_epoch = (SELECT ownership_epoch FROM devices WHERE id = ${w.deviceId})
     WHERE id = ${f.watchId} AND wisp_proof_reserved_at IS NULL`))).toBe(1);
  const [cmd] = await asSystem(() =>
    db
      .insert(deviceCommands)
      .values({ deviceId: w.deviceId, type: 'get_service', payload: { name: f.name }, status: 'completed' } as never)
      .returning({ id: deviceCommands.id }),
  );
  expect(await asSystem(() => runSql(sql`
    UPDATE ai_agent_fix_watches SET wisp_proof_command_id = ${cmd!.id} WHERE id = ${f.watchId}`))).toBe(1);
}

/** The watch's `verified` evidence row, as `recordWatchVerdictEvidence` writes it. */
async function verifiedEvidence(w: World, f: Fix): Promise<void> {
  await asSystem(() =>
    db.insert(aiAgentOpEvidence).values({
      orgId: w.orgId,
      agentId: w.agentId,
      namespace: 'policy_key',
      opKey: OP_KEY,
      ruleId: null,
      sourceKind: 'watch',
      sourceId: `${f.watchId}:${OP_KEY}`,
      metric: 'verified',
      runId: f.runId,
      occurredAt: sql`now()` as unknown as Date,
    }),
  );
}

/** Moves a fix's verdict and its evidence `days` into the past (test-only, triggers off). */
async function ageVerdict(f: Fix, days: number): Promise<void> {
  await withTriggersOff([
    sql`UPDATE action_intents SET wisp_verified_at = wisp_verified_at - make_interval(days => ${days}::int) WHERE id = ${f.intentId}`,
    sql`UPDATE ai_agent_op_evidence SET occurred_at = occurred_at - make_interval(days => ${days}::int)
         WHERE source_kind = 'watch' AND source_id = ${`${f.watchId}:${OP_KEY}`}`,
  ]);
}

/**
 * A Wisp restart graded `held` by wave 2, with its `verified` evidence.
 * `proof`: the proof read recorded (default true). `window`: `clean` seeds the
 * rows wave 2 graded; `none` seeds none (retention has removed them).
 * `ageDays`: the verdict and its evidence moved that far into the past.
 */
async function seedHeldFix(
  w: World,
  opts: { proof?: boolean; window?: 'clean' | 'none'; ageDays?: number; name?: string; evidence?: boolean } = {},
): Promise<Fix> {
  const name = opts.name ?? `Svc-${randomUUID().slice(0, 8)}`;
  const { intentId, runId } = await seedClaimed(w, name);
  await terminalize(intentId, 'completed', 'dispatched');
  const watchId = await seedGradedWatch(w, intentId, runId, 'held_qualified');
  const f: Fix = { intentId, watchId, runId, name };
  if ((opts.window ?? 'clean') === 'clean') await cleanWindow(w, f);
  await stampVerdict(intentId, 'held');
  if (opts.evidence ?? true) await verifiedEvidence(w, f);
  if (opts.proof ?? true) await prove(w, f);
  if (opts.ageDays) await ageVerdict(f, opts.ageDays);
  return f;
}

/** A dispatched failure (adverse), moved `ageDays` into the past. */
async function seedDispatchedFailure(w: World, ageDays: number, over: Partial<NewActionIntent> = {}): Promise<string> {
  const { intentId } = await seedClaimed(w, `Svc-${randomUUID().slice(0, 8)}`, over);
  await terminalize(intentId, 'failed', 'dispatched');
  await withTriggersOff([
    sql`UPDATE action_intents SET status_changed_at = status_changed_at - make_interval(days => ${ageDays}::int) WHERE id = ${intentId}`,
  ]);
  return intentId;
}

/**
 * A Wisp row written before dispositions and keys existed: no `wisp_op_key`,
 * no `wisp_dispatch`, `executed_at` set, failed. Adverse under C7's legacy
 * reading, keyed from its stored arguments.
 */
async function seedLegacyFailure(
  w: World,
  ageDays: number,
  actionName = 'manage_services',
  args: Record<string, unknown> = { action: 'restart', serviceName: 'Spooler' },
): Promise<string> {
  const { intentId } = await seedClaimed(w, 'Spooler', {
    actionName,
    arguments: args,
    wispOpKey: null,
    wispEffectKey: null,
  });
  await terminalize(intentId, 'failed', null);
  await withTriggersOff([
    sql`UPDATE action_intents SET status_changed_at = status_changed_at - make_interval(days => ${ageDays}::int) WHERE id = ${intentId}`,
  ]);
  return intentId;
}

/** A person acknowledges an adverse attempt (org scope, their own user id; the trigger stamps the time). */
async function acknowledge(w: World, intentId: string): Promise<void> {
  expect(await asPerson(w, () => runSql(sql`
    UPDATE action_intents SET wisp_ack_by_user_id = ${w.userId}, wisp_ack_reason = 'restarted by hand'
     WHERE id = ${intentId}`))).toBe(1);
}

async function verdictOf(intentId: string): Promise<{ verification: string | null; verifiedAt: Date | null }> {
  const [row] = await getTestDb()
    .select({ verification: actionIntents.wispVerification, verifiedAt: actionIntents.wispVerifiedAt })
    .from(actionIntents)
    .where(eq(actionIntents.id, intentId));
  return row!;
}

function evaluate(w: World, opKey = OP_KEY, opts?: { promotionValid?: boolean }) {
  return evaluateWispPromotion(w.orgId, w.agentId, opKey, opts);
}

async function credited(w: World): Promise<number> {
  return (await evaluate(w)).creditedHeld;
}

describe('credit is recomputed when counted (A9)', () => {
  it('a stopped row committed after the verdict removes the credit', async () => {
    const w = await seedWorld();
    const f = await seedHeldFix(w);
    expect(await credited(w), 'held, proven and a clean window: credited').toBe(1);

    // A heartbeat whose transaction committed after the verdict: stamped inside the window.
    await checkRow(w, f, 'stopped', 'rec', 1200);
    expect(await credited(w)).toBe(0);
    expect((await loadWispAssessmentGraduation(w.orgId, OP_KEY))?.assessmentVerified, 'the trust report reads the same credit').toBe(0);
  });

  it.each([
    ['attempted', { attempted: true }],
    ['succeeded', { attempted: true, succeeded: true }],
  ] as const)('an auto-restart row removes it (%s)', async (_label, flags) => {
    const w = await seedWorld();
    const f = await seedHeldFix(w);
    expect(await credited(w)).toBe(1);
    // A running row whose monitor restarted the service inside the window.
    await checkRow(w, f, 'running', 'rec', 900, flags);
    expect(await credited(w)).toBe(0);
  });

  it('a row after due_at changes nothing', async () => {
    const w = await seedWorld();
    const f = await seedHeldFix(w);
    await checkRow(w, f, 'stopped', 'due', 60);
    expect(await credited(w)).toBe(1);
  });

  it('the verdict stays held', async () => {
    const w = await seedWorld();
    const f = await seedHeldFix(w);
    const before = await verdictOf(f.intentId);
    expect(before.verification).toBe('held');
    await checkRow(w, f, 'stopped', 'rec', 1200);
    expect(await credited(w)).toBe(0);
    expect(await verdictOf(f.intentId)).toEqual(before);
  });
});

describe('a purged window and a dirty one (A10)', () => {
  it('window purged after proof → counts', async () => {
    const w = await seedWorld();
    const f = await seedHeldFix(w);
    expect(await credited(w)).toBe(1);
    // Retention: the row that admitted the release and every row of the window.
    await getTestDb().execute(sql`DELETE FROM service_process_check_results WHERE device_id = ${w.deviceId} AND name = ${f.name}`);
    expect(await credited(w), 'credit rests on the check the proof read made').toBe(1);
  });

  it('proof recorded without a clean window → never counts (the window is intact and dirty)', async () => {
    const w = await seedWorld();
    const f = await seedHeldFix(w, { window: 'none' });
    await cleanWindow(w, f);
    await checkRow(w, f, 'stopped', 'rec', 600);
    expect(await credited(w)).toBe(0);
  });

  it('a stopped row that outlives the purge of the older rows still removes the credit', async () => {
    const w = await seedWorld();
    const f = await seedHeldFix(w);
    await checkRow(w, f, 'stopped', 'rec', 1200);
    // Only the row before the claim is gone: the window is no longer intact.
    await getTestDb().execute(sql`
      DELETE FROM service_process_check_results
       WHERE device_id = ${w.deviceId} AND name = ${f.name}
         AND "timestamp" < CAST(${anchorSql(f, 'claim')} AS timestamp)`);
    expect(await credited(w)).toBe(0);
  });

  it('a device no longer in the watch\'s org earns no credit, even with every row of its window gone from view', async () => {
    const w = await seedWorld();
    const f = await seedHeldFix(w);
    expect(await credited(w)).toBe(1);
    // A late stopped row, then the device leaves the org. Once it has, the
    // window re-read (scoped to the watch's org) sees none of its rows, so a
    // clean read would be a read of nothing.
    await checkRow(w, f, 'stopped', 'rec', 1200);
    const away = await createOrganization({ partnerId: w.partnerId });
    const awaySite = await createSite({ orgId: away.id });
    // A real move, every constraint and trigger enforced (#13033): the held
    // watch stays in its org with the same device id.
    await moveDeviceAway(w, away.id, awaySite.id);
    expect(await credited(w)).toBe(0);
  });

  it('a held verdict without a proof never counts', async () => {
    const w = await seedWorld();
    await seedHeldFix(w, { proof: false });
    await seedHeldFix(w, { proof: false, window: 'none' });
    expect(await credited(w)).toBe(0);
  });
});

describe('the count and the age use credited rows only (A11)', () => {
  it('an older uncredited success does not satisfy the age rule', async () => {
    const w = await seedWorld();
    await seedHeldFix(w, { proof: false, ageDays: OLD_DAYS });
    for (let i = 0; i < BAR; i += 1) await seedHeldFix(w, { ageDays: 1 });

    const result = await evaluate(w);
    expect(result.creditedHeld).toBe(BAR);
    expect(result.blockedReason).toBe('too_recent');
    const earliest = new Date(result.earliestCreditedAt!).getTime();
    expect(Date.now() - earliest, 'the earliest credited success is the 1-day one').toBeLessThan(3 * 24 * 60 * 60 * 1000);
  });

  it('20 W02 held verdicts without proof → below threshold', async () => {
    const w = await seedWorld();
    for (let i = 0; i < 20; i += 1) await seedHeldFix(w, { proof: false, window: 'none', ageDays: OLD_DAYS });
    expect(await evaluate(w)).toEqual({
      creditedHeld: 0,
      bar: BAR,
      earliestCreditedAt: null,
      blockedReason: 'below_assessment_threshold',
    });
  });

  it('enough old credited successes clear every check', async () => {
    const w = await seedWorld();
    for (let i = 0; i < BAR; i += 1) await seedHeldFix(w, { ageDays: OLD_DAYS });
    const result = await evaluate(w);
    expect(result).toMatchObject({ creditedHeld: BAR, bar: BAR, blockedReason: null });
    expect(result.earliestCreditedAt).not.toBeNull();
    expect(await loadWispAssessmentGraduation(w.orgId, OP_KEY)).toMatchObject({ assessmentVerified: BAR, bar: BAR });
  });
});

describe('the window starts after the newest adverse attempt (A12)', () => {
  it('credit before an acknowledged failure does not count', async () => {
    const w = await seedWorld();
    for (let i = 0; i < BAR; i += 1) await seedHeldFix(w, { ageDays: OLD_DAYS });
    expect(await credited(w)).toBe(BAR);

    const failure = await seedDispatchedFailure(w, 10);
    await acknowledge(w, failure);
    expect(await credited(w), 'acknowledging the failure does not bring the older credit back').toBe(0);
    expect((await evaluate(w)).blockedReason).toBe('below_assessment_threshold');

    // Credit earned after the failure counts again.
    await seedHeldFix(w, { ageDays: 2 });
    expect(await credited(w)).toBe(1);
  });

  it('a legacy failed row is a cutoff', async () => {
    const w = await seedWorld();
    for (let i = 0; i < BAR; i += 1) await seedHeldFix(w, { ageDays: OLD_DAYS });
    // A legacy failure of another operation is not this operation's cutoff.
    await seedLegacyFailure(w, 10, 'manage_services', { action: 'stop', serviceName: 'Spooler' });
    expect(await credited(w)).toBe(BAR);

    await seedLegacyFailure(w, 10);
    expect(await credited(w)).toBe(0);
  });

  it('a did_not_hold cuts off at its verdict time', async () => {
    const w = await seedWorld();
    // The attempt that will not hold completes first...
    const name = `Svc-${randomUUID().slice(0, 8)}`;
    const { intentId: dnh, runId } = await seedClaimed(w, name);
    await terminalize(dnh, 'completed', 'dispatched');
    await seedGradedWatch(w, dnh, runId, 'recurred');
    // ...a credited fix is graded after it completed and before its verdict...
    await seedHeldFix(w);
    expect(await credited(w)).toBe(1);
    // ...then the verdict: the cutoff is the verdict's time, not the completion's.
    await stampVerdict(dnh, 'did_not_hold');
    expect(await credited(w)).toBe(0);

    await seedHeldFix(w);
    expect(await credited(w), 'credit after the verdict counts').toBe(1);
  });

  it('an unknown verdict and a failure that was never sent are not cutoffs', async () => {
    const w = await seedWorld();
    await seedHeldFix(w, { ageDays: 5 });
    const { intentId: notSent } = await seedClaimed(w, 'Spooler');
    expect(await asSystem(() => runSql(sql`
      UPDATE action_intents SET status = 'failed', wisp_dispatch = 'not_dispatched', error_code = 'wisp_service_running'
       WHERE id = ${notSent}`))).toBe(1);
    const { intentId: unknown, runId } = await seedClaimed(w, 'Spooler');
    await terminalize(unknown, 'completed', 'dispatched');
    await seedGradedWatch(w, unknown, runId, 'inconclusive');
    await stampVerdict(unknown, 'unknown');
    expect(await credited(w)).toBe(1);
    expect(await asSystem(() => newestWispAdverseAt(w.orgId, OP_KEY))).toBeNull();
  });

  it('newestWispAdverseAt keys legacy rows exactly as canonicalPolicyKey does', async () => {
    const w = await seedWorld();
    const cases: Array<[string, Record<string, unknown>]> = [
      ['manage_services', { action: 'restart', serviceName: 'Spooler' }],
      ['manage_services', { action: 'stop', serviceName: 'Spooler' }],
      ['manage_services', { action: 7, serviceName: 'Spooler' }],
      ['manage_services', { serviceName: 'Spooler' }],
      ['execute_command', { commandType: 'reboot', action: 'restart' }],
      ['launch_specialist', { kind: 'network', action: 'restart' }],
    ];
    for (const [actionName, args] of cases) await seedLegacyFailure(w, 1, actionName, args);

    for (const [actionName, args] of cases) {
      const key = canonicalPolicyKey(actionName, args);
      expect(await asSystem(() => newestWispAdverseAt(w.orgId, key)), key).not.toBeNull();
    }
    expect(await asSystem(() => newestWispAdverseAt(w.orgId, 'execute_command:restart'))).toBeNull();
    expect(await asSystem(() => newestWispAdverseAt(w.orgId, 'launch_specialist:restart'))).toBeNull();
    expect(await asSystem(() => newestWispAdverseAt(w.orgId, 'manage_services:start'))).toBeNull();
  });
});

describe('the other blocked reasons (D6)', () => {
  it('not_pilot for any operation but the restart', async () => {
    const w = await seedWorld();
    for (let i = 0; i < BAR; i += 1) await seedHeldFix(w, { ageDays: OLD_DAYS });
    expect((await evaluate(w, 'manage_services:stop')).blockedReason).toBe('not_pilot');
    expect((await evaluate(w, OP_KEY)).blockedReason).toBeNull();
  });

  it('has_failures from an ordinary-lane failure in the window', async () => {
    const w = await seedWorld();
    for (let i = 0; i < BAR; i += 1) await seedHeldFix(w, { ageDays: OLD_DAYS });
    const { intentId: alertIntent } = await seedClaimed(w, 'Spooler', {
      triggerKind: 'alert',
      assessmentAutonomy: null,
      assessmentAutonomyReason: null,
      wispOpKey: null,
      wispEffectKey: null,
      status: 'pending_approval',
      executionStartedAt: null,
    });
    await asSystem(() =>
      db.insert(aiAgentOpEvidence).values({
        orgId: w.orgId,
        agentId: w.agentId,
        namespace: 'policy_key',
        opKey: OP_KEY,
        ruleId: null,
        sourceKind: 'intent',
        sourceId: alertIntent,
        metric: 'failed',
        runId: null,
        occurredAt: sql`now() - interval '1 day'` as unknown as Date,
      }),
    );
    expect(await evaluate(w)).toMatchObject({ creditedHeld: BAR, blockedReason: 'has_failures' });
  });

  it('already_promoted when the caller says the promotion is valid', async () => {
    const w = await seedWorld();
    for (let i = 0; i < BAR; i += 1) await seedHeldFix(w, { ageDays: OLD_DAYS });
    expect((await evaluate(w, OP_KEY, { promotionValid: false })).blockedReason).toBeNull();
    expect((await evaluate(w, OP_KEY, { promotionValid: true })).blockedReason).toBe('already_promoted');
  });

  it('runs inside a held system transaction', async () => {
    const w = await seedWorld();
    for (let i = 0; i < BAR; i += 1) await seedHeldFix(w, { ageDays: OLD_DAYS });
    const result = await asSystem(async () => {
      await db.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`wisp-operation:${w.orgId}:${OP_KEY}`}, 0))`);
      return evaluate(w);
    });
    expect(result).toMatchObject({ creditedHeld: BAR, blockedReason: null });
  });
});

// ===========================================================================
// Both sides of every Wisp-lane comparison are database times (B-4, C-4)
// ===========================================================================

/** A `failed` ledger row of an intent, as `recordIntentTerminalEvidence` writes it, at `occurredAt`. */
async function failedIntentEvidence(w: World, intentId: string, occurredAt: SQL): Promise<void> {
  await asSystem(() =>
    db.insert(aiAgentOpEvidence).values({
      orgId: w.orgId,
      agentId: w.agentId,
      namespace: 'policy_key',
      opKey: OP_KEY,
      ruleId: null,
      sourceKind: 'intent',
      sourceId: intentId,
      metric: 'failed',
      runId: null,
      occurredAt: occurredAt as unknown as Date,
    }),
  );
}

describe('the lane compares database times only (B-4, C-4)', () => {
  it('a success whose verdict is after the cutoff counts, though the worker that wrote its ledger row ran behind', async () => {
    const w = await seedWorld();
    const failure = await seedDispatchedFailure(w, 10);
    const f = await seedHeldFix(w, { ageDays: 5 });
    // The ledger row's time (the API's clock) lands before the cutoff; the verdict (the database's) is after it.
    await withTriggersOff([
      sql`UPDATE ai_agent_op_evidence
             SET occurred_at = (SELECT status_changed_at FROM action_intents WHERE id = ${failure}) - interval '1 minute'
           WHERE source_kind = 'watch' AND source_id = ${`${f.watchId}:${OP_KEY}`}`,
    ]);
    expect(await credited(w)).toBe(1);
  });

  it.each([
    ['ahead of', sql`interval '1 minute'`],
    ['behind', sql`-interval '1 minute'`],
  ] as const)('the failure that set the cutoff is not inside its own window (its ledger row written by a clock %s the database)', async (_label, skew) => {
    const w = await seedWorld();
    const failure = await seedDispatchedFailure(w, 20);
    for (let i = 0; i < BAR; i += 1) await seedHeldFix(w, { ageDays: 16 });
    await failedIntentEvidence(w, failure, sql`(SELECT status_changed_at FROM action_intents WHERE id = ${failure}) + ${skew}`);
    expect(await evaluate(w)).toMatchObject({ creditedHeld: BAR, blockedReason: null });
  });

  it('the recurrence that set the cutoff is not inside its own window (its ledger row written by a clock ahead of the database)', async () => {
    const w = await seedWorld();
    const { intentId: dnh, runId } = await seedClaimed(w, `Svc-${randomUUID().slice(0, 8)}`);
    await terminalize(dnh, 'completed', 'dispatched');
    const watchId = await seedGradedWatch(w, dnh, runId, 'recurred');
    await stampVerdict(dnh, 'did_not_hold');
    await withTriggersOff([
      sql`UPDATE action_intents SET wisp_verified_at = wisp_verified_at - interval '20 days' WHERE id = ${dnh}`,
    ]);
    await asSystem(() =>
      db.insert(aiAgentOpEvidence).values({
        orgId: w.orgId,
        agentId: w.agentId,
        namespace: 'policy_key',
        opKey: OP_KEY,
        ruleId: null,
        sourceKind: 'watch',
        sourceId: `${watchId}:${OP_KEY}`,
        metric: 'recurred',
        runId,
        occurredAt: sql`(SELECT wisp_verified_at FROM action_intents WHERE id = ${dnh}) + interval '1 minute'` as unknown as Date,
      }),
    );
    for (let i = 0; i < BAR; i += 1) await seedHeldFix(w, { ageDays: 16 });
    expect(await evaluate(w)).toMatchObject({ creditedHeld: BAR, blockedReason: null });
  });

  it('a failure whose ledger row is not a Wisp attempt\'s, inside the window, still blocks', async () => {
    const w = await seedWorld();
    await seedDispatchedFailure(w, 20);
    for (let i = 0; i < BAR; i += 1) await seedHeldFix(w, { ageDays: 16 });
    // Placed by its own ledger time: it has no database time of a Wisp attempt.
    await failedIntentEvidence(w, randomUUID(), sql`now() - interval '1 day'`);
    expect((await evaluate(w)).blockedReason).toBe('has_failures');
  });

  it('the 14-day minimum age is 336 elapsed hours, also across a UTC offset change in the session zone', async () => {
    const w = await seedWorld();
    // A zone (a POSIX rule) whose offset moved forward one hour 7 days ago: in
    // it, "now - 14 days" on the wall clock is 335 elapsed hours ago, not 336.
    const [today] = (await getTestDb().execute(sql`
      SELECT extract(doy FROM now() AT TIME ZONE 'UTC')::int AS doy`)) as unknown as Array<{ doy: number }>;
    const doy = today!.doy;
    const start = ((doy - 8 + 365) % 365) + 1;
    const end = ((doy + 29) % 365) + 1;
    const zone = `WSP0WSD-1,J${start}/0,J${end}/0`;

    const fixes: Fix[] = [];
    for (let i = 0; i < BAR; i += 1) fixes.push(await seedHeldFix(w, { window: 'none' }));
    // Every verdict half an hour short of 336 hours old (test-only move, triggers off).
    await withTriggersOff(fixes.map((f) => sql`
      UPDATE action_intents
         SET wisp_verified_at = now() - make_interval(hours => 336) + interval '30 minutes'
       WHERE id = ${f.intentId}`));

    const { result, calendarDiffers } = await asSystem(async () => {
      await db.execute(sql`SELECT set_config('TimeZone', ${zone}, true)`);
      const [row] = (await db.execute(sql`
        SELECT (now() - make_interval(days => 14)) <> (now() - make_interval(hours => 336)) AS differs`)) as unknown as Array<{ differs: boolean }>;
      return { result: await evaluate(w), calendarDiffers: row!.differs };
    });
    expect(calendarDiffers, 'in this zone 14 calendar days are not 336 hours, so the test discriminates').toBe(true);
    expect(result).toMatchObject({ creditedHeld: BAR, blockedReason: 'too_recent' });
  });
});

// ===========================================================================
// A merge into the org (plan D9)
// ===========================================================================

describe('after a merge into the org, only credit earned after it counts (D9)', () => {
  it('a promoted survivor cannot be promoted again on its record from before the merge; proven restarts after it can promote it', async () => {
    const w = await seedWorld();
    for (let i = 0; i < BAR; i += 1) await seedHeldFix(w, { ageDays: 25 });
    const approver = await createUser({ partnerId: w.partnerId, orgId: w.orgId, email: `wisp-credit-a-${randomUUID()}@example.com` });
    await asSystem(() => db.execute(sql`
      INSERT INTO wisp_operation_promotions
        (org_id, agent_id, op_key, promoting_intent_id, requested_by_user_id, approved_by_user_id, promoted_at)
      VALUES (${w.orgId}, ${w.agentId}, ${OP_KEY}, ${randomUUID()}, ${w.userId}, ${approver.id}, clock_timestamp())`));
    expect(await readWispPromotion(w.orgId, OP_KEY)).toMatchObject({ valid: true });

    // The real merge of an empty organization into this one.
    const loser = await createOrganization({ partnerId: w.partnerId });
    const actor = await createUser({ partnerId: w.partnerId, orgId: null, email: `wisp-credit-m-${randomUUID()}@example.com` });
    await executeOrgMerge({
      loserOrgId: loser.id,
      survivorOrgId: w.orgId,
      partnerId: w.partnerId,
      performedBy: actor.id,
      performedByEmail: actor.email,
    });
    const after = await readWispPromotion(w.orgId, OP_KEY);
    expect(after.valid, 'the merge revoked the promotion').toBe(false);

    // No new watch: the record from before the merge earns nothing.
    expect(await evaluate(w, OP_KEY, { promotionValid: after.valid })).toEqual({
      creditedHeld: 0,
      bar: BAR,
      earliestCreditedAt: null,
      blockedReason: 'below_assessment_threshold',
    });
    expect((await loadWispAssessmentGraduation(w.orgId, OP_KEY))?.assessmentVerified, 'the trust report reads the same credit').toBe(0);

    // The merge moved into the past (test-only), then proven restarts after it.
    await withTriggersOff([
      sql`UPDATE org_merge_events SET created_at = created_at - interval '20 days' WHERE survivor_org_id = ${w.orgId}`,
    ]);
    for (let i = 0; i < BAR; i += 1) await seedHeldFix(w, { ageDays: 16 });
    expect(await evaluate(w, OP_KEY, { promotionValid: after.valid })).toMatchObject({ creditedHeld: BAR, blockedReason: null });
  }, 60_000);
});

// ===========================================================================
// One evaluation reads one snapshot (C-2)
// ===========================================================================

type Finish = (tx: postgres.TransactionSql) => Promise<unknown>;

interface LedgerGate {
  pid: number;
  /** Runs `finish` in the gate's transaction (which holds the ledger), then commits. */
  commit: (finish: Finish) => Promise<void>;
  release: () => Promise<void>;
}

let gates: LedgerGate[] = [];
afterEach(async () => {
  for (const gate of gates) await gate.release().catch(() => undefined);
  gates = [];
});

/** A superuser connection holding `ai_agent_op_evidence` exclusively, in an open transaction. */
async function holdLedger(): Promise<LedgerGate> {
  const client = postgres(process.env.DATABASE_URL ?? '', { max: 1, onnotice: () => {} });
  let finishWith!: (finish: Finish | null) => void;
  const gate = new Promise<Finish | null>((r) => { finishWith = r; });
  let ready!: (pid: number) => void;
  let failed!: (err: unknown) => void;
  const isReady = new Promise<number>((resolve, reject) => { ready = resolve; failed = reject; });
  const done = client.begin(async (tx) => {
    const [me] = await tx`SELECT pg_backend_pid() AS pid`;
    await tx.unsafe('LOCK TABLE ai_agent_op_evidence IN ACCESS EXCLUSIVE MODE');
    ready(Number(me!.pid));
    const finish = await gate;
    if (finish) await finish(tx);
  }).catch((err: unknown) => { failed(err); throw err; });
  const pid = await isReady;
  let ended = false;
  const end = async (finish: Finish | null): Promise<void> => {
    if (ended) return;
    ended = true;
    finishWith(finish);
    try {
      await done;
    } finally {
      await client.end({ timeout: 5 });
    }
  };
  const holder: LedgerGate = { pid, commit: (finish) => end(finish), release: () => end(null) };
  gates.push(holder);
  return holder;
}

async function blockedBy(pid: number): Promise<boolean> {
  const rows = (await getTestDb().execute(sql`
    SELECT 1 FROM pg_stat_activity
     WHERE datname = current_database() AND ${pid}::int = ANY (pg_blocking_pids(pid))`)) as unknown as unknown[];
  return rows.length > 0;
}

async function waitFor(what: string, check: () => Promise<boolean>, ms = 15_000): Promise<void> {
  const deadline = Date.now() + ms;
  for (;;) {
    if (await check()) return;
    if (Date.now() > deadline) throw new Error(`barrier: ${what} did not happen within ${ms} ms`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

describe('one evaluation reads one snapshot (C-2)', () => {
  it('a failure and then a new proven success, committed while the evaluation runs, count at most once', async () => {
    const w = await seedWorld();
    const old = await seedHeldFix(w);
    expect(await credited(w), 'the true count starts at one').toBe(1);

    // The evaluation waits on the ledger, after whatever it read before it.
    const gate = await holdLedger();
    const evaluation = evaluate(w).then((value) => ({ value }), (error: unknown) => ({ error }));
    await waitFor('the evaluation waits on the ledger', () => blockedBy(gate.pid));

    // 1 → 0: a dispatched failure commits after the credited verdict.
    await seedDispatchedFailure(w, 0);
    // 0 → 1: a new restart of the same service, held and proven after the failure. Its
    // ledger row is the last write, committed by the transaction that holds the ledger.
    const fresh = await seedHeldFix(w, { name: old.name, evidence: false });
    await gate.commit((tx) => tx`
      INSERT INTO ai_agent_op_evidence
        (org_id, agent_id, namespace, op_key, rule_id, source_kind, source_id, metric, run_id, occurred_at)
      VALUES (${w.orgId}, ${w.agentId}, 'policy_key', ${OP_KEY}, NULL, 'watch', ${`${fresh.watchId}:${OP_KEY}`},
              'verified', ${fresh.runId}, now())`);

    const settled = await evaluation;
    expect('error' in settled ? String(settled.error) : '').toBe('');
    const { creditedHeld } = (settled as { value: Awaited<ReturnType<typeof evaluate>> }).value;
    expect(creditedHeld, 'never a count that was never true').toBeLessThanOrEqual(1);
    expect(creditedHeld, 'the count once both have committed').toBe(1);
  }, 60_000);
});

// ===========================================================================
// The trust report's promotion block and graduation block agree (B-5)
// ===========================================================================

describe('the promotion block and the graduation block give the same numbers and reason (B-5)', () => {
  it('with the baseline triage agent turned off', async () => {
    const w = await seedWorld();
    for (let i = 0; i < BAR; i += 1) await seedHeldFix(w, { ageDays: OLD_DAYS });
    await asSystem(() => db.update(aiAgents).set({ enabled: false }).where(eq(aiAgents.id, w.agentId)));

    const pilot = await loadWispPilotPromotion(w.orgId);
    const graduation = (await loadWispAssessmentGraduations(w.orgId, [OP_KEY]))?.get(OP_KEY);
    expect(graduation, 'the graduation block is shown').toBeDefined();
    expect({ verified: pilot.dto.creditedHeld, bar: pilot.dto.bar, reason: pilot.dto.blockedReason }).toEqual({
      verified: graduation!.assessmentVerified,
      bar: graduation!.bar,
      reason: graduation!.blockedReason,
    });
    expect(graduation).toMatchObject({ assessmentVerified: BAR, bar: BAR });
  });

  it('an operation outside the pilot reads "not part of the pilot" in the graduation block', async () => {
    const w = await seedWorld();
    const graduations = await loadWispAssessmentGraduations(w.orgId, ['manage_services:start', OP_KEY]);
    expect(graduations?.get('manage_services:start')?.blockedReason).toBe('not_pilot');
    expect(graduations?.get(OP_KEY)?.blockedReason).toBe('below_assessment_threshold');
  });
});

// ===========================================================================
// The one statement and the hold-window reader agree (C-2)
// ===========================================================================

/**
 * Per candidate of `readWispLane` (the set-based window check, one statement),
 * whether it keeps the credit, beside the same answer from the per-watch
 * reader `readWispHoldWindow` through `holdWindowKeepsCredit`.
 */
async function bothReaders(w: World, fixes: Fix[]): Promise<{ sql: Record<string, boolean>; ts: Record<string, boolean> }> {
  const intentOf = new Map(fixes.map((f) => [f.watchId, f.intentId]));
  return asSystem(async () => {
    const lane = await readWispLane({ orgId: w.orgId, agentId: w.agentId, opKey: OP_KEY, counts: sql`count(*)::int AS n` });
    const fromSql: Record<string, boolean> = {};
    const fromTs: Record<string, boolean> = {};
    for (const c of lane.candidates) {
      fromSql[c.watchId] = c.keepsCredit;
      const target = await loadWispWatchTarget({ id: c.watchId, orgId: w.orgId, intentId: intentOf.get(c.watchId) ?? null });
      fromTs[c.watchId] = holdWindowKeepsCredit(target === null ? null : await readWispHoldWindow(target));
    }
    return { sql: fromSql, ts: fromTs };
  });
}

async function setOs(deviceId: string, os: 'windows' | 'linux' | 'macos'): Promise<void> {
  await getTestDb().execute(sql`UPDATE devices SET os_type = ${os}::os_type WHERE id = ${deviceId}`);
}

describe('the one statement and the hold-window reader agree on every candidate (C-2)', () => {
  it('Windows, Linux and macOS name rules; clean, late stopped, auto-restart, after due_at, purged', async () => {
    const w = await seedWorld();
    const linux: World = { ...w, deviceId: (await createDevice({ orgId: w.orgId, siteId: w.siteId })).id };
    const mac: World = { ...w, deviceId: (await createDevice({ orgId: w.orgId, siteId: w.siteId })).id };
    await setOs(w.deviceId, 'windows');
    await setOs(linux.deviceId, 'linux');
    await setOs(mac.deviceId, 'macos');

    const expected: Record<string, boolean> = {};
    const fixes: Fix[] = [];
    const add = (f: Fix, keeps: boolean): void => { fixes.push(f); expected[f.watchId] = keeps; };

    // Windows (case-insensitive, trimmed stored names).
    add(await seedHeldFix(w), true);
    const winDirty = await seedHeldFix(w);
    await checkRow(w, winDirty, 'stopped', 'rec', 900, {}, `  ${winDirty.name.toUpperCase()} `);
    add(winDirty, false);
    const winAuto = await seedHeldFix(w);
    await checkRow(w, winAuto, 'running', 'rec', 900, { attempted: true });
    add(winAuto, false);
    const winLate = await seedHeldFix(w);
    await checkRow(w, winLate, 'stopped', 'due', 60);
    add(winLate, true);
    const winPurged = await seedHeldFix(w);
    await getTestDb().execute(sql`DELETE FROM service_process_check_results WHERE device_id = ${w.deviceId} AND name = ${winPurged.name}`);
    add(winPurged, true);

    // Linux (a systemd unit: the name with and without `.service` is one unit; case matters).
    const unit = `svc-${randomUUID().slice(0, 8)}`;
    const linuxDirty = await seedHeldFix(linux, { name: `${unit}.service` });
    await checkRow(linux, linuxDirty, 'stopped', 'rec', 900, {}, unit);
    add(linuxDirty, false);
    const linuxOtherCase = await seedHeldFix(linux, { name: `${unit}-b` });
    await checkRow(linux, linuxOtherCase, 'stopped', 'rec', 900, {}, `${unit}-B`);
    add(linuxOtherCase, true);
    const linuxSuffixed = await seedHeldFix(linux, { name: `${unit}-c` });
    await checkRow(linux, linuxSuffixed, 'stopped', 'rec', 900, {}, `${unit}-c.service`);
    add(linuxSuffixed, false);
    // `<x>.service.service` is the unit `<x>.service`; a stored `<x>.service`
    // is the different unit `<x>`, whose stopped reading does not count.
    const linuxDoubled = await seedHeldFix(linux, { name: `${unit}-d.service.service` });
    await checkRow(linux, linuxDoubled, 'stopped', 'rec', 900, {}, `${unit}-d.service`);
    add(linuxDoubled, true);

    // macOS (exact).
    const macOtherCase = await seedHeldFix(mac);
    await checkRow(mac, macOtherCase, 'stopped', 'rec', 900, {}, macOtherCase.name.toLowerCase());
    add(macOtherCase, true);
    const macDirty = await seedHeldFix(mac);
    await checkRow(mac, macDirty, 'stopped', 'rec', 900);
    add(macDirty, false);

    const { sql: fromSql, ts: fromTs } = await bothReaders(w, fixes);
    expect(fromSql).toEqual(fromTs);
    expect(fromSql).toEqual(expected);
    expect((await evaluate(w)).creditedHeld).toBe(Object.values(expected).filter(Boolean).length);
  }, 120_000);

  it('a device no longer in the watch\'s org: neither reader keeps the credit', async () => {
    const w = await seedWorld();
    const f = await seedHeldFix(w);
    const away = await createOrganization({ partnerId: w.partnerId });
    const awaySite = await createSite({ orgId: away.id });
    await moveDeviceAway(w, away.id, awaySite.id);
    const { sql: fromSql, ts: fromTs } = await bothReaders(w, [f]);
    expect(fromSql).toEqual({ [f.watchId]: false });
    expect(fromTs).toEqual(fromSql);
  });
});
