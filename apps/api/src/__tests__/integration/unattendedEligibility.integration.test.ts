/**
 * #12956 W03b Task 4 (B11, B13, B16–B18; plan D3, D9; wave map C11) — the
 * unattended eligibility function on a live database.
 *
 * Each case starts from one eligible target (`wispUnattendedFixtures.seedWorld`)
 * and breaks exactly one property, then reads the reason the evaluation gives.
 * The evaluation runs as its callers run it: inside one system transaction,
 * on that transaction's connection, the intent as stored.
 *
 * Per-test fixtures (`./setup` truncates the tenant tables before each test).
 */
import './setup';
import { getTestDb } from './setup';

import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { sql } from 'drizzle-orm';
import { db } from '../../db';
import { readLiveAssessmentAutonomy } from '../../services/wisp/assessmentAutonomy';
import { __setWispEligibilityTestHooks, readWispDeviceRepeat } from '../../services/wisp/unattendedEligibility';
import { createDevice } from './db-utils';
import {
  acknowledge,
  armActing,
  asSystem,
  claim,
  authorize,
  authorizeReserved,
  moveOutAndBack,
  seedStandingInstruction,
  endAttempt,
  evaluate,
  killEpoch,
  reasonOf,
  reserve,
  runSql,
  seedIntent,
  seedPolicyAttempt,
  repromote,
  seedRun,
  seedWorld,
  setDevice,
  setKill,
  withTriggersOff,
  type UnattendedWorld,
} from './wispUnattendedFixtures';

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  __setWispEligibilityTestHooks({});
  await setKill(false);
});

async function world(opts: Parameters<typeof seedWorld>[0] = {}): Promise<UnattendedWorld> {
  const w = await seedWorld(opts);
  armActing(w.orgId);
  return w;
}

/** A new proposal under the world's run (or `runId`) for `serviceName`, optionally overriding columns or arguments. */
function proposal(w: UnattendedWorld, serviceName: string, over: Parameters<typeof seedIntent>[2] = {}, args?: Record<string, unknown>, runId = w.runId) {
  return seedIntent({ ...w, runId }, serviceName, over, args);
}

async function lastCheckCtx(w: UnattendedWorld, ownReservationId: string | null = null) {
  const epoch = await killEpoch();
  return {
    killRow: { killed: false, epoch },
    decisionKillEpoch: epoch,
    decisionPromotionId: w.promotionId,
    ownReservationId,
  };
}

async function setAgentPolicy(agentId: string, patch: { actAssets?: Record<string, unknown>; enabled?: boolean; limits?: Record<string, number> }): Promise<void> {
  if (patch.actAssets) await getTestDb().execute(sql`UPDATE ai_agents SET act_assets = ${JSON.stringify(patch.actAssets)}::jsonb WHERE id = ${agentId}`);
  if (patch.enabled !== undefined) await getTestDb().execute(sql`UPDATE ai_agents SET enabled = ${patch.enabled} WHERE id = ${agentId}`);
  if (patch.limits) await getTestDb().execute(sql`UPDATE ai_agents SET limits = ${JSON.stringify(patch.limits)}::jsonb WHERE id = ${agentId}`);
}

/** A person-approved Wisp restart on the device that failed after its command was sent (adverse under W02). */
async function seedPersonFailure(w: UnattendedWorld, serviceName: string): Promise<string> {
  const runId = await seedRun(w);
  const id = await proposal(w, serviceName, {
    status: 'executing',
    decidedByUserId: w.userId,
    assessmentAutonomy: 'ask',
    assessmentAutonomyReason: 'grant_live:ask',
    executionStartedAt: sql`now() - interval '3 hours'` as unknown as Date,
  }, undefined, runId);
  await endAttempt(id, 'dispatched', 'failed');
  return id;
}

