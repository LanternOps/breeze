/**
 * #12956 W03b Task 4 (B14, B15; plan D8; wave map C11 term 11) — retries of
 * one effect need W03a's full per-attempt credit, at least 24 h old, and,
 * after a change of owner, a person-approved credited attempt in the current
 * ownership epoch. On a live database.
 *
 * The current proposal is the fixture's pending restart of `Spooler`; each
 * case seeds an earlier attempt of the same effect on the same device the way
 * the writers leave it (claim, terminal transition with its disposition, a
 * graded watch, the verdict, the proof), then reads the history.
 *
 * Per-test fixtures (`./setup` truncates the tenant tables before each test).
 */
import './setup';
import { getTestDb } from './setup';

import { afterEach, describe, expect, it, vi } from 'vitest';
import { sql, type SQL } from 'drizzle-orm';
import { db } from '../../db';
import { aiAgentFixWatches, deviceCommands } from '../../db/schema';
import type { AiAgentFixWatchState } from '../../db/schema/aiAgentFixWatches';
import { moveDeviceOrgInTransaction } from '../../services/deviceOrgMove/moveDeviceOrgInTransaction';
import { wispEffectIdentity, wispServiceNameRule } from '../../services/wisp/effectIdentity';
import { readWispEffectHistory } from '../../services/wisp/effectHistory';
import { createOrganization, createSite } from './db-utils';
import {
  acknowledge,
  armActing,
  asSystem,
  authorize,
  backdateCurrentEpoch,
  claim,
  endAttempt,
  moveOutAndBack,
  reasonOf,
  runSql,
  seedIntent,
  repromote,
  seedRun,
  seedWorld,
  setKill,
  withTriggersOff,
  type UnattendedWorld,
} from './wispUnattendedFixtures';

afterEach(async () => {
  vi.unstubAllEnvs();
  await setKill(false);
});

type Anchor = 'claim' | 'rec' | 'due';
interface Attempt {
  intentId: string;
  runId: string;
  watchId: string | null;
}

/** The history of the fixture's current proposal, read on one system transaction. */
function history(w: UnattendedWorld): Promise<string> {
  const keys = wispEffectIdentity('manage_services', { action: 'restart', serviceName: w.serviceName, deviceId: w.deviceId }, wispServiceNameRule(w.os));
  if (!keys.ok) throw new Error('unkeyable');
  return asSystem(async () => {
    const result = await readWispEffectHistory({
      orgId: w.orgId,
      deviceId: w.deviceId,
      effectKey: keys.effectKey,
      serviceName: w.serviceName,
      rule: wispServiceNameRule(w.os),
      excludeIntentId: w.intentId,
    });
    return result.ok ? 'ok' : result.reason;
  });
}

/** An earlier attempt of the effect, claimed `claimedAgo` ago (default three hours; `executing`); person-approved unless `policy`. */
async function seedClaimed(w: UnattendedWorld, opts: { policy?: boolean; legacy?: boolean; claimedAgo?: string; serviceName?: string } = {}): Promise<Attempt> {
  const runId = await seedRun(w);
  if (opts.policy) {
    const intentId = await seedIntent({ ...w, runId }, w.serviceName);
    await authorize(intentId);
    await claim(intentId);
    return { intentId, runId, watchId: null };
  }
  const intentId = await seedIntent({ ...w, runId }, opts.serviceName ?? w.serviceName, {
    status: 'executing',
    decidedByUserId: w.userId,
    assessmentAutonomy: 'ask',
    assessmentAutonomyReason: 'grant_live:ask',
    executionStartedAt: sql`now() - CAST(${opts.claimedAgo ?? '3 hours'} AS interval)` as unknown as Date,
    ...(opts.legacy ? { wispOpKey: null, wispEffectKey: null } : {}),
  });
  return { intentId, runId, watchId: null };
}

