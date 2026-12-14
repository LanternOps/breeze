/**
 * #13033 — a device with an AI fix watch can be moved to another org, and its
 * org can be merged, on a live database with every constraint enforced (no
 * deferred foreign key, no disabled trigger; only the repair test seeds its
 * legacy rows with triggers off, as an earlier build left them).
 *
 * The rule: a watch belongs with the org that owns its intent, its run and its
 * evidence. A device move or an org merge never re-stamps a watch's org. A watch
 * that is still live (`pending` / `watching`) when its device leaves the org
 * ends `inconclusive` at the move (a Wisp attempt's verdict `unknown`): it can
 * no longer be graded for the org it belongs to, and the device's readings in
 * its new org never grade it.
 *
 * Lives under `src/__tests__/integration/` (the integration runner's include;
 * `./setup` truncates the tenant tables before each test).
 */
import './setup';
import { getTestDb } from './setup';

import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { sql } from 'drizzle-orm';
import { db, withDbAccessContext, withSystemDbAccessContext, type DbAccessContext } from '../../db';
import { actionIntents, aiAgentRuns, aiAgents } from '../../db/schema';
import type { NewActionIntent } from '../../db/schema/actionIntents';
import {
  checkFixWatchPhase1,
  checkFixWatchPhase2,
  createSweepFixWatchRow,
} from '../../services/aiAgents/fixWatch';
import { moveDeviceOrgInTransaction } from '../../services/deviceOrgMove/moveDeviceOrgInTransaction';
import { executeOrgMerge } from '../../services/orgMerge';
import { cascadeDeleteOrg } from '../../services/tenantCascade';
import { replayMigration } from './replayMigration';
import { createOrganization, createPartner, createSite, createUser } from './db-utils';

const OP_KEY = 'manage_services:restart';
const EFFECT_KEY = `sha256:${'c'.repeat(64)}`;
const THIS_MIGRATION = '2027-02-02-135000-fix-watch-device-move.sql';

interface World {
  partnerId: string;
  orgA: string;
  siteA: string;
  orgB: string;
  siteB: string;
  userId: string;
  agentId: string;
  deviceId: string;
}

interface Attempt {
  intentId: string;
  runId: string;
  watchId: string;
  name: string;
}

async function newDevice(orgId: string, siteId: string): Promise<string> {
  const [device] = (await getTestDb().execute(sql`
    INSERT INTO devices (org_id, site_id, agent_id, hostname, os_type, os_version, architecture, agent_version)
    VALUES (${orgId}, ${siteId}, ${`agent-${randomUUID()}`}, ${`watch-move-${randomUUID().slice(0, 8)}`}, 'windows', '1', 'amd64', '2.0.0')
    RETURNING id
  `)) as unknown as Array<{ id: string }>;
  return device!.id;
}

/** Two orgs under one partner; the device, its agent and a user start in A. */
async function seedWorld(): Promise<World> {
  const partner = await createPartner();
  const orgA = await createOrganization({ partnerId: partner.id });
  const orgB = await createOrganization({ partnerId: partner.id });
  const siteA = await createSite({ orgId: orgA.id });
  const siteB = await createSite({ orgId: orgB.id });
  const user = await createUser({ partnerId: partner.id, orgId: orgA.id, email: `watch-move-${randomUUID()}@example.com` });
  const deviceId = await newDevice(orgA.id, siteA.id);
  const [agent] = await withSystemDbAccessContext(() =>
    db
      .insert(aiAgents)
      .values({ orgId: orgA.id, partnerId: null, kind: 'triage', name: 'Wisp watch move', createdBy: user.id })
      .returning({ id: aiAgents.id }),
  );
  return {
    partnerId: partner.id,
    orgA: orgA.id,
    siteA: siteA.id,
    orgB: orgB.id,
    siteB: siteB.id,
    userId: user.id,
    agentId: agent!.id,
    deviceId,
  };
}

/**
 * A completed, dispatched Wisp restart on `deviceId` in org A, with the watch
 * the release worker opens for it (`createSweepFixWatchRow`), left `pending`.
 */
