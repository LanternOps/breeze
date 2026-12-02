/**
 * #12956 W03b Task 6 (plan D7, B22, B24; wave map C7 "Suspension (derived)",
 * C10, C11, C12) — an attempt Wisp could not confirm, and a failure learned
 * late, on a live database.
 *
 * B22. A policy-authorised attempt that ended `indeterminate` ("could not
 * confirm") blocks unattended work for (org, op) until a person acknowledges
 * it with kind `unconfirmed`, under the real `wisp_acknowledge_failures`
 * step-up grant bound to exactly what was shown. It does not suspend
 * person-approved work and does not end the promotion. Shown as anything else,
 * or for a person-approved attempt, the acknowledgement is refused whole.
 *
 * B24. When a failure for such an attempt is later accepted, the org's
 * promotion of the operation is revoked under the operation lock
 * (`revoked_via = 'late_failure'`, no person, D7's sentence), acknowledged or
 * not; a second pass is a no-op, also after a new promotion; the revocation is
 * the cutoff for earning a promotion again; it outlives the bound command row.
 * (The reaper's pass that finds such attempts is built in a later task; here
 * the writer is driven as that pass will drive it.)
 *
 * Fixtures are written the way the writers leave them, in system scope through
 * the real lifecycle triggers (`./setup` truncates the tenant tables and
 * flushes Redis before each test). Times are the database's.
 */
import './setup';
import { getTestDb } from './setup';

import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import { db } from '../../db';
import { actionIntents, aiAgentFixWatches, aiAgentOpEvidence, deviceCommands } from '../../db/schema';
import type { NewActionIntent } from '../../db/schema/actionIntents';
import { evaluateWispPromotion } from '../../services/aiAgents/graduationService';
import {
  consumeStepUpGrant,
  mintStepUpGrant,
  validateStepUpGrant,
  wispAcknowledgeResourceDigest,
  type StepUpGrantBinding,
  type WispAcknowledgeResourceAttempt,
} from '../../services/mfaStepUpGrant';
import { wispOperationLockKey } from '../../services/wisp/effectIdentity';
import {
  acknowledgeWispAttempts,
  pageWispSuspensions,
  readWispOperationBlocked,
  readWispOperationSuspension,
  type AcknowledgeWispAttemptsResult,
} from '../../services/wisp/operationSuspension';
import {
  readWispPromotion,
  revokeWispPromotionForLateFailure,
  WISP_LATE_FAILURE_REVOKE_REASON,
} from '../../services/wisp/promotions';
import { reapStaleExecutingWispIntents } from '../../jobs/intentExpiryReaper';
import { __setWispDeliveryTestHooks, deliverWispUnattended } from '../../services/wisp/unattendedDelivery';
import {
  armActing,
  asPerson,
  asSystem,
  authorize,
  claim,
  endAttempt,
  installFakeAgent,
  proposeAndDecide,
  OP_KEY,
  runSql,
  seedIntent,
  seedPolicyAttempt,
  seedPromotion,
  seedApprover,
  seedBaseWorld,
  seedRun,
  seedWorld,
  withTriggersOff,
  type UnattendedWorld,
} from './wispUnattendedFixtures';

const D7_SENTENCE = 'A restart Wisp could not confirm later turned out to have failed.';

/** An attempt's terminal time as the wire shows it (UTC, microseconds). */
async function terminalAtText(intentId: string): Promise<string> {
  const rows = (await getTestDb().execute(sql`
    SELECT to_char(COALESCE(status_changed_at, created_at) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS at
      FROM action_intents WHERE id = ${intentId}`)) as unknown as Array<{ at: string }>;
  return rows[0]!.at;
}

/**
 * The acknowledgement as the route makes it: a `wisp_acknowledge_failures`
 * grant minted over exactly what was shown, validated, the service in the
 * person's own transaction, the grant consumed only when something was
 * written.
 */