describe('the eligible target', () => {
  it('passes, and the consent carries what the decision and the claim bind', async () => {
    const w = await world();
    const result = await evaluate(w.intentId);
    expect(result).toMatchObject({
      ok: true,
      consent: {
        orgId: w.orgId,
        deviceId: w.deviceId,
        runId: w.runId,
        agentId: w.agentId,
        grantId: w.grantId,
        grantRevisionId: w.revisionId,
        promotionId: w.promotionId,
        killEpoch: await killEpoch(),
        serviceName: 'Spooler',
        dispatchName: 'Spooler',
        deviceOsType: 'windows',
        observation: { status: 'stopped' },
        exposure: { fleetUsed: 1, fleetAllowance: 1, dayUsed: 0, dayCap: 10 },
      },
    });
    if (!result.ok) throw new Error('unreachable');
    expect(result.consent.observation.ageSeconds).toBeGreaterThanOrEqual(29);
    expect(result.consent.observation.ageSeconds).toBeLessThanOrEqual(35);
    expect(typeof result.consent.observation.checkedAt).toBe('string');
  });

  it('refuses outside a system transaction (it opens no context of its own)', async () => {
    const w = await world();
    const { evaluateWispUnattended } = await import('../../services/wisp/unattendedEligibility');
    const { loadIntent } = await import('./wispUnattendedFixtures');
    const intent = await loadIntent(w.intentId);
    await expect(evaluateWispUnattended(intent, 'decision', {})).rejects.toThrow(/system/);
  });
});

describe('B11: one availability predicate, keyed on the target org', () => {
  it('org removed from the setting: the decision and the last check refuse org_not_listed', async () => {
    const w = await world();
    vi.stubEnv('BREEZE_WISP_ACT_ORG_IDS', randomUUID());
    expect(await reasonOf(w.intentId, 'decision')).toBe('availability:org_not_listed');
    expect(await reasonOf(w.intentId, 'last_check', await lastCheckCtx(w))).toBe('availability:org_not_listed');
  });

  it.each([
    'IS_HOSTED',
    'BREEZE_AI_AGENTS_ENABLED',
    'BREEZE_WISP_ENABLED',
    'BREEZE_WISP_EVIDENCE_ENABLED',
    'BREEZE_WISP_ASSESSMENT_ACT_ENABLED',
    'BREEZE_AI_AGENTS_POLICY_DECIDE_ENABLED',
  ])('%s off → availability:off at the decision and the last check', async (flag) => {
    const w = await world();
    vi.stubEnv(flag, 'false');
    expect(await reasonOf(w.intentId, 'decision')).toBe('availability:off');
    expect(await reasonOf(w.intentId, 'last_check', await lastCheckCtx(w))).toBe('availability:off');
  });
});

