/**
 * #12956 W02 Task 10 (plan D9, wave map C10, spec §4.5) — graduation counts a
 * success only toward the lane it provably came from, on a live database.
 *
 * Three lanes read one evidence ledger (`ai_agent_op_evidence`):
 *   - the ordinary (alert/triage) lane: the evidence's intent row exists and is
 *     not Wisp's, or its watch row exists and its intent is absent or not Wisp's;
 *   - the sweep lane: the evidence's intent, or its subject watch's intent, is
 *     a `sweep_finding` intent;
 *   - Wisp's assessment lane: the evidence's intent, or its watch's intent, is
 *     a `wisp_assessment` intent. Its bar is
 *     `max(promoteThreshold, sweepPromoteThreshold)`.
 * Provenance is POSITIVE: a row whose watch was deleted with its device proves
 * no origin and counts toward no lane's successes. `failed` and `recurred`
 * count in every lane and block every lane.
 *
 * From W03a (plan D5) Wisp's lane counts only CREDITED successes: a `held`
 * verdict whose watch has a recorded proof read. The Wisp fixtures here are
 * credited (`creditWispFixes`); `wispCredit.integration.test.ts` proves what
 * removes a credit.
 *
 * Fixtures are inserted directly in system scope (the evidence writers are
 * proved elsewhere: `aiAgentOpEvidence`, `aiAgentGraduation`,
 * `sweepIntentVerification`); what this suite proves is the READ side, which
 * no mocked-db unit test can execute. Per-test fixtures (`./setup` truncates
 * the tenant tables before each test).
 */
import './setup';
import { getTestDb } from './setup';

import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { and, eq, sql, type SQL } from 'drizzle-orm';
import { db, withSystemDbAccessContext } from '../../db';
import { actionIntents, aiAgentFixWatches, aiAgentOpEvidence, aiAgentRuns, aiAgents, deviceCommands } from '../../db/schema';
import type { NewActionIntent } from '../../db/schema/actionIntents';
import { deleteDeviceCascade, type DeviceDeletionTx } from '../../services/deviceDeletion';
import {
  evaluateGraduation,
  loadWispAssessmentGraduation,
} from '../../services/aiAgents/graduationService';
import { createDevice, createOrganization, createPartner, createSite, createUser } from './db-utils';

const OP_KEY = 'manage_services:restart';
const PROMOTE_THRESHOLD = 20;
/** Larger than `promoteThreshold`, so Wisp's bar (the max of the two) is visibly this one. */
const SWEEP_PROMOTE_THRESHOLD = 22;
const WISP_BAR = Math.max(PROMOTE_THRESHOLD, SWEEP_PROMOTE_THRESHOLD);
/** Inside the 30-day window and past the 14-day minimum age. */
const EVIDENCE_AGE_DAYS = 20;
const DAY_MS = 24 * 60 * 60 * 1000;

type Lane = 'wisp' | 'alert' | 'sweep';

interface World {
  orgId: string;
  partnerId: string;
  userId: string;
  siteId: string;
  deviceId: string;
  /** The PARTNER baseline triage agent — the effective agent every evidence row is keyed by. */
  agentId: string;
  runId: string;
}

async function seedWorld(): Promise<World> {
  const partner = await createPartner();
  const org = await createOrganization({ partnerId: partner.id });
  const user = await createUser({ partnerId: partner.id, orgId: org.id, email: `wisp-grad-${randomUUID()}@example.com` });
  const site = await createSite({ orgId: org.id });
  const device = await createDevice({ orgId: org.id, siteId: site.id });
  return withSystemDbAccessContext(async () => {
    const [agent] = await db
      .insert(aiAgents)
      .values({
        partnerId: partner.id,
        orgId: null,
        kind: 'triage',
        name: 'Graduation lanes',
        enabled: true,
        mode: 'shadow',
        limits: { promoteThreshold: PROMOTE_THRESHOLD, sweepPromoteThreshold: SWEEP_PROMOTE_THRESHOLD },
        // The partner CEILING (C3): not a grant, so nothing reads `promoted`.
        actAssets: { supervisedActionKeys: [OP_KEY] },
        createdBy: user.id,
      })
      .returning({ id: aiAgents.id });
    const [run] = await db
      .insert(aiAgentRuns)
      .values({
        agentId: agent!.id,
        orgId: org.id,
        triggerKind: 'alert',
        dedupeKey: `wisp-grad-${randomUUID()}`,
        modeAtStart: 'shadow',
        policySnapshot: { schemaVersion: 1 } as never,
      })
      .returning({ id: aiAgentRuns.id });
    return {
      orgId: org.id,
      partnerId: partner.id,
      userId: user.id,
      siteId: site.id,
      deviceId: device.id,
      agentId: agent!.id,
      runId: run!.id,
    };
  });
}