async function acknowledgeUnderStepUp(
  w: UnattendedWorld,
  attempts: WispAcknowledgeResourceAttempt[],
  reason = 'Checked the service by hand',
): Promise<AcknowledgeWispAttemptsResult> {
  const binding: StepUpGrantBinding = {
    userId: w.userId,
    operation: 'wisp_acknowledge_failures',
    authEpoch: 1,
    mfaEpoch: 1,
    sid: randomUUID(),
    resourceDigest: wispAcknowledgeResourceDigest({ orgId: w.orgId, opKey: OP_KEY, attempts, reason }),
  };
  const grantId = await mintStepUpGrant(binding);
  expect(grantId, 'the step-up grant was minted (Redis up)').toBeTruthy();
  expect(await validateStepUpGrant(grantId!, binding)).toBe(true);
  return asPerson(w, async () => {
    const result = await acknowledgeWispAttempts(
      { orgId: w.orgId, opKey: OP_KEY, attempts, userId: w.userId, reason },
      db,
    );
    if (!('refused' in result)) expect(await consumeStepUpGrant(grantId!, binding)).toBe(true);
    return result;
  });
}

/** A person-approved attempt (no policy) that ended `indeterminate`. */
async function seedPersonApprovedIndeterminate(w: UnattendedWorld): Promise<string> {
  const runId = await seedRun(w);
  const id = await seedIntent({ ...w, runId }, w.serviceName);
  expect(
    await asPerson(w, () =>
      runSql(sql`UPDATE action_intents SET status = 'approved', decided_via = 'session', decided_assurance_level = 2,
                        decided_by_user_id = ${w.userId}, decided_at = now()
                  WHERE id = ${id}`),
    ),
  ).toBe(1);
  expect(await asSystem(() => runSql(sql`UPDATE action_intents SET status = 'executing', execution_started_at = now() WHERE id = ${id}`))).toBe(1);
  await endAttempt(id, 'indeterminate');
  return id;
}