async function terminalize(a: Attempt, to: 'completed' | 'failed', dispatch: 'dispatched' | 'indeterminate' | null): Promise<void> {
  expect(await asSystem(() => runSql(sql`
    UPDATE action_intents
       SET status = ${to}, executed_at = now(), wisp_dispatch = ${dispatch},
           error_code = ${to === 'failed' ? 'tool_returned_error' : null}
     WHERE id = ${a.intentId}`))).toBe(1);
}

/** The watch the release opened, graded to `state`: recovery two hours ago, due one hour ago (or the given times). */
async function seedGradedWatch(
  w: UnattendedWorld,
  a: Attempt,
  state: AiAgentFixWatchState,
  at: { recoveryAgo?: string; dueAgo?: string } = {},
): Promise<void> {
  const [watch] = await asSystem(() =>
    db.insert(aiAgentFixWatches).values({
      orgId: w.orgId, partnerId: w.partnerId, agentId: w.agentId, runId: a.runId, deviceId: w.deviceId,
      state, sourceKind: 'intent', intentId: a.intentId, opKeys: ['manage_services:restart'],
      recoveryObservedAt: sql`now() - CAST(${at.recoveryAgo ?? '2 hours'} AS interval)` as unknown as Date,
      dueAt: sql`now() - CAST(${at.dueAgo ?? '1 hour'} AS interval)` as unknown as Date,
    }).returning({ id: aiAgentFixWatches.id }));
  a.watchId = watch!.id;
}

async function stampVerdict(a: Attempt, verdict: 'held' | 'did_not_hold' | 'unknown'): Promise<void> {
  expect(await asSystem(() => runSql(sql`UPDATE action_intents SET wisp_verification = ${verdict} WHERE id = ${a.intentId}`))).toBe(1);
}

function anchorSql(a: Attempt, anchor: Anchor): SQL {
  switch (anchor) {
    case 'claim':
      return sql`(SELECT execution_started_at FROM action_intents WHERE id = ${a.intentId})`;
    case 'rec':
      return sql`(SELECT recovery_observed_at FROM ai_agent_fix_watches WHERE id = ${a.watchId})`;
    case 'due':
      return sql`(SELECT due_at FROM ai_agent_fix_watches WHERE id = ${a.watchId})`;
  }
}

async function windowRow(w: UnattendedWorld, a: Attempt, status: 'running' | 'stopped', anchor: Anchor, offsetSec: number): Promise<void> {
  await getTestDb().execute(sql`
    INSERT INTO service_process_check_results
      (org_id, device_id, watch_type, name, status, auto_restart_attempted, auto_restart_succeeded, "timestamp")
    VALUES (
      ${w.orgId}, ${w.deviceId}, 'service'::monitoring_watch_type, ${w.serviceName}, ${status}::check_result_status, false, null,
      CAST((${anchorSql(a, anchor)}) + make_interval(secs => ${offsetSec}::double precision) AS timestamp))`);
}

/** The proof read as W03a records it: reserve with the current ownership epoch, a get_service command, its id. */
async function prove(w: UnattendedWorld, a: Attempt): Promise<void> {
  expect(await asSystem(() => runSql(sql`
    UPDATE ai_agent_fix_watches
       SET wisp_proof_reserved_at = clock_timestamp(),
           wisp_proof_ownership_epoch = (SELECT ownership_epoch FROM devices WHERE id = ${w.deviceId})
     WHERE id = ${a.watchId} AND wisp_proof_reserved_at IS NULL`))).toBe(1);
  const [cmd] = await asSystem(() =>
    db.insert(deviceCommands)
      .values({ deviceId: w.deviceId, type: 'get_service', payload: { name: w.serviceName }, status: 'completed' } as never)
      .returning({ id: deviceCommands.id }));
  expect(await asSystem(() => runSql(sql`UPDATE ai_agent_fix_watches SET wisp_proof_command_id = ${cmd!.id} WHERE id = ${a.watchId}`))).toBe(1);
}

/** Sets the verdict time to `clock_timestamp() - age` and the status time far older (test-only, triggers off). */
async function verdictAged(a: Attempt, age: string): Promise<void> {
  await withTriggersOff([sql`
    UPDATE action_intents
       SET wisp_verified_at = clock_timestamp() - CAST(${age} AS interval),
           status_changed_at = clock_timestamp() - interval '10 days'
     WHERE id = ${a.intentId}`]);
}

