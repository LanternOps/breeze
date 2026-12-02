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
import { describe, expect, it } from 'vitest';
import { eq, sql, type SQL } from 'drizzle-orm';
import { db, withDbAccessContext, withSystemDbAccessContext } from '../../db';
import { actionIntents, aiAgentFixWatches, aiAgentOpEvidence, aiAgentRuns, aiAgents, deviceCommands } from '../../db/schema';
import type { NewActionIntent } from '../../db/schema/actionIntents';
import type { AiAgentFixWatchState } from '../../db/schema/aiAgentFixWatches';
import { canonicalPolicyKey } from '../../services/actionIntents/canonicalPolicyKey';
import {
  evaluateWispPromotion,
  loadWispAssessmentGraduation,
} from '../../services/aiAgents/graduationService';
import { newestWispAdverseAt } from '../../services/wisp/wispCredit';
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
): Promise<void> {
  await getTestDb().execute(sql`
    INSERT INTO service_process_check_results
      (org_id, device_id, watch_type, name, status, auto_restart_attempted, auto_restart_succeeded, "timestamp")
    VALUES (
      ${w.orgId}, ${w.deviceId}, 'service'::monitoring_watch_type, ${f.name}, ${status}::check_result_status,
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
  opts: { proof?: boolean; window?: 'clean' | 'none'; ageDays?: number } = {},
): Promise<Fix> {
  const name = `Svc-${randomUUID().slice(0, 8)}`;
  const { intentId, runId } = await seedClaimed(w, name);
  await terminalize(intentId, 'completed', 'dispatched');
  const watchId = await seedGradedWatch(w, intentId, runId, 'held_qualified');
  const f: Fix = { intentId, watchId, runId, name };
  if ((opts.window ?? 'clean') === 'clean') await cleanWindow(w, f);
  await stampVerdict(intentId, 'held');
  await verifiedEvidence(w, f);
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
    // Written with triggers off: the move route cannot leave this state today
    // (the device-org cascade re-stamps the watch while its intent stays, and
    // the intent FK refuses the move at commit), so the state is written
    // directly. Credit must fail closed on it whichever path produces it.
    await withTriggersOff([
      sql`UPDATE devices SET org_id = ${away.id}, site_id = ${awaySite.id} WHERE id = ${w.deviceId}`,
    ]);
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