describe('B13: pilot shape, literal names, policy', () => {
  it('tier: a proposal not recorded at tier 3 → shape:tier', async () => {
    const w = await world();
    expect(await reasonOf(await proposal(w, 'Spooler', { riskTier: 2 }))).toBe('shape:tier');
  });

  it('not supervised: a four-eyes proposal → shape:not_supervised', async () => {
    const w = await world();
    expect(await reasonOf(await proposal(w, 'Spooler', { approvalScope: 'four_eyes' }))).toBe('shape:not_supervised');
  });

  it('two devices → shape:device_count', async () => {
    const w = await world();
    const other = await createDevice({ orgId: w.orgId, siteId: w.siteId });
    const id = await proposal(w, 'Spooler', {}, { action: 'restart', serviceName: 'Spooler', deviceId: [w.deviceId, other.id] });
    expect(await reasonOf(id)).toBe('shape:device_count');
  });

  it('scope device differs from the argument → shape:scope_mismatch', async () => {
    const w = await world();
    const other = await createDevice({ orgId: w.orgId, siteId: w.siteId });
    const id = await proposal(w, 'Spooler', {}, { action: 'restart', serviceName: 'Spooler', deviceId: other.id });
    expect(await reasonOf(id)).toBe('shape:scope_mismatch');
  });

  it('a wildcard name → shape:service_name', async () => {
    const w = await world({ partnerNames: ['Spool*'], orgNames: ['Spool*'] });
    expect(await reasonOf(await proposal(w, 'Spool*'))).toBe('shape:service_name');
  });

  it("the agent's own service, in any case → shape:agent_service", async () => {
    const w = await world();
    expect(await reasonOf(await proposal(w, 'BreezeAgent'))).toBe('shape:agent_service');
  });

  it('a macOS device → shape:macos', async () => {
    const w = await world({ os: 'macos', serviceName: 'com.example.daemon' });
    expect(await reasonOf(w.intentId)).toBe('shape:macos');
  });

  it('partner policy off → policy:not_allowed', async () => {
    const w = await world();
    await setAgentPolicy(w.agentId, { actAssets: { wispActAllowed: false, wispRestartServiceNames: ['Spooler'] } });
    expect(await reasonOf(w.intentId)).toBe('policy:not_allowed');
  });

  it('org policy off → policy:not_allowed', async () => {
    const w = await world();
    await setAgentPolicy(w.orgAgentId, { actAssets: { wispActAllowed: false, wispRestartServiceNames: ['Spooler'] } });
    expect(await reasonOf(w.intentId)).toBe('policy:not_allowed');
  });

  it('the name in only one of the two lists → policy:service_not_listed (both ways)', async () => {
    const a = await world({ partnerNames: ['Spooler'], orgNames: ['W32Time'] });
    expect(await reasonOf(a.intentId)).toBe('policy:service_not_listed');
    const b = await world({ partnerNames: ['W32Time'], orgNames: ['Spooler'] });
    expect(await reasonOf(b.intentId)).toBe('policy:service_not_listed');
  });

  it('Windows: names match case-insensitively → eligible', async () => {
    const w = await world({ partnerNames: ['spooler'], orgNames: ['SPOOLER'] });
    expect(await reasonOf(w.intentId)).toBe('ok');
  });

  it('Linux: nginx matches nginx.service; Nginx does not match nginx', async () => {
    const a = await world({ os: 'linux', serviceName: 'nginx', partnerNames: ['nginx.service'], orgNames: ['nginx'] });
    expect(await reasonOf(a.intentId)).toBe('ok');
    const b = await world({ os: 'linux', serviceName: 'nginx', partnerNames: ['Nginx'], orgNames: ['nginx'] });
    expect(await reasonOf(b.intentId)).toBe('policy:service_not_listed');
  });

  it("partner switch off before the grants are paused → partner:wisp_off (read from the partner's row)", async () => {
    const w = await world();
    await getTestDb().execute(sql`INSERT INTO wisp_partner_nudge_settings (partner_id, enabled) VALUES (${w.partnerId}, false)`);
    const [grant] = (await getTestDb().execute(sql`SELECT status FROM wisp_grants WHERE id = ${w.grantId}`)) as unknown as Array<{ status: string }>;
    expect(grant?.status).toBe('active');
    expect(await reasonOf(w.intentId)).toBe('partner:wisp_off');
  });

  it('agent disabled (the org row) → agent:disabled', async () => {
    const w = await world();
    await setAgentPolicy(w.orgAgentId, { enabled: false });
    expect(await reasonOf(w.intentId)).toBe('agent:disabled');
  });

  it("a proposal whose origin is not the run's agent → agent:changed", async () => {
    const w = await world();
    expect(await reasonOf(await proposal(w, 'Spooler', { originPrincipalId: w.orgAgentId }))).toBe('agent:changed');
  });
});

describe('B17: one attempt per device per 24 h', () => {
  it('after a post-claim definite refusal (not sent): a second service is allowed', async () => {
    const w = await world();
    await seedPolicyAttempt(w, 'W32Time', 'not_dispatched', 'failed');
    expect(await reasonOf(w.intentId)).toBe('ok');
  });

  it('after a dispatched attempt: refused', async () => {
    const w = await world();
    await seedPolicyAttempt(w, 'W32Time', 'dispatched', 'completed');
    expect(await reasonOf(w.intentId)).toBe('device:repeat_24h');
  });
});

describe('B18: run states', () => {
  it.each(['awaiting_approval', 'completed'])('a run %s → admitted', async (status) => {
    const w = await world();
    const runId = await seedRun(w, { status });
    expect(await reasonOf(await proposal(w, 'Spooler', {}, undefined, runId))).toBe('ok');
  });

  it('a cancelled run → run:stopped', async () => {
    const w = await world();
    const runId = await seedRun(w, { status: 'cancelled' });
    expect(await reasonOf(await proposal(w, 'Spooler', {}, undefined, runId))).toBe('run:stopped');
  });

  it('a run that is not an assessment → run:not_assessment; admitted in act → run:not_shadow', async () => {
    const w = await world();
    const plain = await seedRun(w, { profile: 'full' });
    expect(await reasonOf(await proposal(w, 'Spooler', {}, undefined, plain))).toBe('run:not_assessment');
    const act = await seedRun(w, { modeAtStart: 'act' });
    expect(await reasonOf(await proposal(w, 'Spooler', {}, undefined, act))).toBe('run:not_shadow');
  });
});