/** A held, proven restart of the effect (clean window by default), its verdict aged `age`. */
async function seedHeld(
  w: UnattendedWorld,
  opts: { policy?: boolean; dirty?: boolean; age?: string } = {},
): Promise<Attempt> {
  const a = await seedClaimed(w, { policy: opts.policy });
  await terminalize(a, 'completed', 'dispatched');
  await seedGradedWatch(w, a, 'held_qualified');
  await windowRow(w, a, 'stopped', 'claim', -300);
  await windowRow(w, a, 'running', 'rec', 0);
  if (opts.dirty) await windowRow(w, a, 'stopped', 'rec', 600);
  await windowRow(w, a, 'running', 'due', -300);
  await stampVerdict(a, 'held');
  await prove(w, a);
  await verdictAged(a, opts.age ?? '25 hours');
  return a;
}

async function world(): Promise<UnattendedWorld> {
  const w = await seedWorld();
  armActing(w.orgId);
  return w;
}

describe('B14: the newest attempt that may have been sent', () => {
  it('no earlier attempt → ok', async () => {
    const w = await world();
    expect(await history(w)).toBe('ok');
  });

  it('held, proven and clean, verdict 25 h old → ok (and the whole evaluation passes)', async () => {
    const w = await world();
    await seedHeld(w);
    expect(await history(w)).toBe('ok');
    expect(await reasonOf(w.intentId)).toBe('ok');
  });

  it('held with a proof but a stopped reading inside the hold window → history:unresolved', async () => {
    const w = await world();
    await seedHeld(w, { dirty: true });
    expect(await history(w)).toBe('history:unresolved');
    expect(await reasonOf(w.intentId)).toBe('history:unresolved');
  });

  it('held without a proof → history:unresolved', async () => {
    const w = await world();
    const a = await seedClaimed(w);
    await terminalize(a, 'completed', 'dispatched');
    await seedGradedWatch(w, a, 'held_qualified');
    await stampVerdict(a, 'held');
    await verdictAged(a, '25 hours');
    expect(await history(w)).toBe('history:unresolved');
  });

  it('verdict 23 h 59 m old → history:too_recent; 24 h 00 m → ok (the status time far older in both)', async () => {
    const w = await world();
    const a = await seedHeld(w, { age: '23 hours 59 minutes' });
    expect(await history(w)).toBe('history:too_recent');
    await verdictAged(a, '24 hours');
    expect(await history(w)).toBe('ok');
  });

  it('an unknown verdict → history:unresolved', async () => {
    const w = await world();
    const a = await seedClaimed(w);
    await terminalize(a, 'completed', 'dispatched');
    await seedGradedWatch(w, a, 'inconclusive');
    await stampVerdict(a, 'unknown');
    expect(await history(w)).toBe('history:unresolved');
  });

  it('a live attempt (claimed, not ended) → history:pending', async () => {
    const w = await world();
    await seedClaimed(w);
    expect(await history(w)).toBe('history:pending');
  });

  it('a completed attempt still being watched (no verdict) → history:pending', async () => {
    const w = await world();
    const a = await seedClaimed(w);
    await terminalize(a, 'completed', 'dispatched');
    expect(await history(w)).toBe('history:pending');
  });

  it('a policy attempt that could not be confirmed (indeterminate, acknowledged) → no verdict: history:pending (D8)', async () => {
    const w = await world();
    const a = await seedClaimed(w, { policy: true });
    await endAttempt(a.intentId, 'indeterminate', 'failed');
    await acknowledge(w, a.intentId);
    expect(await history(w)).toBe('history:pending');
  });

  it('a legacy (unkeyed) attempt of the effect that never resolved is found by its stored arguments → refused', async () => {
    const w = await world();
    const a = await seedClaimed(w, { legacy: true });
    await terminalize(a, 'failed', null);
    expect(await history(w)).toBe('history:pending');
    // A legacy attempt of another service is not this effect.
    await withTriggersOff([sql`DELETE FROM action_intents WHERE id = ${a.intentId}`]);
    const other = await seedIntent({ ...w, runId: await seedRun(w) }, 'W32Time', {
      status: 'executing', decidedByUserId: w.userId, assessmentAutonomy: 'ask', assessmentAutonomyReason: 'grant_live:ask',
      executionStartedAt: sql`now() - interval '3 hours'` as unknown as Date, wispOpKey: null, wispEffectKey: null,
    });
    await terminalize({ intentId: other, runId: '', watchId: null }, 'failed', null);
    expect(await history(w)).toBe('ok');
  });

  it('a legacy attempt whose stored name differs only in case, outside ASCII, is found (Windows names compare case-insensitively)', async () => {
    const w = await seedWorld({ serviceName: 'svc\u03bf\u03c2' });
    armActing(w.orgId);
    expect(w.os).toBe('windows');
    const a = await seedClaimed(w, { legacy: true, serviceName: 'SVC\u039f\u03a3' });
    await terminalize(a, 'failed', null);
    expect(await history(w)).toBe('history:pending');
  });

  it('a later not-sent attempt does not clear an earlier unresolved one', async () => {
    const w = await world();
    const a = await seedClaimed(w);
    await terminalize(a, 'completed', 'dispatched');
    await seedGradedWatch(w, a, 'inconclusive');
    await stampVerdict(a, 'unknown');
    const later = await seedClaimed(w, { policy: true });
    await endAttempt(later.intentId, 'not_dispatched', 'failed');
    expect(await history(w)).toBe('history:unresolved');
  });
});