/** `n` completed intents of one lane, scoped to `deviceId`. */
async function seedIntents(w: World, lane: Lane, n: number, deviceId = w.deviceId): Promise<string[]> {
  const rows: NewActionIntent[] = Array.from({ length: n }, () => {
    const base: NewActionIntent = {
      orgId: w.orgId,
      partnerId: w.partnerId,
      requestedByUserId: null,
      requestingApiKeyId: null,
      requestingAgentRunId: w.runId,
      source: 'ai_agent',
      originPrincipalKind: 'ai_agent',
      originPrincipalId: w.agentId,
      actionName: 'manage_services',
      actionVersion: 1,
      arguments: { action: 'restart', serviceName: 'Spooler' },
      argumentDigest: 'a'.repeat(64),
      targetSummary: 'Restart Spooler',
      impactSummary: 'The service restarts',
      reason: 'Graduation lanes fixture',
      riskTier: 3,
      idempotencyKey: `grad-lanes:${randomUUID()}`,
      correlationId: randomUUID(),
      expiresAt: new Date(Date.now() + 60 * 60 * 1000),
      scopeKind: 'device',
      scopeDeviceId: deviceId,
      decidedByUserId: w.userId,
      status: 'pending_approval',
    };
    if (lane === 'wisp') {
      return {
        ...base,
        // Claimed three hours ago: a Wisp attempt the release worker ran.
        status: 'executing',
        executionStartedAt: sql`now() - interval '3 hours'` as unknown as Date,
        triggerKind: 'wisp_assessment',
        assessmentAutonomy: 'ask',
        assessmentAutonomyReason: 'grant_live:ask',
        wispOpKey: OP_KEY,
        wispEffectKey: `sha256:${'b'.repeat(64)}`,
      };
    }
    if (lane === 'sweep') return { ...base, triggerKind: 'sweep_finding', triggerKey: `service_down:${randomUUID()}` };
    return { ...base, triggerKind: 'alert' };
  });
  return withSystemDbAccessContext(async () => {
    const inserted = await db.insert(actionIntents).values(rows).returning({ id: actionIntents.id });
    return inserted.map((r) => r.id);
  });
}

/** One intent-anchored fix watch per intent; a subject (as the sweep arm writes) when `subject` is set. */
async function seedWatches(w: World, intentIds: string[], opts: { subject?: boolean; deviceId?: string } = {}): Promise<string[]> {
  return withSystemDbAccessContext(async () => {
    const inserted = await db
      .insert(aiAgentFixWatches)
      .values(intentIds.map((intentId) => ({
        orgId: w.orgId,
        partnerId: w.partnerId,
        agentId: w.agentId,
        runId: w.runId,
        deviceId: opts.deviceId ?? w.deviceId,
        state: 'held_qualified' as const,
        sourceKind: 'intent' as const,
        intentId,
        opKeys: [OP_KEY],
        ...(opts.subject ? { subjectKind: 'service_down' as const, subjectKey: 'Spooler' } : {}),
      })))
      .returning({ id: aiAgentFixWatches.id });
    return inserted.map((r) => r.id);
  });
}

async function seedEvidence(
  w: World,
  rows: Array<{ sourceKind: 'intent' | 'watch'; sourceId: string; metric: 'executed' | 'verified' | 'failed' | 'recurred' }>,
  ageDays = EVIDENCE_AGE_DAYS,
): Promise<void> {
  const occurredAt = new Date(Date.now() - ageDays * DAY_MS);
  await withSystemDbAccessContext(() =>
    db.insert(aiAgentOpEvidence).values(rows.map((r) => ({
      orgId: w.orgId,
      agentId: w.agentId,
      namespace: 'policy_key' as const,
      opKey: OP_KEY,
      ruleId: null,
      sourceKind: r.sourceKind,
      sourceId: r.sourceId,
      metric: r.metric,
      runId: w.runId,
      occurredAt,
    }))),
  );
}

async function runSql(statement: SQL): Promise<number> {
  const res = (await db.execute(statement)) as unknown as { count?: number; rowCount?: number };
  return res.count ?? res.rowCount ?? -1;
}

/**
 * W03a (plan D5): makes each Wisp fix one Wisp's lane credits, the way the
 * writers leave it: the attempt completed and dispatched, the watch's hold
 * window set and graded `held`, the one proof read reserved and recorded (a
 * later `get_service` command for the watch's device); then the verdict moves
 * back to the evidence's age (test-only, triggers off). No check rows are
 * seeded, so the credit rests on the proof (as after retention).
 */