async function seedAttempt(w: World, deviceId = w.deviceId): Promise<Attempt> {
  const name = `Svc-${randomUUID().slice(0, 8)}`;
  const { intentId, runId } = await withSystemDbAccessContext(async () => {
    const [run] = await db
      .insert(aiAgentRuns)
      .values({
        agentId: w.agentId,
        orgId: w.orgA,
        triggerKind: 'alert',
        dedupeKey: `watch-move-${randomUUID()}`,
        modeAtStart: 'shadow',
        policySnapshot: { schemaVersion: 1, effective: { recipients: { userIds: [], roleIds: [] } } } as never,
      })
      .returning({ id: aiAgentRuns.id });
    const values: NewActionIntent = {
      orgId: w.orgA,
      partnerId: w.partnerId,
      requestedByUserId: null,
      requestingApiKeyId: null,
      requestingAgentRunId: run!.id,
      source: 'ai_agent',
      originPrincipalKind: 'ai_agent',
      originPrincipalId: w.agentId,
      actionName: 'manage_services',
      actionVersion: 1,
      arguments: { deviceId, action: 'restart', serviceName: name },
      argumentDigest: 'c'.repeat(64),
      targetSummary: 'Restart a service',
      impactSummary: 'The service restarts',
      reason: 'Fix watch device-move fixture',
      riskTier: 3,
      idempotencyKey: `wisp-proposal:${run!.id}:0`,
      correlationId: randomUUID(),
      expiresAt: new Date(Date.now() + 60 * 60 * 1000),
      scopeKind: 'device',
      scopeDeviceId: deviceId,
      decidedByUserId: w.userId,
      status: 'executing',
      executionStartedAt: sql`now() - interval '2 minutes'` as unknown as Date,
      triggerKind: 'wisp_assessment',
      assessmentAutonomy: 'ask',
      assessmentAutonomyReason: 'grant_live:ask',
      wispOpKey: OP_KEY,
      wispEffectKey: EFFECT_KEY,
    };
    const [row] = await db.insert(actionIntents).values(values).returning({ id: actionIntents.id });
    await db.execute(sql`UPDATE action_intents
                            SET status = 'completed', executed_at = now(), wisp_dispatch = 'dispatched'
                          WHERE id = ${row!.id}`);
    return { intentId: row!.id, runId: run!.id };
  });
  const watchId = await withSystemDbAccessContext(() =>
    createSweepFixWatchRow({
      intentId,
      orgId: w.orgA,
      runId,
      agentId: w.agentId,
      deviceId,
      subjectKind: 'service_down',
      subjectKey: name,
      opKey: OP_KEY,
    }),
  );
  expect(watchId).toBeTruthy();
  return { intentId, runId, watchId: watchId!, name };
}

/**
 * Grades the attempt `held` the way the fix-watch worker leaves it: the watch
 * `held_qualified`, the intent's verdict `held`, one `verified` evidence row in
 * org A. Written in system scope in the worker's own order (watch, verdict,
 * evidence) so the action_intents lifecycle trigger accepts the verdict.
 */
async function gradeHeld(w: World, a: Attempt): Promise<void> {
  await withSystemDbAccessContext(async () => {
    await db.execute(sql`UPDATE ai_agent_fix_watches
                            SET state = 'held_qualified', recovery_observed_at = now() - interval '2 hours',
                                due_at = now() - interval '1 hour', evaluated_at = now()
                          WHERE id = ${a.watchId}`);
    await db.execute(sql`UPDATE action_intents SET wisp_verification = 'held' WHERE id = ${a.intentId}`);
    await db.execute(sql`
      INSERT INTO ai_agent_op_evidence
        (org_id, agent_id, namespace, op_key, source_kind, source_id, metric, run_id, occurred_at)
      VALUES (${w.orgA}, ${w.agentId}, 'policy_key', ${OP_KEY}, 'watch', ${`${a.watchId}:${OP_KEY}`},
              'verified', ${a.runId}, now())`);
  });
}