describe('kill, grant, promotion, blocked', () => {
  it('kill engaged → kill:engaged', async () => {
    const w = await world();
    await setKill(true);
    expect(await reasonOf(w.intentId)).toBe('kill:engaged');
  });

  it('grant paused → grant:paused', async () => {
    const w = await world();
    await getTestDb().execute(sql`UPDATE wisp_grants SET status = 'paused', paused_reason = 'user_paused' WHERE id = ${w.grantId}`);
    expect(await reasonOf(w.intentId)).toBe('grant:paused');
  });

  it('grant expired by the database clock → grant:ended', async () => {
    const w = await world();
    await withTriggersOffUpdate(sql`UPDATE wisp_grants SET expires_at = clock_timestamp() - interval '1 minute' WHERE id = ${w.grantId}`);
    expect(await reasonOf(w.intentId)).toBe('grant:ended');
  });

  it("a newer revision than the run's → grant:revision_changed", async () => {
    const w = await world();
    await asSystem(async () => {
      const rows = (await db.execute(sql`
        INSERT INTO wisp_grant_revisions (grant_id, partner_id, revision, ceiling_snapshot, factor_proof)
        SELECT grant_id, partner_id, 2, ceiling_snapshot, factor_proof FROM wisp_grant_revisions WHERE id = ${w.revisionId}
        RETURNING id`)) as unknown as Array<{ id: string }>;
      await runSql(sql`UPDATE wisp_grants SET current_revision_id = ${rows[0]!.id} WHERE id = ${w.grantId}`);
    });
    expect(await reasonOf(w.intentId)).toBe('grant:revision_changed');
  });

  it('live level lowered to ask → grant:level at the decision, not at a sample', async () => {
    const w = await world();
    await asSystem(() => runSql(sql`UPDATE wisp_grants SET assessment_autonomy = 'ask' WHERE id = ${w.grantId}`));
    expect(await reasonOf(w.intentId, 'decision')).toBe('grant:level');
    expect(await reasonOf(w.intentId, 'sample')).toBe('ok');
  });

  it('a proposal recorded below act_within_policy → level:recorded', async () => {
    const w = await world();
    const id = await proposal(w, 'Spooler', { assessmentAutonomy: 'ask', assessmentAutonomyReason: 'grant_live:ask' });
    expect(await reasonOf(id, 'sample')).toBe('level:recorded');
  });

  it('no promotion → promotion:none; a late-failure revocation → promotion:revoked', async () => {
    const w = await world();
    await asSystem(() => runSql(sql`
      UPDATE wisp_operation_promotions
         SET revoked_at = clock_timestamp(), revoked_via = 'late_failure',
             revoked_reason = 'A restart Wisp could not confirm later turned out to have failed.'
       WHERE id = ${w.promotionId}`));
    expect(await reasonOf(w.intentId)).toBe('promotion:revoked');
    await withTriggersOff([sql`DELETE FROM wisp_operation_promotions WHERE org_id = ${w.orgId}`]);
    expect(await reasonOf(w.intentId)).toBe('promotion:none');
  });

  it('blocked by an unacknowledged adverse attempt; unblocked after acknowledgement', async () => {
    const w = await world();
    const failed = await seedPersonFailure(w, 'W32Time');
    // A promotion after the failure, so the promotion term passes and the block is what refuses.
    const promotionId = await repromote(w);
    expect(await reasonOf(w.intentId)).toBe('blocked');
    await acknowledge(w, failed);
    const result = await evaluate(w.intentId);
    expect(result).toMatchObject({ ok: true, consent: { promotionId } });
  });

  it('blocked by a policy attempt that could not be confirmed; unblocked after acknowledgement', async () => {
    const w = await world();
    const other = await createDevice({ orgId: w.orgId, siteId: w.siteId });
    await setDevice(other.id, { status: 'online' });
    const runId = await seedRun(w);
    const id = await seedIntent({ ...w, runId, deviceId: other.id }, 'Spooler');
    await authorize(id);
    await claim(id);
    await endAttempt(id, 'indeterminate', 'failed');
    expect(await reasonOf(w.intentId)).toBe('blocked');
    await acknowledge(w, id);
    expect(await reasonOf(w.intentId)).toBe('ok');
  });
});