async function creditWispFixes(w: World, intentIds: string[], watchIds: string[], deviceId: string, ageDays: number): Promise<void> {
  for (const [i, intentId] of intentIds.entries()) {
    const watchId = watchIds[i]!;
    await withSystemDbAccessContext(async () => {
      expect(await runSql(sql`UPDATE action_intents SET status = 'completed', executed_at = now(), wisp_dispatch = 'dispatched'
                               WHERE id = ${intentId}`)).toBe(1);
      expect(await runSql(sql`UPDATE ai_agent_fix_watches
                                 SET recovery_observed_at = now() - interval '2 hours', due_at = now() - interval '1 hour'
                               WHERE id = ${watchId}`)).toBe(1);
      expect(await runSql(sql`UPDATE action_intents SET wisp_verification = 'held' WHERE id = ${intentId}`)).toBe(1);
      expect(await runSql(sql`UPDATE ai_agent_fix_watches
                                 SET wisp_proof_reserved_at = clock_timestamp(),
                                     wisp_proof_ownership_epoch = (SELECT ownership_epoch FROM devices WHERE id = ${deviceId})
                               WHERE id = ${watchId}`)).toBe(1);
    });
    const [cmd] = await withSystemDbAccessContext(() =>
      db.insert(deviceCommands)
        .values({ deviceId, type: 'get_service', payload: { name: 'Spooler' }, status: 'completed' } as never)
        .returning({ id: deviceCommands.id }),
    );
    expect(await withSystemDbAccessContext(() =>
      runSql(sql`UPDATE ai_agent_fix_watches SET wisp_proof_command_id = ${cmd!.id} WHERE id = ${watchId}`))).toBe(1);
  }
  await getTestDb().transaction(async (tx) => {
    await tx.execute(sql`SET LOCAL session_replication_role = replica`);
    for (const intentId of intentIds) {
      await tx.execute(sql`UPDATE action_intents SET wisp_verified_at = wisp_verified_at - make_interval(days => ${ageDays}::int)
                            WHERE id = ${intentId}`);
    }
  });
}

/**
 * `n` released-and-verified fixes of one lane, the way the writers record them:
 * the intent's own `executed` row and its watch's `verified` row
 * (`${watchId}:${opKey}`). Wisp fixes are also credited (`creditWispFixes`).
 */
async function seedVerifiedFixes(
  w: World,
  lane: Lane,
  n: number,
  opts: { subject?: boolean; deviceId?: string } = {},
): Promise<{ intentIds: string[]; watchIds: string[] }> {
  const intentIds = await seedIntents(w, lane, n, opts.deviceId);
  const watchIds = await seedWatches(w, intentIds, opts);
  await seedEvidence(w, [
    ...intentIds.map((id) => ({ sourceKind: 'intent' as const, sourceId: id, metric: 'executed' as const })),
    ...watchIds.map((id) => ({ sourceKind: 'watch' as const, sourceId: `${id}:${OP_KEY}`, metric: 'verified' as const })),
  ]);
  if (lane === 'wisp') await creditWispFixes(w, intentIds, watchIds, opts.deviceId ?? w.deviceId, EVIDENCE_AGE_DAYS);
  return { intentIds, watchIds };
}

async function wisp(w: World) {
  return loadWispAssessmentGraduation(w.orgId, OP_KEY);
}