/** Moves the device through the real move transaction (the route's body). */
async function moveDevice(w: World, deviceId: string, from: string, to: string, toSite: string, ctx?: DbAccessContext): Promise<void> {
  const run = () => db.transaction((tx) => moveDeviceOrgInTransaction(tx, {
    deviceId, sourceOrgId: from, targetOrgId: to, targetSiteId: toSite,
    targetOrgName: 'Target', deviceLinkGroupId: null, acceptCurrencyMismatch: false,
    actor: { userId: w.userId, allowedSiteIds: undefined }, stepUp: null, via: 'generic_move',
  }));
  if (ctx) await withDbAccessContext(ctx, run);
  else await withSystemDbAccessContext(run);
}

async function merge(w: World, loser: string, survivor: string) {
  return executeOrgMerge({
    loserOrgId: loser,
    survivorOrgId: survivor,
    partnerId: w.partnerId,
    performedBy: w.userId,
    performedByEmail: 'merge@watch-move.test',
  });
}

interface WatchRow {
  org_id: string;
  state: string;
  device_id: string;
  evaluated: boolean;
}

async function watchOf(watchId: string): Promise<WatchRow | undefined> {
  const [r] = (await getTestDb().execute(sql`
    SELECT org_id, state, device_id, evaluated_at IS NOT NULL AS evaluated
      FROM ai_agent_fix_watches WHERE id = ${watchId}`)) as unknown as WatchRow[];
  return r;
}

async function scalar<T>(query: ReturnType<typeof sql>): Promise<T> {
  const [r] = (await getTestDb().execute(query)) as unknown as Array<{ v: T }>;
  return r!.v;
}

const deviceOrg = (deviceId: string) => scalar<string>(sql`SELECT org_id AS v FROM devices WHERE id = ${deviceId}`);
const intentOrg = (intentId: string) => scalar<string>(sql`SELECT org_id AS v FROM action_intents WHERE id = ${intentId}`);
const evidenceIn = (orgId: string) =>
  scalar<number>(sql`SELECT count(*)::int AS v FROM ai_agent_op_evidence WHERE org_id = ${orgId}`);
const graduationIn = (orgId: string) =>
  scalar<number>(sql`SELECT count(*)::int AS v FROM ai_agent_graduation WHERE org_id = ${orgId}`);
const watchesIn = (orgId: string) =>
  scalar<number>(sql`SELECT count(*)::int AS v FROM ai_agent_fix_watches WHERE org_id = ${orgId}`);

/**
 * Rows of the AI fix-watch family that sit in `orgId` but point at a row in
 * another org: a watch's intent or run, an intent's run.
 */
async function crossOrgReferences(orgId: string): Promise<number> {
  return scalar<number>(sql`
    SELECT (
      (SELECT count(*) FROM ai_agent_fix_watches w JOIN action_intents i ON i.id = w.intent_id
        WHERE w.org_id = ${orgId} AND i.org_id <> w.org_id)
    + (SELECT count(*) FROM ai_agent_fix_watches w JOIN ai_agent_runs r ON r.id = w.run_id
        WHERE w.org_id = ${orgId} AND r.org_id <> w.org_id)
    + (SELECT count(*) FROM ai_agent_op_evidence e JOIN ai_agent_runs r ON r.id = e.run_id
        WHERE e.org_id = ${orgId} AND r.org_id <> e.org_id)
    )::int AS v`);
}

function orgContext(orgId: string, partnerId: string): DbAccessContext {
  return { scope: 'organization', orgId, accessibleOrgIds: [orgId], accessiblePartnerIds: [], userId: null, currentPartnerId: partnerId };
}

function partnerContext(w: World): DbAccessContext {
  return {
    scope: 'partner',
    orgId: null,
    accessibleOrgIds: [w.orgA, w.orgB],
    accessiblePartnerIds: [w.partnerId],
    userId: w.userId,
    currentPartnerId: w.partnerId,
  };
}