describe('D9: exposure and one attempt per run', () => {
  it('fleet allowance rounds down to zero → cap:fleet_too_small', async () => {
    const w = await world({ limits: { maxFleetPercentPerDay: 50 } });
    expect(await reasonOf(w.intentId)).toBe('cap:fleet_too_small');
  });

  it('another device already exposed today (any lane) → cap:fleet', async () => {
    const w = await world();
    await reserve(w, { runId: w.runId, deviceId: randomUUID(), source: 'act' });
    expect(await reasonOf(w.intentId)).toBe('cap:fleet');
  });

  it("this agent's policy decisions at the day cap → cap:day", async () => {
    const w = await world({ limits: { maxPolicyDecisionsPerDay: 1 } });
    await reserve(w, { runId: await seedRun(w), deviceId: w.deviceId, intentId: null });
    expect(await reasonOf(w.intentId)).toBe('cap:day');
  });

  it("the run's slot already used (a null-intent row counts) → run:slot_used; its own row does not", async () => {
    const w = await world();
    const own = await reserve(w, { runId: w.runId, deviceId: w.deviceId, intentId: w.intentId });
    expect(await reasonOf(w.intentId)).toBe('ok');
    await getTestDb().execute(sql`DELETE FROM ai_unattended_exposure WHERE id = ${own}`);
    await reserve(w, { runId: w.runId, deviceId: w.deviceId, intentId: null });
    expect(await reasonOf(w.intentId)).toBe('run:slot_used');
  });
});

describe('the last check', () => {
  it('kill engaged on the locked row → kill:engaged; another epoch → kill:epoch_changed', async () => {
    const w = await world();
    const ctx = await lastCheckCtx(w);
    expect(await reasonOf(w.intentId, 'last_check', { ...ctx, killRow: { killed: true, epoch: ctx.decisionKillEpoch } })).toBe('kill:engaged');
    expect(await reasonOf(w.intentId, 'last_check', { ...ctx, killRow: { killed: false, epoch: BigInt(ctx.decisionKillEpoch) + 1n } })).toBe('kill:epoch_changed');
  });

  it('another promotion than the decision saw → promotion:changed', async () => {
    const w = await world();
    const ctx = await lastCheckCtx(w);
    expect(await reasonOf(w.intentId, 'last_check', ctx)).toBe('ok');
    expect(await reasonOf(w.intentId, 'last_check', { ...ctx, decisionPromotionId: randomUUID() })).toBe('promotion:changed');
  });

  it('recounts without exactly its own reservation; an extra null-intent row of the run still counts', async () => {
    const w = await world({ limits: { maxPolicyDecisionsPerDay: 1 } });
    const own = await reserve(w, { runId: w.runId, deviceId: w.deviceId, intentId: w.intentId });
    expect(await reasonOf(w.intentId, 'last_check', await lastCheckCtx(w, own))).toBe('ok');
    await reserve(w, { runId: w.runId, deviceId: w.deviceId, intentId: null });
    expect(await reasonOf(w.intentId, 'last_check', await lastCheckCtx(w, own))).toBe('cap:day');
  });
});

describe('faults', () => {
  it('a read that throws propagates; nothing becomes a refusal', async () => {
    const w = await world();
    await getTestDb().execute(sql`UPDATE ai_agents SET act_assets = '{"wispRestartServiceNames": 5}'::jsonb WHERE id = ${w.orgAgentId}`);
    await expect(evaluate(w.intentId)).rejects.toThrow();
  });

  it('device offline → device:offline', async () => {
    const w = await world();
    await setDevice(w.deviceId, { status: 'offline' });
    expect(await reasonOf(w.intentId)).toBe('device:offline');
  });
});