describe('B15: after a change of owner', () => {
  it('a device moved out and back: refused until a PERSON-approved credited restart at the new epoch; a policy-approved one does not reopen it', async () => {
    const w = await world();
    // Credited history from before the move.
    await seedHeld(w);
    expect(await history(w)).toBe('ok');

    const away = await createOrganization({ partnerId: w.partnerId });
    const awaySite = await createSite({ orgId: away.id });
    const move = (sourceOrgId: string, targetOrgId: string, targetSiteId: string) =>
      asSystem(() => db.transaction((tx) => moveDeviceOrgInTransaction(tx, {
        deviceId: w.deviceId, sourceOrgId, targetOrgId, targetSiteId,
        targetOrgName: 'Target', deviceLinkGroupId: null, acceptCurrencyMismatch: false,
        actor: { userId: w.userId, allowedSiteIds: undefined }, stepUp: null, via: 'generic_move',
      })));
    await move(w.orgId, away.id, awaySite!.id);
    await move(away.id, w.orgId, w.siteId);
    await getTestDb().execute(sql`UPDATE devices SET status = 'online' WHERE id = ${w.deviceId}`);
    // The move back took place four hours ago, so the restarts seeded below
    // (claimed three hours ago) were claimed in the new epoch.
    await backdateCurrentEpoch(w.deviceId, '4 hours');
    const [moved] = (await getTestDb().execute(sql`SELECT ownership_epoch FROM devices WHERE id = ${w.deviceId}`)) as unknown as Array<{ ownership_epoch: number }>;
    expect(moved?.ownership_epoch).toBeGreaterThan(1);
    await repromote(w);

    expect(await history(w)).toBe('history:ownership_changed');
    // The move withdrew the open proposal; a fresh one after the move-back, under a fresh run.
    const fresh = await seedIntent({ ...w, runId: await seedRun(w) }, w.serviceName);
    expect(await reasonOf(fresh)).toBe('history:ownership_changed');

    // A credited restart at the new epoch approved by POLICY does not reopen it.
    await seedHeld(w, { policy: true });
    expect(await history(w)).toBe('history:ownership_changed');

    // A credited restart at the new epoch approved by a PERSON does.
    await seedHeld(w);
    expect(await history(w)).toBe('ok');
  });
});