describe('graduation lanes: positive provenance per lane (#12956 W02)', () => {
  it('25 Wisp successes do not promote the key for triage, and do meet Wisp’s own bar', async () => {
    const w = await seedWorld();
    await seedVerifiedFixes(w, 'wisp', 25);

    const ordinary = await evaluateGraduation(w.orgId, w.agentId, OP_KEY);
    expect(ordinary.window).toMatchObject({ executed: 0, verified: 0, firstVerifiedAt: null, failed: 0, recurred: 0 });
    expect(ordinary.blockedReason).toBe('below_threshold');
    expect(ordinary.state).toBe('tracking');

    expect(await wisp(w)).toEqual({ assessmentVerified: 25, bar: WISP_BAR, blockedReason: null, promoted: false });
  });

  it('25 alert successes do not meet Wisp’s bar, and do graduate the triage key', async () => {
    const w = await seedWorld();
    await seedVerifiedFixes(w, 'alert', 25);

    const ordinary = await evaluateGraduation(w.orgId, w.agentId, OP_KEY);
    expect(ordinary.window).toMatchObject({ executed: 25, verified: 25 });
    expect(ordinary.window.firstVerifiedAt).not.toBeNull();
    expect(ordinary.blockedReason).toBeNull();
    expect(ordinary.state).toBe('eligible');

    expect(await wisp(w)).toEqual({
      assessmentVerified: 0, bar: WISP_BAR, blockedReason: 'below_assessment_threshold', promoted: false,
    });
  });

  it('evidence whose watch was deleted with its device counts for no lane', async () => {
    const w = await seedWorld();
    // Every fix below is on the one device that is then deleted.
    await seedVerifiedFixes(w, 'wisp', 25);
    await seedVerifiedFixes(w, 'alert', 25);

    // The fixture counts in both lanes before the deletion.
    expect((await evaluateGraduation(w.orgId, w.agentId, OP_KEY)).window.verified).toBe(25);
    expect((await wisp(w))?.assessmentVerified).toBe(25);

    await withSystemDbAccessContext(() =>
      db.transaction((tx) => deleteDeviceCascade(tx as unknown as DeviceDeletionTx, w.deviceId)),
    );

    // The deletion landed: every watch is gone, every evidence row is kept.
    const admin = getTestDb();
    const [watches] = await admin
      .select({ n: sql<number>`count(*)::int` })
      .from(aiAgentFixWatches)
      .where(eq(aiAgentFixWatches.orgId, w.orgId));
    expect(watches!.n).toBe(0);
    const [verifiedRows] = await admin
      .select({ n: sql<number>`count(*)::int` })
      .from(aiAgentOpEvidence)
      .where(and(eq(aiAgentOpEvidence.orgId, w.orgId), eq(aiAgentOpEvidence.metric, 'verified')));
    expect(verifiedRows!.n).toBe(50);

    const ordinary = await evaluateGraduation(w.orgId, w.agentId, OP_KEY);
    expect(ordinary.window.verified).toBe(0);
    expect(ordinary.window.firstVerifiedAt).toBeNull();
    expect(ordinary.window.sweepVerified).toBe(0);
    expect(ordinary.blockedReason).toBe('below_threshold');
    expect(await wisp(w)).toMatchObject({ assessmentVerified: 0, blockedReason: 'below_assessment_threshold' });
  });

  it('one Wisp failure blocks both lanes', async () => {
    const w = await seedWorld();
    await seedVerifiedFixes(w, 'wisp', 25);
    await seedVerifiedFixes(w, 'alert', 25);
    const [failedWisp] = await seedIntents(w, 'wisp', 1);
    await seedEvidence(w, [{ sourceKind: 'intent', sourceId: failedWisp!, metric: 'failed' }], 1);

    const ordinary = await evaluateGraduation(w.orgId, w.agentId, OP_KEY);
    expect(ordinary.window).toMatchObject({ verified: 25, failed: 1 });
    expect(ordinary.blockedReason).toBe('has_failures');
    expect(await wisp(w)).toMatchObject({ assessmentVerified: 25, blockedReason: 'has_failures' });
  });

  it('one alert recurrence blocks both lanes, even once its watch is gone', async () => {
    const w = await seedWorld();
    const other = await createDevice({ orgId: w.orgId, siteId: w.siteId });
    await seedVerifiedFixes(w, 'wisp', 25);
    await seedVerifiedFixes(w, 'alert', 25);
    // The recurrence is on a second device, which is then deleted with its watch.
    const [alertIntent] = await seedIntents(w, 'alert', 1, other.id);
    const [watchId] = await seedWatches(w, [alertIntent!], { deviceId: other.id });
    await seedEvidence(w, [{ sourceKind: 'watch', sourceId: `${watchId}:${OP_KEY}`, metric: 'recurred' }], 1);

    expect((await evaluateGraduation(w.orgId, w.agentId, OP_KEY)).blockedReason).toBe('has_failures');
    expect((await wisp(w))?.blockedReason).toBe('has_failures');

    await withSystemDbAccessContext(() =>
      db.transaction((tx) => deleteDeviceCascade(tx as unknown as DeviceDeletionTx, other.id)),
    );
    const [left] = await getTestDb()
      .select({ n: sql<number>`count(*)::int` })
      .from(aiAgentFixWatches)
      .where(eq(aiAgentFixWatches.id, watchId!));
    expect(left!.n).toBe(0);

    const ordinary = await evaluateGraduation(w.orgId, w.agentId, OP_KEY);
    expect(ordinary.window.recurred).toBe(1);
    expect(ordinary.blockedReason).toBe('has_failures');
    expect((await wisp(w))?.blockedReason).toBe('has_failures');
  });

  it('a Wisp subject watch is not sweep evidence, and a sweep watch is not Wisp evidence', async () => {
    const w = await seedWorld();
    await seedVerifiedFixes(w, 'wisp', 3, { subject: true });
    await seedVerifiedFixes(w, 'sweep', 2, { subject: true });

    const ordinary = await evaluateGraduation(w.orgId, w.agentId, OP_KEY);
    expect(ordinary.window).toMatchObject({ verified: 2, executed: 2, sweepVerified: 2, sweepExecuted: 2 });
    expect((await wisp(w))?.assessmentVerified).toBe(3);
  });

  it('Wisp’s lane is null when the org has no triage agent', async () => {
    const partner = await createPartner();
    const org = await createOrganization({ partnerId: partner.id });
    expect(await loadWispAssessmentGraduation(org.id, OP_KEY)).toBeNull();
  });
});