/** The late-failure writer as the reaper's pass drives it: its own system transaction, the operation lock first. */
function revokeUnderLock(w: UnattendedWorld, intentId: string) {
  return asSystem(async () => {
    await db.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${wispOperationLockKey(w.orgId, OP_KEY)}, 0))`);
    return revokeWispPromotionForLateFailure({ orgId: w.orgId, opKey: OP_KEY, intentId });
  });
}

async function promotionRow(id: string) {
  const rows = (await getTestDb().execute(sql`
    SELECT revoked_at, revoked_via, revoked_by_user_id, revoked_reason
      FROM wisp_operation_promotions WHERE id = ${id}`)) as unknown as Array<{
    revoked_at: Date | null;
    revoked_via: string | null;
    revoked_by_user_id: string | null;
    revoked_reason: string | null;
  }>;
  return rows[0]!;
}

// --- a held, proven restart of the lane (wave map C7 "Proof") ----------------

/** A person-approved Wisp restart, graded `held`, proven, with its `verified` evidence row: one credited success. */
async function seedCreditedFix(w: UnattendedWorld): Promise<void> {
  const name = `Svc-${randomUUID().slice(0, 8)}`;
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
    wispEffectKey: `sha256:${randomUUID().replace(/-/g, '').padEnd(64, '0')}`,
    status: 'executing',
    executionStartedAt: sql`now() - interval '3 hours'` as unknown as Date,
  };
  const [intent] = await asSystem(() => db.insert(actionIntents).values(values).returning({ id: actionIntents.id }));
  const intentId = intent!.id;
  expect(await asSystem(() => runSql(sql`
    UPDATE action_intents SET status = 'completed', executed_at = now(), wisp_dispatch = 'dispatched'
     WHERE id = ${intentId}`))).toBe(1);
  const [watch] = await asSystem(() =>
    db.insert(aiAgentFixWatches).values({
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
    }).returning({ id: aiAgentFixWatches.id }),
  );
  const watchId = watch!.id;
  // The hold window wave 2 graded `held`: the stop before the claim, recovery, a running endpoint.
  for (const [status, anchor, offset] of [
    ['stopped', sql`(SELECT execution_started_at FROM action_intents WHERE id = ${intentId})`, -300],
    ['running', sql`(SELECT recovery_observed_at FROM ai_agent_fix_watches WHERE id = ${watchId})`, 0],
    ['running', sql`(SELECT due_at FROM ai_agent_fix_watches WHERE id = ${watchId})`, -300],
  ] as const) {
    await getTestDb().execute(sql`
      INSERT INTO service_process_check_results
        (org_id, device_id, watch_type, name, status, auto_restart_attempted, auto_restart_succeeded, "timestamp")
      VALUES (${w.orgId}, ${w.deviceId}, 'service'::monitoring_watch_type, ${name}, ${status}::check_result_status,
              false, NULL, CAST((${anchor}) + make_interval(secs => ${offset}::double precision) AS timestamp))`);
  }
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
  // The proof read: reserve, a later get_service command, then its id.
  expect(await asSystem(() => runSql(sql`
    UPDATE ai_agent_fix_watches
       SET wisp_proof_reserved_at = clock_timestamp(),
           wisp_proof_ownership_epoch = (SELECT ownership_epoch FROM devices WHERE id = ${w.deviceId})
     WHERE id = ${watchId} AND wisp_proof_reserved_at IS NULL`))).toBe(1);
  const [cmd] = await asSystem(() =>
    db.insert(deviceCommands)
      .values({ deviceId: w.deviceId, type: 'get_service', payload: { name }, status: 'completed' } as never)
      .returning({ id: deviceCommands.id }),
  );
  expect(await asSystem(() => runSql(sql`UPDATE ai_agent_fix_watches SET wisp_proof_command_id = ${cmd!.id} WHERE id = ${watchId}`))).toBe(1);
}

async function credited(w: UnattendedWorld): Promise<number> {
  return (await evaluateWispPromotion(w.orgId, w.agentId, OP_KEY)).creditedHeld;
}

// ---------------------------------------------------------------------------

describe('B22: an attempt Wisp could not confirm blocks unattended work until acknowledged', () => {
  it('blocks, keeps the promotion valid, and is acknowledged with kind unconfirmed under the step-up grant', async () => {
    const w = await seedWorld();
    const attempt = await seedPolicyAttempt(w, w.serviceName, 'indeterminate');

    const blocked = await asSystem(() => readWispOperationBlocked(w.orgId, OP_KEY));
    expect(blocked.blocked).toBe(true);
    expect(blocked.unconfirmed.map((u) => u.intentId)).toEqual([attempt]);
    expect(blocked.adverse, 'could not confirm is not adverse').toEqual([]);
    expect(await asSystem(() => readWispOperationSuspension(w.orgId, OP_KEY)), 'person-approved work is not suspended').toEqual([]);
    expect(await readWispPromotion(w.orgId, OP_KEY), '"ends a promotion" stays W03a\'s predicate').toMatchObject({
      valid: true,
      invalidBy: null,
    });

    // The suspension list shows it, kind unconfirmed, at its terminal time.
    const page = await asPerson(w, () => pageWispSuspensions(w.orgId, null));
    expect(page.items).toEqual([
      { intentId: attempt, opKey: OP_KEY, kind: 'unconfirmed', adverseAt: await terminalAtText(attempt), deviceId: w.deviceId },
    ]);
    const shown = page.items.map(({ intentId, kind, adverseAt }) => ({ intentId, kind, adverseAt }));

    const result = await acknowledgeUnderStepUp(w, shown);
    expect(result).toEqual({ acknowledged: [attempt], alreadyAcknowledged: [], stillSuspended: false });

    const after = await asSystem(() => readWispOperationBlocked(w.orgId, OP_KEY));
    expect(after.blocked).toBe(false);
    expect((await asPerson(w, () => pageWispSuspensions(w.orgId, null))).items).toEqual([]);
    expect((await readWispPromotion(w.orgId, OP_KEY)).valid).toBe(true);
    const [row] = await getTestDb()
      .select({ ackAt: actionIntents.wispAckAt, ackBy: actionIntents.wispAckByUserId, dispatch: actionIntents.wispDispatch })
      .from(actionIntents)
      .where(eq(actionIntents.id, attempt));
    expect(row).toMatchObject({ ackBy: w.userId, dispatch: 'indeterminate' });
    expect(row!.ackAt).not.toBeNull();

    // Shown again after someone acknowledged it: skipped, not refused.
    expect(await acknowledgeUnderStepUp(w, shown)).toEqual({ acknowledged: [], alreadyAcknowledged: [attempt], stillSuspended: false });
  });

  it('the same attempt shown as failed is refused whole, and it stays blocked', async () => {
    const w = await seedWorld();
    const attempt = await seedPolicyAttempt(w, w.serviceName, 'indeterminate');
    const adverseAt = await terminalAtText(attempt);

    expect(await acknowledgeUnderStepUp(w, [{ intentId: attempt, kind: 'failed', adverseAt }])).toEqual({ refused: 'not_as_shown' });
    expect(await acknowledgeUnderStepUp(w, [{ intentId: attempt, kind: 'did_not_hold', adverseAt }])).toEqual({ refused: 'not_as_shown' });
    expect((await asSystem(() => readWispOperationBlocked(w.orgId, OP_KEY))).blocked).toBe(true);
  });

  it('a person-approved attempt that ended indeterminate is never unconfirmed: refused, nothing written', async () => {
    const w = await seedWorld();
    const attempt = await seedPersonApprovedIndeterminate(w);
    expect((await asSystem(() => readWispOperationBlocked(w.orgId, OP_KEY))).blocked, 'it blocks nothing').toBe(false);
    expect((await asPerson(w, () => pageWispSuspensions(w.orgId, null))).items, 'and is not listed').toEqual([]);

    const adverseAt = await terminalAtText(attempt);
    expect(await acknowledgeUnderStepUp(w, [{ intentId: attempt, kind: 'unconfirmed', adverseAt }])).toEqual({ refused: 'not_as_shown' });
    const [row] = await getTestDb().select({ ackAt: actionIntents.wispAckAt }).from(actionIntents).where(eq(actionIntents.id, attempt));
    expect(row!.ackAt).toBeNull();
  });

  it('one refused attempt refuses the whole request: the unconfirmed one listed beside it is not acknowledged', async () => {
    const w = await seedWorld();
    const unconfirmed = await seedPolicyAttempt(w, w.serviceName, 'indeterminate');
    const personApproved = await seedPersonApprovedIndeterminate(w);
    const shown = [
      { intentId: unconfirmed, kind: 'unconfirmed' as const, adverseAt: await terminalAtText(unconfirmed) },
      { intentId: personApproved, kind: 'unconfirmed' as const, adverseAt: await terminalAtText(personApproved) },
    ];
    expect(await acknowledgeUnderStepUp(w, shown)).toEqual({ refused: 'not_as_shown' });
    expect((await asSystem(() => readWispOperationBlocked(w.orgId, OP_KEY))).blocked).toBe(true);
  });

  it('a step-up grant minted for the attempt shown as failed is not spent on it shown as unconfirmed', async () => {
    const w = await seedWorld();
    const attempt = await seedPolicyAttempt(w, w.serviceName, 'indeterminate');
    const adverseAt = await terminalAtText(attempt);
    const reason = 'Checked';
    const bind = (kind: WispAcknowledgeResourceAttempt['kind']): StepUpGrantBinding => ({
      userId: w.userId,
      operation: 'wisp_acknowledge_failures',
      authEpoch: 1,
      mfaEpoch: 1,
      sid: 'sid-1',
      resourceDigest: wispAcknowledgeResourceDigest({ orgId: w.orgId, opKey: OP_KEY, attempts: [{ intentId: attempt, kind, adverseAt }], reason }),
    });
    const grantId = await mintStepUpGrant(bind('failed'));
    expect(grantId).toBeTruthy();
    expect(await validateStepUpGrant(grantId!, bind('unconfirmed'))).toBe(false);
    expect(await validateStepUpGrant(grantId!, bind('failed'))).toBe(true);
  });
});

describe('B24: a failure learned late ends the promotion', () => {
  it('indeterminate, acknowledged, then the late failure: revoked late_failure under the lock; a second pass is a no-op', async () => {
    const w = await seedWorld();
    const attempt = await seedPolicyAttempt(w, w.serviceName, 'indeterminate');
    // The bound command row, as the claim leaves it (the late result lands on it).
    const [bound] = await getTestDb()
      .select({ commandId: actionIntents.wispCommandId })
      .from(actionIntents)
      .where(eq(actionIntents.id, attempt));
    const commandId = bound!.commandId!;
    await asSystem(() =>
      db.insert(deviceCommands)
        .values({ id: commandId, deviceId: w.deviceId, type: 'manage_services', payload: { action: 'restart' }, status: 'failed' } as never),
    );

    const shown = (await asPerson(w, () => pageWispSuspensions(w.orgId, null))).items.map(({ intentId, kind, adverseAt }) => ({ intentId, kind, adverseAt }));
    expect(await acknowledgeUnderStepUp(w, shown)).toMatchObject({ acknowledged: [attempt] });
    expect((await readWispPromotion(w.orgId, OP_KEY)).valid, 'acknowledged, still valid').toBe(true);

    expect(await revokeUnderLock(w, attempt)).toEqual({ revoked: true, promotionId: w.promotionId });
    const row = await promotionRow(w.promotionId);
    expect(row).toMatchObject({ revoked_via: 'late_failure', revoked_by_user_id: null, revoked_reason: D7_SENTENCE });
    expect(row.revoked_at).not.toBeNull();
    expect(WISP_LATE_FAILURE_REVOKE_REASON).toBe(D7_SENTENCE);
    expect(await readWispPromotion(w.orgId, OP_KEY)).toMatchObject({ valid: false, invalidBy: 'revoked' });

    // The attempt keeps its disposition and its acknowledgement.
    const [intent] = await getTestDb()
      .select({ dispatch: actionIntents.wispDispatch, ackAt: actionIntents.wispAckAt, status: actionIntents.status })
      .from(actionIntents)
      .where(eq(actionIntents.id, attempt));
    expect(intent).toMatchObject({ dispatch: 'indeterminate', status: 'failed' });
    expect(intent!.ackAt).not.toBeNull();

    // The audit row, system actor, the attempt named.
    const audits = (await getTestDb().execute(sql`
      SELECT actor_type, action, resource_type, resource_id, details
        FROM audit_logs WHERE org_id = ${w.orgId} AND action = 'ai_agent.wisp_promotion.revoke_late_failure'`)) as unknown as Array<{
      actor_type: string; action: string; resource_type: string; resource_id: string; details: Record<string, unknown>;
    }>;
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({
      actor_type: 'system',
      resource_type: 'wisp_operation_promotion',
      resource_id: w.promotionId,
      details: { promotionId: w.promotionId, opKey: OP_KEY, intentId: attempt, revokedVia: 'late_failure' },
    });

    // Again: nothing unrevoked, nothing written.
    const before = await promotionRow(w.promotionId);
    expect(await revokeUnderLock(w, attempt)).toEqual({ revoked: false, promotionId: null });
    expect(await promotionRow(w.promotionId)).toEqual(before);

    // The command deleted after the revocation: the promotion stays revoked.
    await getTestDb().delete(deviceCommands).where(eq(deviceCommands.id, commandId));
    expect(await promotionRow(w.promotionId)).toEqual(before);
    expect(await readWispPromotion(w.orgId, OP_KEY)).toMatchObject({ valid: false, invalidBy: 'revoked' });
  });

  it('earning again counts only credit after the revocation', async () => {
    const w = await seedWorld();
    const attempt = await seedPolicyAttempt(w, w.serviceName, 'indeterminate');
    await seedCreditedFix(w);
    expect(await credited(w), 'credited before the late failure').toBe(1);

    expect((await revokeUnderLock(w, attempt)).revoked).toBe(true);
    expect(await credited(w), 'credit earned at or before the revocation no longer counts').toBe(0);

    await seedCreditedFix(w);
    expect(await credited(w), 'only the credit after the revocation counts').toBe(1);
  });

  it('a pass for an attempt already covered does not revoke a promotion granted after the revocation', async () => {
    const w = await seedWorld();
    const first = await seedPolicyAttempt(w, w.serviceName, 'indeterminate');
    const second = await seedPolicyAttempt(w, w.serviceName, 'indeterminate');
    expect(await revokeUnderLock(w, first)).toEqual({ revoked: true, promotionId: w.promotionId });

    // Two people promote again, on new evidence.
    const again = await seedPromotion(w);
    expect(await revokeUnderLock(w, first)).toEqual({ revoked: false, promotionId: null });
    expect(await revokeUnderLock(w, second), 'its failure ended before the revocation: already covered').toEqual({ revoked: false, promotionId: null });
    expect(await readWispPromotion(w.orgId, OP_KEY)).toMatchObject({ valid: true, row: { id: again } });

    // A later attempt that could not be confirmed and later failed ends the new one.
    const third = await seedPolicyAttempt(w, w.serviceName, 'indeterminate');
    expect(await revokeUnderLock(w, third)).toEqual({ revoked: true, promotionId: again });
  });

  it('refuses without the operation lock, outside system scope, and for an attempt that is not policy-authorised and unconfirmed', async () => {
    const w = await seedWorld();
    const attempt = await seedPolicyAttempt(w, w.serviceName, 'indeterminate');
    await expect(asSystem(() => revokeWispPromotionForLateFailure({ orgId: w.orgId, opKey: OP_KEY, intentId: attempt })))
      .rejects.toThrow(/operation lock/);
    await expect(asPerson(w, () => revokeWispPromotionForLateFailure({ orgId: w.orgId, opKey: OP_KEY, intentId: attempt })))
      .rejects.toThrow(/system/);

    const personApproved = await seedPersonApprovedIndeterminate(w);
    await expect(revokeUnderLock(w, personApproved)).rejects.toThrow(/could not confirm/);
    const dispatched = await seedPolicyAttempt(w, w.serviceName, 'dispatched');
    await expect(revokeUnderLock(w, dispatched)).rejects.toThrow(/could not confirm/);
    expect((await promotionRow(w.promotionId)).revoked_at, 'nothing was revoked').toBeNull();
  });
});

// ---------------------------------------------------------------------------
// #12956 W03b Task 6: the stale reaper reads the bound command (B23), its
// late-failure pass (B24), and B22 reached through the real delivery.
// ---------------------------------------------------------------------------

/** A policy-authorised attempt claimed with a bound command row in `status` holding `result`, aged past the stale cutoff. */
async function staleBoundAttempt(
  w: UnattendedWorld,
  command: { status: string; result: Record<string, unknown> | null },
): Promise<{ intentId: string; commandId: string }> {
  const runId = await seedRun(w);
  const intentId = await seedIntent({ ...w, runId }, w.serviceName);
  await authorize(intentId);
  const commandId = await claim(intentId);
  await asSystem(() =>
    db.insert(deviceCommands).values({
      id: commandId, deviceId: w.deviceId, type: 'restart_service', payload: { name: w.serviceName },
      status: command.status, result: command.result, executedAt: new Date(), completedAt: new Date(),
    } as never),
  );
  await withTriggersOff([sql`
    UPDATE action_intents SET execution_started_at = clock_timestamp() - interval '30 minutes' WHERE id = ${intentId}`]);
  return { intentId, commandId };
}

async function intentOutboxEvents(intentId: string): Promise<string[]> {
  const rows = (await getTestDb().execute(sql`SELECT event_type FROM intent_outbox WHERE intent_id = ${intentId}`)) as unknown as Array<{ event_type: string }>;
  return rows.map((r) => r.event_type).sort();
}

async function intentState(intentId: string) {
  const [row] = await getTestDb()
    .select({ status: actionIntents.status, dispatch: actionIntents.wispDispatch, errorCode: actionIntents.errorCode })
    .from(actionIntents)
    .where(eq(actionIntents.id, intentId));
  return row!;
}

describe('B23: the stale reaper reads the bound command first', () => {
  it('a device `completed` on the bound command: the reaper completes the attempt like an ordinary success (watch, no intent_failed); twice → one watch', async () => {
    const w = await seedWorld();
    const { intentId } = await staleBoundAttempt(w, { status: 'completed', result: { status: 'completed', exitCode: 0, stdout: 'restarted' } });

    await reapStaleExecutingWispIntents();
    expect(await intentState(intentId)).toEqual({ status: 'completed', dispatch: 'dispatched', errorCode: null });
    const watches = await getTestDb().select({ id: aiAgentFixWatches.id }).from(aiAgentFixWatches).where(eq(aiAgentFixWatches.intentId, intentId));
    expect(watches).toHaveLength(1);
    expect(await intentOutboxEvents(intentId)).toContain('intent_completed');
    expect(await intentOutboxEvents(intentId)).not.toContain('intent_failed');

    await reapStaleExecutingWispIntents();
    expect(await getTestDb().select({ id: aiAgentFixWatches.id }).from(aiAgentFixWatches).where(eq(aiAgentFixWatches.intentId, intentId)))
      .toHaveLength(1);
    expect(await intentState(intentId)).toEqual({ status: 'completed', dispatch: 'dispatched', errorCode: null });
  });

  it('a device `failed` on the bound command: a dispatched failure, not execution_lost', async () => {
    const w = await seedWorld();
    const { intentId } = await staleBoundAttempt(w, { status: 'failed', result: { status: 'failed', exitCode: 1, stderr: 'Access is denied.' } });
    await reapStaleExecutingWispIntents();
    expect(await intentState(intentId)).toEqual({ status: 'failed', dispatch: 'dispatched', errorCode: 'tool_returned_error' });
  });

  it('a bound command with no accepted result (still sent): today\'s execution_lost, indeterminate', async () => {
    const w = await seedWorld();
    const { intentId } = await staleBoundAttempt(w, { status: 'sent', result: null });
    await reapStaleExecutingWispIntents();
    expect(await intentState(intentId)).toEqual({ status: 'failed', dispatch: 'indeterminate', errorCode: 'execution_lost' });
  });
});

describe('B24: the reaper\'s late-failure pass', () => {
  it('indeterminate, acknowledged, then an accepted late failure on the bound command: the next pass revokes; the command deleted afterwards → stays revoked', async () => {
    const w = await seedWorld();
    const attempt = await seedPolicyAttempt(w, w.serviceName, 'indeterminate');
    const [bound] = await getTestDb().select({ commandId: actionIntents.wispCommandId }).from(actionIntents).where(eq(actionIntents.id, attempt));
    const commandId = bound!.commandId!;
    const shown = (await asPerson(w, () => pageWispSuspensions(w.orgId, null))).items.map(({ intentId, kind, adverseAt }) => ({ intentId, kind, adverseAt }));
    expect(await acknowledgeUnderStepUp(w, shown)).toMatchObject({ acknowledged: [attempt] });

    // No result yet: the pass revokes nothing.
    await asSystem(() =>
      db.insert(deviceCommands).values({
        id: commandId, deviceId: w.deviceId, type: 'restart_service', payload: { name: w.serviceName }, status: 'sent',
      } as never),
    );
    await reapStaleExecutingWispIntents();
    expect((await promotionRow(w.promotionId)).revoked_at).toBeNull();

    // The late failure, accepted.
    await getTestDb().update(deviceCommands)
      .set({ status: 'failed', result: { status: 'failed', exitCode: 1, stderr: 'service failed to start' } as never })
      .where(eq(deviceCommands.id, commandId));
    await reapStaleExecutingWispIntents();
    expect(await promotionRow(w.promotionId)).toMatchObject({ revoked_via: 'late_failure', revoked_by_user_id: null, revoked_reason: D7_SENTENCE });
    expect(await readWispPromotion(w.orgId, OP_KEY)).toMatchObject({ valid: false, invalidBy: 'revoked' });
    const before = await promotionRow(w.promotionId);

    await reapStaleExecutingWispIntents();
    expect(await promotionRow(w.promotionId)).toEqual(before);
    await getTestDb().delete(deviceCommands).where(eq(deviceCommands.id, commandId));
    await reapStaleExecutingWispIntents();
    expect(await promotionRow(w.promotionId)).toEqual(before);
    expect(await readWispPromotion(w.orgId, OP_KEY)).toMatchObject({ valid: false, invalidBy: 'revoked' });
  });

  it('a server timeout on the bound command is not a late failure: nothing revoked', async () => {
    const w = await seedWorld();
    const attempt = await seedPolicyAttempt(w, w.serviceName, 'indeterminate');
    const [bound] = await getTestDb().select({ commandId: actionIntents.wispCommandId }).from(actionIntents).where(eq(actionIntents.id, attempt));
    await asSystem(() =>
      db.insert(deviceCommands).values({
        id: bound!.commandId!, deviceId: w.deviceId, type: 'restart_service', payload: { name: w.serviceName },
        status: 'failed', result: { status: 'timeout', error: 'no response', timedOutBy: 'server' },
      } as never),
    );
    await reapStaleExecutingWispIntents();
    expect((await promotionRow(w.promotionId)).revoked_at).toBeNull();
  });
});

describe('B22 through the real delivery: no answer → could not confirm, blocks, keeps the promotion', () => {
  it('deliverWispUnattended with no device answer ends indeterminate; unattended work for (org, op) is blocked; the promotion stays valid', async () => {
    const w = await seedBaseWorld();
    armActing(w.orgId);
    await seedApprover(w);
    const { frames } = await installFakeAgent(w);
    const snap = { id: await proposeAndDecide(w) };
    __setWispDeliveryTestHooks({ resultWaitMs: 500 });
    try {
      await expect(deliverWispUnattended(snap.id)).resolves.toEqual({ outcome: 'settled', delivery: 'written' });
    } finally {
      __setWispDeliveryTestHooks({});
      vi.unstubAllEnvs();
    }
    expect(frames).toHaveLength(1);
    expect(await intentState(snap.id)).toMatchObject({ status: 'failed', dispatch: 'indeterminate' });
    const blocked = await asSystem(() => readWispOperationBlocked(w.orgId, OP_KEY));
    expect(JSON.stringify(blocked)).toContain(snap.id);
    expect((await readWispPromotion(w.orgId, OP_KEY)).valid).toBe(true);
  }, 30_000);
});