beforeEach(() => {
  vi.stubEnv('ORG_MERGE_FENCE_DRAIN_MS', '0');
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('device move: a graded, intent-linked watch', () => {
  it('the move commits and the watch, its intent and its evidence stay with the old org', async () => {
    const w = await seedWorld();
    const a = await seedAttempt(w);
    await gradeHeld(w, a);
    const before = { evidence: await evidenceIn(w.orgA), graduation: await graduationIn(w.orgA) };

    await moveDevice(w, w.deviceId, w.orgA, w.orgB, w.siteB);

    expect(await deviceOrg(w.deviceId)).toBe(w.orgB);
    expect(await watchOf(a.watchId)).toEqual({ org_id: w.orgA, state: 'held_qualified', device_id: w.deviceId, evaluated: true });
    expect(await intentOrg(a.intentId)).toBe(w.orgA);
    expect(await scalar<string>(sql`SELECT wisp_verification AS v FROM action_intents WHERE id = ${a.intentId}`)).toBe('held');
    // Evidence and graduation in the old org are unchanged; the new org gets no credit.
    expect({ evidence: await evidenceIn(w.orgA), graduation: await graduationIn(w.orgA) }).toEqual(before);
    expect(await evidenceIn(w.orgB)).toBe(0);
    expect(await graduationIn(w.orgB)).toBe(0);
    expect(await watchesIn(w.orgB)).toBe(0);
    expect(await crossOrgReferences(w.orgB)).toBe(0);
    expect(await crossOrgReferences(w.orgA)).toBe(0);
  });

  it('the move commits under the partner-scope context the move route runs in', async () => {
    const w = await seedWorld();
    const a = await seedAttempt(w);
    await gradeHeld(w, a);

    await moveDevice(w, w.deviceId, w.orgA, w.orgB, w.siteB, partnerContext(w));

    expect(await deviceOrg(w.deviceId)).toBe(w.orgB);
    expect((await watchOf(a.watchId))?.org_id).toBe(w.orgA);
  });

  it('a raw devices.org_id update (no route code) commits and leaves the watch with the old org', async () => {
    const w = await seedWorld();
    const a = await seedAttempt(w);
    await gradeHeld(w, a);

    await withSystemDbAccessContext(() =>
      db.execute(sql`UPDATE devices SET org_id = ${w.orgB}, site_id = ${w.siteB} WHERE id = ${w.deviceId}`));

    expect(await deviceOrg(w.deviceId)).toBe(w.orgB);
    expect((await watchOf(a.watchId))?.org_id).toBe(w.orgA);
  });

  it('RLS: the new org cannot read the old org\'s watch, and the old org cannot read the device', async () => {
    const w = await seedWorld();
    const a = await seedAttempt(w);
    await gradeHeld(w, a);
    await moveDevice(w, w.deviceId, w.orgA, w.orgB, w.siteB);

    const seenByB = await withDbAccessContext(orgContext(w.orgB, w.partnerId), () =>
      db.execute(sql`SELECT id FROM ai_agent_fix_watches WHERE id = ${a.watchId}`));
    expect(Array.from(seenByB as unknown as unknown[])).toEqual([]);
    const seenByA = await withDbAccessContext(orgContext(w.orgA, w.partnerId), () =>
      db.execute(sql`SELECT id FROM devices WHERE id = ${w.deviceId}`));
    expect(Array.from(seenByA as unknown as unknown[])).toEqual([]);
    // The old org still reads its own watch.
    const watchSeenByA = await withDbAccessContext(orgContext(w.orgA, w.partnerId), () =>
      db.execute(sql`SELECT id FROM ai_agent_fix_watches WHERE id = ${a.watchId}`));
    expect(Array.from(watchSeenByA as unknown as unknown[])).toHaveLength(1);
  });
});

describe('device move: a live watch', () => {
  it('a pending watch ends inconclusive at the move; a later watch job does nothing and credits nothing', async () => {
    const w = await seedWorld();
    const a = await seedAttempt(w);
    expect((await watchOf(a.watchId))?.state).toBe('pending');

    await moveDevice(w, w.deviceId, w.orgA, w.orgB, w.siteB);

    expect(await deviceOrg(w.deviceId)).toBe(w.orgB);
    expect(await watchOf(a.watchId)).toEqual({ org_id: w.orgA, state: 'inconclusive', device_id: w.deviceId, evaluated: true });
    await expect(checkFixWatchPhase1(a.watchId)).resolves.toEqual({ action: 'not_found' });
    await expect(checkFixWatchPhase2(a.watchId)).resolves.toEqual({ action: 'not_found' });
    expect((await watchOf(a.watchId))?.state).toBe('inconclusive');
    // Never a success: the verdict the watch job stamps for inconclusive, and
    // no evidence in either org.
    expect(await scalar<string | null>(sql`
      SELECT wisp_verification || ':' || (wisp_verified_at IS NOT NULL) AS v FROM action_intents WHERE id = ${a.intentId}`)).toBe('unknown:true');
    expect(await evidenceIn(w.orgA)).toBe(0);
    expect(await evidenceIn(w.orgB)).toBe(0);
  });

  it('a watching watch ends inconclusive at the move', async () => {
    const w = await seedWorld();
    const a = await seedAttempt(w);
    await withSystemDbAccessContext(() => db.execute(sql`
      UPDATE ai_agent_fix_watches
         SET state = 'watching', recovery_observed_at = now() - interval '2 hours', due_at = now() - interval '1 hour'
       WHERE id = ${a.watchId}`));

    await moveDevice(w, w.deviceId, w.orgA, w.orgB, w.siteB);

    expect(await watchOf(a.watchId)).toEqual({ org_id: w.orgA, state: 'inconclusive', device_id: w.deviceId, evaluated: true });
    await expect(checkFixWatchPhase2(a.watchId)).resolves.toEqual({ action: 'not_found' });
    expect(await evidenceIn(w.orgA)).toBe(0);
  });

  it('a raw devices.org_id update ends a live watch too', async () => {
    const w = await seedWorld();
    const a = await seedAttempt(w);

    await withSystemDbAccessContext(() =>
      db.execute(sql`UPDATE devices SET org_id = ${w.orgB}, site_id = ${w.siteB} WHERE id = ${w.deviceId}`));

    expect(await watchOf(a.watchId)).toEqual({ org_id: w.orgA, state: 'inconclusive', device_id: w.deviceId, evaluated: true });
  });

  it('only the moved device\'s live watches end; another device\'s live watch is untouched', async () => {
    const w = await seedWorld();
    const otherDevice = await newDevice(w.orgA, w.siteA);
    const moved = await seedAttempt(w);
    const stays = await seedAttempt(w, otherDevice);

    await moveDevice(w, w.deviceId, w.orgA, w.orgB, w.siteB);

    expect((await watchOf(moved.watchId))?.state).toBe('inconclusive');
    expect(await watchOf(stays.watchId)).toEqual({ org_id: w.orgA, state: 'pending', device_id: otherDevice, evaluated: false });
  });

  it('a site change inside the org (no org change) leaves a live watch live', async () => {
    const w = await seedWorld();
    const a = await seedAttempt(w);
    const siteA2 = await createSite({ orgId: w.orgA });

    await withSystemDbAccessContext(() =>
      db.execute(sql`UPDATE devices SET site_id = ${siteA2.id} WHERE id = ${w.deviceId}`));

    expect(await watchOf(a.watchId)).toEqual({ org_id: w.orgA, state: 'pending', device_id: w.deviceId, evaluated: false });
  });
});

describe('device move: a device with no watch', () => {
  it('moves exactly as before', async () => {
    const w = await seedWorld();
    await moveDevice(w, w.deviceId, w.orgA, w.orgB, w.siteB);
    expect(await deviceOrg(w.deviceId)).toBe(w.orgB);
    expect(await watchesIn(w.orgA)).toBe(0);
    expect(await watchesIn(w.orgB)).toBe(0);
  });
});

describe('org merge', () => {
  it('merging an org whose device has a graded watch commits; the survivor gets the device and none of the loser\'s watches or intents; erasing the loser succeeds', async () => {
    const w = await seedWorld();
    const a = await seedAttempt(w);
    await gradeHeld(w, a);

    await merge(w, w.orgA, w.orgB);

    expect(await deviceOrg(w.deviceId)).toBe(w.orgB);
    expect(await watchOf(a.watchId)).toEqual({ org_id: w.orgA, state: 'held_qualified', device_id: w.deviceId, evaluated: true });
    expect(await intentOrg(a.intentId)).toBe(w.orgA);
    expect(await watchesIn(w.orgB)).toBe(0);
    expect(await scalar<number>(sql`SELECT count(*)::int AS v FROM action_intents WHERE org_id = ${w.orgB}`)).toBe(0);
    expect(await evidenceIn(w.orgB)).toBe(0);
    expect(await crossOrgReferences(w.orgB)).toBe(0);

    await cascadeDeleteOrg(w.orgA, w.userId, 'erase@watch-move.test');
    expect(await watchOf(a.watchId)).toBeUndefined();
    expect(await scalar<number>(sql`SELECT count(*)::int AS v FROM action_intents WHERE id = ${a.intentId}`)).toBe(0);
    expect(await deviceOrg(w.deviceId)).toBe(w.orgB);
  });

  it('a live watch on a merged device ends inconclusive with the loser', async () => {
    const w = await seedWorld();
    const a = await seedAttempt(w);

    await merge(w, w.orgA, w.orgB);

    expect(await watchOf(a.watchId)).toEqual({ org_id: w.orgA, state: 'inconclusive', device_id: w.deviceId, evaluated: true });
    expect(await evidenceIn(w.orgB)).toBe(0);
  });

  it('merging an org whose device has no watch behaves as before', async () => {
    const w = await seedWorld();
    await merge(w, w.orgA, w.orgB);
    expect(await deviceOrg(w.deviceId)).toBe(w.orgB);
    expect(await watchesIn(w.orgB)).toBe(0);
  });
});

describe('an act-run watch (no intent) follows the same rule', () => {
  async function seedActRunWatch(w: World, state: 'pending' | 'held_qualified'): Promise<string> {
    return withSystemDbAccessContext(async () => {
      const [run] = await db
        .insert(aiAgentRuns)
        .values({
          agentId: w.agentId,
          orgId: w.orgA,
          triggerKind: 'alert',
          dedupeKey: `watch-move-act-${randomUUID()}`,
          modeAtStart: 'act',
          policySnapshot: { schemaVersion: 1, effective: {} } as never,
        })
        .returning({ id: aiAgentRuns.id });
      const [row] = (await db.execute(sql`
        INSERT INTO ai_agent_fix_watches (org_id, partner_id, agent_id, run_id, device_id, state, source_kind, evaluated_at)
        VALUES (${w.orgA}, ${w.partnerId}, ${w.agentId}, ${run!.id}, ${w.deviceId}, ${state}, 'act_run',
                ${state === 'pending' ? null : sql`now()`})
        RETURNING id`)) as unknown as Array<{ id: string }>;
      return row!.id;
    });
  }

  it('a graded act-run watch stays with the old org; a live one ends inconclusive', async () => {
    const w = await seedWorld();
    const graded = await seedActRunWatch(w, 'held_qualified');
    const live = await seedActRunWatch(w, 'pending');

    await moveDevice(w, w.deviceId, w.orgA, w.orgB, w.siteB);

    expect(await watchOf(graded)).toEqual({ org_id: w.orgA, state: 'held_qualified', device_id: w.deviceId, evaluated: true });
    expect(await watchOf(live)).toEqual({ org_id: w.orgA, state: 'inconclusive', device_id: w.deviceId, evaluated: true });
    expect(await crossOrgReferences(w.orgB)).toBe(0);
  });

  it('a watch left behind drops its pointers to the device\'s alerts, which followed the device', async () => {
    const w = await seedWorld();
    const graded = await seedActRunWatch(w, 'held_qualified');
    const [alert, recurrence] = (await getTestDb().execute(sql`
      INSERT INTO alerts (org_id, device_id, severity, title)
      VALUES (${w.orgA}, ${w.deviceId}, 'high', 'watched'), (${w.orgA}, ${w.deviceId}, 'high', 'recurred')
      RETURNING id`)) as unknown as Array<{ id: string }>;
    await withSystemDbAccessContext(() => db.execute(sql`
      UPDATE ai_agent_fix_watches SET alert_id = ${alert!.id}, recurrence_alert_id = ${recurrence!.id} WHERE id = ${graded}`));

    await moveDevice(w, w.deviceId, w.orgA, w.orgB, w.siteB);

    expect(await scalar<string>(sql`SELECT org_id AS v FROM alerts WHERE id = ${alert!.id}`)).toBe(w.orgB);
    const [row] = (await getTestDb().execute(sql`
      SELECT org_id, state, alert_id, recurrence_alert_id FROM ai_agent_fix_watches WHERE id = ${graded}`)) as unknown as Array<Record<string, unknown>>;
    expect(row).toEqual({ org_id: w.orgA, state: 'held_qualified', alert_id: null, recurrence_alert_id: null });
  });

  it('a watch ended by the move keeps a pointer to an alert that stayed in its org', async () => {
    const w = await seedWorld();
    // Live, so the move rewrites the row and the alert test decides the pointer.
    const graded = await seedActRunWatch(w, 'pending');
    const stays = await newDevice(w.orgA, w.siteA);
    const [stayed] = (await getTestDb().execute(sql`
      INSERT INTO alerts (org_id, device_id, severity, title) VALUES (${w.orgA}, ${stays}, 'high', 'stays in A') RETURNING id`)) as unknown as Array<{ id: string }>;
    await withSystemDbAccessContext(() => db.execute(sql`
      UPDATE ai_agent_fix_watches SET alert_id = ${stayed!.id} WHERE id = ${graded}`));

    await moveDevice(w, w.deviceId, w.orgA, w.orgB, w.siteB);

    expect(await scalar<string>(sql`
      SELECT state || '|' || alert_id::text AS v FROM ai_agent_fix_watches WHERE id = ${graded}`)).toBe(`inconclusive|${stayed!.id}`);
  });

  it('the migration returns an act-run watch an earlier move re-stamped to its run\'s org, ends it if live, and is idempotent', async () => {
    const w = await seedWorld();
    const graded = await seedActRunWatch(w, 'held_qualified');
    const live = await seedActRunWatch(w, 'pending');
    await moveDevice(w, w.deviceId, w.orgA, w.orgB, w.siteB);
    // The shape an earlier build left behind: the generic device-move loop
    // re-stamped the act-run watches to the device's new org, run left behind.
    // A live one was not ended. Written with triggers off (superuser, test only).
    // Its alert followed the device to B; its recurrence alert stayed in A.
    const stays = await newDevice(w.orgA, w.siteA);
    const [movedAlert, stayedAlert] = (await getTestDb().execute(sql`
      INSERT INTO alerts (org_id, device_id, severity, title)
      VALUES (${w.orgB}, ${w.deviceId}, 'high', 'moved'), (${w.orgA}, ${stays}, 'high', 'stayed')
      RETURNING id`)) as unknown as Array<{ id: string }>;
    await getTestDb().transaction(async (tx) => {
      await tx.execute(sql`SET LOCAL session_replication_role = replica`);
      await tx.execute(sql`UPDATE ai_agent_fix_watches
                              SET org_id = ${w.orgB}, state = 'held_qualified',
                                  alert_id = ${movedAlert!.id}, recurrence_alert_id = ${stayedAlert!.id}
                            WHERE id = ${graded}`);
      await tx.execute(sql`UPDATE ai_agent_fix_watches SET org_id = ${w.orgB}, state = 'pending', evaluated_at = NULL WHERE id = ${live}`);
    });
    expect(await crossOrgReferences(w.orgB)).toBe(2);

    await replayMigration(THIS_MIGRATION);
    await replayMigration(THIS_MIGRATION);

    expect(await watchOf(graded)).toEqual({ org_id: w.orgA, state: 'held_qualified', device_id: w.deviceId, evaluated: true });
    expect(await watchOf(live)).toEqual({ org_id: w.orgA, state: 'inconclusive', device_id: w.deviceId, evaluated: true });
    expect(await crossOrgReferences(w.orgB)).toBe(0);
    expect(await scalar<string>(sql`
      SELECT coalesce(alert_id::text, 'null') || '|' || coalesce(recurrence_alert_id::text, 'null') AS v
        FROM ai_agent_fix_watches WHERE id = ${graded}`)).toBe(`null|${stayedAlert!.id}`);
  });
});