describe('B15: the person-approved attempt itself must be in the current epoch', () => {
  it('a person-approved restart claimed before the move, proved after it, does not reopen acting', async () => {
    const w = await world();
    const a = await seedClaimed(w);
    await terminalize(a, 'completed', 'dispatched');
    await seedGradedWatch(w, a, 'held_qualified');
    await windowRow(w, a, 'stopped', 'claim', -300);
    await windowRow(w, a, 'running', 'rec', 0);
    await windowRow(w, a, 'running', 'due', -300);
    await stampVerdict(a, 'held');
    // The device leaves the org and comes back; the held watch survives, and its proof is read afterwards.
    expect(await moveOutAndBack(w)).toBeGreaterThan(1);
    await prove(w, a);
    await verdictAged(a, '25 hours');
    const [proof] = (await getTestDb().execute(sql`
      SELECT w.wisp_proof_ownership_epoch = d.ownership_epoch AS current
        FROM ai_agent_fix_watches w JOIN devices d ON d.id = ${w.deviceId}
       WHERE w.id = ${a.watchId}`)) as unknown as Array<{ current: boolean }>;
    expect(proof?.current).toBe(true);
    expect(await history(w)).toBe('history:ownership_changed');
  });
});

describe('D8: history judges every match, never a cut of candidates', () => {
  it('1,001 legacy attempts of OTHER services on the device: the first restart of this service is judged (no fault)', async () => {
    const w = await world();
    const template = await seedClaimed(w, { legacy: true, serviceName: 'W32Time' });
    await terminalize(template, 'completed', 'dispatched');
    await withTriggersOff([sql`
      INSERT INTO action_intents
      SELECT (jsonb_populate_record(a, jsonb_build_object(
                'id', gen_random_uuid(),
                'idempotency_key', 'legacy-copy-' || g::text || '-' || a.id::text,
                'correlation_id', gen_random_uuid()))).*
        FROM action_intents a CROSS JOIN generate_series(1, 1000) g
       WHERE a.id = ${template.intentId}`]);
    const [count] = (await getTestDb().execute(sql`
      SELECT count(*)::int AS n FROM action_intents
       WHERE scope_device_id = ${w.deviceId} AND wisp_effect_key IS NULL AND trigger_kind = 'wisp_assessment'`)) as unknown as Array<{ n: number }>;
    expect(count?.n).toBe(1001);
    expect(await history(w)).toBe('ok');
    expect(await reasonOf(w.intentId)).toBe('ok');
  });

  it('after a change of owner, a credited person-approved proof older than 50 uncredited ones is found', async () => {
    const w = await world();
    expect(await moveOutAndBack(w)).toBeGreaterThan(1);
    // Every attempt below was claimed in the current epoch.
    await backdateCurrentEpoch(w.deviceId, '48 hours');

    // The qualifying attempt: claimed 3 h ago, clean hold window, verdict 25 h old (the newest attempt).
    const q = await seedClaimed(w);
    await terminalize(q, 'completed', 'dispatched');
    await seedGradedWatch(w, q, 'held_qualified');
    await windowRow(w, q, 'stopped', 'claim', -300);
    await windowRow(w, q, 'running', 'rec', 0);
    await windowRow(w, q, 'running', 'due', -300);
    await stampVerdict(q, 'held');
    await prove(w, q);
    await verdictAged(q, '25 hours');

    // 50 older attempts, each held and proven in this epoch, whose verdicts are newer but whose
    // shared hold window has a stopped reading in it: none of them is credited.
    for (let i = 0; i < 50; i += 1) {
      const n = await seedClaimed(w, { claimedAgo: '30 hours' });
      await terminalize(n, 'completed', 'dispatched');
      await seedGradedWatch(w, n, 'held_qualified', { recoveryAgo: '29 hours', dueAgo: '28 hours' });
      await stampVerdict(n, 'held');
      await prove(w, n);
      await verdictAged(n, '24 hours 30 minutes');
      if (i === 0) {
        await windowRow(w, n, 'running', 'rec', 0);
        await windowRow(w, n, 'stopped', 'rec', 1800);
      }
    }
    expect(await history(w)).toBe('ok');
  });
});