describe('B13 / C11 term 6: one snapshot of both policy layers', () => {
  it('the partner withdraws and the org opts in while the evaluation runs: refused (the two never allowed together)', async () => {
    const w = await world();
    // Before: the partner allows, the org does not.
    await setAgentPolicy(w.orgAgentId, { actAssets: { wispActAllowed: false, wispRestartServiceNames: ['Spooler'] } });
    let ran = false;
    __setWispEligibilityTestHooks({
      afterPolicyRead: async () => {
        ran = true;
        // Committed on another connection: the partner withdraws, then the org opts in.
        await setAgentPolicy(w.agentId, { actAssets: { wispActAllowed: false, wispRestartServiceNames: ['Spooler'] } });
        await setAgentPolicy(w.orgAgentId, { actAssets: { wispActAllowed: true, wispRestartServiceNames: ['Spooler'] } });
      },
    });
    expect(await reasonOf(w.intentId)).toBe('policy:not_allowed');
    expect(ran).toBe(true);
  });
});

describe('C11 term 8: standing instructions on the device', () => {
  it('an unconfirmed instruction → standing:warn (the card stays with the person)', async () => {
    const w = await world();
    await seedStandingInstruction(w, 'unconfirmed');
    expect(await reasonOf(w.intentId)).toBe('standing:warn');
  });

  it('a confirmed instruction → standing:refuse', async () => {
    const w = await world();
    await seedStandingInstruction(w, 'confirmed');
    expect(await reasonOf(w.intentId)).toBe('standing:refuse');
  });
});

describe('B17 across a device move: the attempt keeps its device through its reservation', () => {
  it('a policy attempt claimed before a move that tombstoned its scope still counts once it ends', async () => {
    const w = await world();
    const runId = await seedRun(w);
    const id = await proposal(w, 'W32Time', {}, undefined, runId);
    const reservationId = await reserve(w, { runId, deviceId: w.deviceId, intentId: id });
    await authorizeReserved(id, reservationId);
    await claim(id);
    expect(await moveOutAndBack(w)).toBeGreaterThan(1);
    const [moved] = (await getTestDb().execute(sql`SELECT scope_device_id FROM action_intents WHERE id = ${id}`)) as unknown as Array<{ scope_device_id: string | null }>;
    expect(moved?.scope_device_id).toBeNull();
    await endAttempt(id, 'dispatched', 'completed');
    expect(await asSystem(() => readWispDeviceRepeat({ deviceId: w.deviceId, excludeIntentId: w.intentId }))).toBe(true);
  });

  it('the same attempt definitely not sent does not count', async () => {
    const w = await world();
    const runId = await seedRun(w);
    const id = await proposal(w, 'W32Time', {}, undefined, runId);
    const reservationId = await reserve(w, { runId, deviceId: w.deviceId, intentId: id });
    await authorizeReserved(id, reservationId);
    await claim(id);
    await moveOutAndBack(w);
    await endAttempt(id, 'not_dispatched', 'failed');
    expect(await asSystem(() => readWispDeviceRepeat({ deviceId: w.deviceId, excludeIntentId: w.intentId }))).toBe(false);
  });
});

describe('grant expiry is judged by the database clock (B3, C11)', () => {
  /** This process's clock moved `ms` from the real one (the database's is untouched). */
  function skewAppClock(ms: number): void {
    const real = Date.now.bind(Date);
    vi.spyOn(Date, 'now').mockImplementation(() => real() + ms);
  }

  it('app clock 60 s ahead, a grant with 30 s left by database time: eligible, and the live level is still the grant\'s', async () => {
    const w = await world();
    await withTriggersOffUpdate(sql`UPDATE wisp_grants SET expires_at = clock_timestamp() + interval '30 seconds' WHERE id = ${w.grantId}`);
    skewAppClock(60_000);
    expect(await reasonOf(w.intentId)).toBe('ok');
    expect(await readLiveAssessmentAutonomy(w.grantId)).toBe('act_within_policy');
  });

  it('app clock 60 s behind, a grant expired 30 s ago by database time: grant:ended, and the live level reads record_only', async () => {
    const w = await world();
    await withTriggersOffUpdate(sql`UPDATE wisp_grants SET expires_at = clock_timestamp() - interval '30 seconds' WHERE id = ${w.grantId}`);
    skewAppClock(-60_000);
    expect(await reasonOf(w.intentId)).toBe('grant:ended');
    expect(await readLiveAssessmentAutonomy(w.grantId)).toBe('record_only');
  });
});

async function withTriggersOffUpdate(statement: ReturnType<typeof sql>): Promise<void> {
  await getTestDb().transaction(async (tx) => {
    await tx.execute(sql`SET LOCAL session_replication_role = replica`);
    await tx.execute(statement);
  });
}
