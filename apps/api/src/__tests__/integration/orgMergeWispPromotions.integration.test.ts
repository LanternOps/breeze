/**
 * #12956 W03a Task 6 (A18; plan D9; wave map C12) — an org merge revokes the
 * survivor's Wisp promotions inside the merge transaction, the loser's stay
 * with the loser and are erased with it, and no merge is blocked.
 *
 * Runs the real `executeOrgMerge` (Phase B: one system transaction, every
 * resolve-phase executor before any move) and then the real tenant erasure of
 * the merged-away org (`cascadeDeleteOrg`, what Phase C's erasure job runs).
 * Validity is read the way every caller reads it, `readWispPromotion`.
 *
 * Promotions are written as the promotion executor writes them (system scope,
 * unrevoked, `promoted_at = clock_timestamp()`), bound to the partner's real
 * baseline triage agent so the survivor's reads valid before the merge.
 *
 * Also: the revocation reason names neither organization; a merge serialises
 * with a grant in flight (the grant holds the survivor's operation lock and
 * its uncommitted row across the start of the merge, on a second connection,
 * and the merge still revokes it); and the preview counts the loser's
 * promotions as erased, not moved, and says the survivor's will be revoked.
 *
 * Per-test fixtures (`./setup` truncates the tenant tables before each test).
 */
import './setup';
import { getTestDb } from './setup';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { db, withSystemDbAccessContext } from '../../db';
import { actionIntents, aiAgentRuns, aiAgents } from '../../db/schema';
import type { NewActionIntent } from '../../db/schema/actionIntents';
import { createSweepFixWatchRow } from '../../services/aiAgents/fixWatch';
import { executeOrgMerge, previewOrgMerge } from '../../services/orgMerge';
import { cascadeDeleteOrg } from '../../services/tenantCascade';
import { createAuditLog } from '../../services/auditService';
import { withGraduationLock } from '../../services/aiAgents/graduationService';
import { wispOperationLockKey } from '../../services/wisp/effectIdentity';
import { grantWispPromotion, readWispPromotion, revokeWispPromotionByOperator } from '../../services/wisp/promotions';
import { createOrganization, createPartner, createSite, createUser } from './db-utils';

const OP_KEY = 'manage_services:restart';

interface World {
  partnerId: string;
  survivorId: string;
  loserId: string;
  loserName: string;
  agentId: string;
  requesterId: string;
  approverId: string;
  actor: { id: string; email: string };
}

async function seedWorld(): Promise<World> {
  const partner = await createPartner();
  const survivor = await createOrganization({ partnerId: partner.id });
  const loser = await createOrganization({ partnerId: partner.id });
  const requester = await createUser({ partnerId: partner.id, orgId: survivor.id, email: `wisp-merge-r-${randomUUID()}@example.com` });
  const approver = await createUser({ partnerId: partner.id, orgId: survivor.id, email: `wisp-merge-a-${randomUUID()}@example.com` });
  const actor = await createUser({ partnerId: partner.id, orgId: null, email: `wisp-merge-actor-${randomUUID()}@example.com` });
  const [agent] = await withSystemDbAccessContext(() =>
    db
      .insert(aiAgents)
      .values({
        partnerId: partner.id,
        orgId: null,
        kind: 'triage',
        name: 'Wisp merge baseline',
        enabled: true,
        mode: 'shadow',
        createdBy: requester.id,
      })
      .returning({ id: aiAgents.id }),
  );
  return {
    partnerId: partner.id,
    survivorId: survivor.id,
    loserId: loser.id,
    loserName: loser.name,
    agentId: agent!.id,
    requesterId: requester.id,
    approverId: approver.id,
    actor: { id: actor.id, email: actor.email },
  };
}

/** The executor's write: system scope, unrevoked. */
async function seedPromotion(w: World, orgId: string): Promise<string> {
  const rows = (await withSystemDbAccessContext(() =>
    db.execute(sql`
      INSERT INTO wisp_operation_promotions
        (org_id, agent_id, op_key, promoting_intent_id, requested_by_user_id, approved_by_user_id, promoted_at)
      VALUES (${orgId}, ${w.agentId}, ${OP_KEY}, ${randomUUID()}, ${w.requesterId}, ${w.approverId}, clock_timestamp())
      RETURNING id`),
  )) as unknown as Array<{ id: string }>;
  return rows[0]!.id;
}

interface Row {
  id: string;
  org_id: string;
  revoked_at: string | null;
  revoked_by_user_id: string | null;
  revoked_via: string | null;
  revoked_reason: string | null;
}

async function rowById(id: string): Promise<Row | undefined> {
  const rows = (await getTestDb().execute(sql`SELECT * FROM wisp_operation_promotions WHERE id = ${id}`)) as unknown as Row[];
  return rows[0];
}

// ---------------------------------------------------------------------------
// A grant held open across a merge: the grant runs as the promotion executor
// runs it (system scope; `wisp-operation:<org>:<op>`, then the graduation
// lock, then the insert, then the audit row), on its own pooled `breeze_app`
// connection, and is held uncommitted at a gate. The harness (superuser)
// reads `pg_stat_activity` to see who waits on whom.
// ---------------------------------------------------------------------------

interface HeldGrant {
  pid: number;
  promotionId: string;
  /** Opens the gate: the grant writes its audit row and commits. */
  commit: () => Promise<void>;
}

async function holdGrant(w: World): Promise<HeldGrant> {
  let open!: () => void;
  const gate = new Promise<void>((r) => { open = r; });
  let ready!: (v: { pid: number; promotionId: string }) => void;
  let failed!: (err: unknown) => void;
  const isReady = new Promise<{ pid: number; promotionId: string }>((resolve, reject) => { ready = resolve; failed = reject; });
  const promotingIntentId = randomUUID();
  const done = withSystemDbAccessContext(async () => {
    const [me] = (await db.execute(sql`SELECT pg_backend_pid() AS pid`)) as unknown as Array<{ pid: number }>;
    await db.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${wispOperationLockKey(w.survivorId, OP_KEY)}, 0))`);
    const granted = await withGraduationLock(w.survivorId, w.agentId, OP_KEY, () => grantWispPromotion({
      orgId: w.survivorId,
      agentId: w.agentId,
      opKey: OP_KEY,
      promotingIntentId,
      requestedByUserId: w.requesterId,
      approvedByUserId: w.approverId,
    }));
    if (!granted.inserted) throw new Error('the held grant wrote no row');
    ready({ pid: Number(me!.pid), promotionId: granted.id });
    await gate;
    await createAuditLog({
      orgId: w.survivorId,
      actorType: 'user',
      actorId: w.approverId,
      action: 'ai.agent.wisp_promotion.authorized',
      resourceType: 'wisp_operation_promotion',
      resourceId: granted.id,
      details: { promotionId: granted.id, agentId: w.agentId, opKey: OP_KEY, intentId: promotingIntentId },
      result: 'success',
    });
  });
  done.catch((err: unknown) => failed(err));
  const { pid, promotionId } = await isReady;
  return { pid, promotionId, commit: async () => { open(); await done; } };
}

/** The statements of the `breeze_app` backends blocked by `pid`. */
async function queriesWaitingBehind(pid: number): Promise<string[]> {
  const rows = (await getTestDb().execute(sql`
    SELECT query FROM pg_stat_activity
     WHERE datname = current_database() AND usename = 'breeze_app'
       AND ${pid}::int = ANY (pg_blocking_pids(pid))`)) as unknown as Array<{ query: string }>;
  return rows.map((r) => r.query);
}

async function unrevokedSurvivorRows(w: World): Promise<number> {
  const [row] = (await getTestDb().execute(sql`
    SELECT count(*)::int AS n FROM wisp_operation_promotions
     WHERE org_id = ${w.survivorId} AND revoked_at IS NULL`)) as unknown as Array<{ n: number }>;
  return row!.n;
}

let priorDrain: string | undefined;
beforeEach(() => {
  priorDrain = process.env.ORG_MERGE_FENCE_DRAIN_MS;
  process.env.ORG_MERGE_FENCE_DRAIN_MS = '0';
});
afterEach(() => {
  if (priorDrain === undefined) delete process.env.ORG_MERGE_FENCE_DRAIN_MS;
  else process.env.ORG_MERGE_FENCE_DRAIN_MS = priorDrain;
});

/**
 * A held, intent-linked Wisp restart on a new device of `orgId`: a completed,
 * dispatched Wisp intent, the watch the release worker opens for it
 * (`createSweepFixWatchRow`), graded `held_qualified` with the intent's
 * verdict `held` (the fix-watch worker's order).
 */
async function seedHeldWatch(w: World, orgId: string): Promise<{ deviceId: string; watchId: string; intentId: string }> {
  const site = await createSite({ orgId });
  const [device] = (await getTestDb().execute(sql`
    INSERT INTO devices (org_id, site_id, agent_id, hostname, os_type, os_version, architecture, agent_version)
    VALUES (${orgId}, ${site.id}, ${`agent-${randomUUID()}`}, ${`merge-held-${randomUUID().slice(0, 8)}`}, 'windows', '1', 'amd64', '2.0.0')
    RETURNING id`)) as unknown as Array<{ id: string }>;
  const deviceId = device!.id;
  const name = `Svc-${randomUUID().slice(0, 8)}`;
  const { intentId, runId } = await withSystemDbAccessContext(async () => {
    const [run] = await db
      .insert(aiAgentRuns)
      .values({
        agentId: w.agentId,
        orgId,
        triggerKind: 'alert',
        dedupeKey: `merge-held-${randomUUID()}`,
        modeAtStart: 'shadow',
        policySnapshot: { schemaVersion: 1, effective: { recipients: { userIds: [], roleIds: [] } } } as never,
      })
      .returning({ id: aiAgentRuns.id });
    const values: NewActionIntent = {
      orgId,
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
      reason: 'Merge with a held watch fixture',
      riskTier: 3,
      idempotencyKey: `wisp-proposal:${run!.id}:0`,
      correlationId: randomUUID(),
      expiresAt: new Date(Date.now() + 60 * 60 * 1000),
      scopeKind: 'device',
      scopeDeviceId: deviceId,
      decidedByUserId: w.approverId,
      status: 'executing',
      executionStartedAt: sql`now() - interval '2 minutes'` as unknown as Date,
      triggerKind: 'wisp_assessment',
      assessmentAutonomy: 'ask',
      assessmentAutonomyReason: 'grant_live:ask',
      wispOpKey: OP_KEY,
      wispEffectKey: `sha256:${'c'.repeat(64)}`,
    };
    const [row] = await db.insert(actionIntents).values(values).returning({ id: actionIntents.id });
    await db.execute(sql`UPDATE action_intents
                            SET status = 'completed', executed_at = now(), wisp_dispatch = 'dispatched'
                          WHERE id = ${row!.id}`);
    return { intentId: row!.id, runId: run!.id };
  });
  const watchId = await withSystemDbAccessContext(() =>
    createSweepFixWatchRow({
      intentId, orgId, runId, agentId: w.agentId, deviceId,
      subjectKind: 'service_down', subjectKey: name, opKey: OP_KEY,
    }),
  );
  expect(watchId).toBeTruthy();
  await withSystemDbAccessContext(async () => {
    await db.execute(sql`UPDATE ai_agent_fix_watches
                            SET state = 'held_qualified', recovery_observed_at = now() - interval '2 hours',
                                due_at = now() - interval '1 hour', evaluated_at = now()
                          WHERE id = ${watchId}`);
    await db.execute(sql`UPDATE action_intents SET wisp_verification = 'held' WHERE id = ${intentId}`);
  });
  return { deviceId, watchId: watchId!, intentId };
}

describe('an org merge and Wisp promotions (A18)', () => {
  it('a merge whose losing org has a device with a held, intent-linked watch commits, and the survivor\'s promotion revocation persists (#13033)', async () => {
    const w = await seedWorld();
    const survivorPromotion = await seedPromotion(w, w.survivorId);
    const held = await seedHeldWatch(w, w.loserId);

    // Every constraint and trigger enforced: no deferral, nothing switched off.
    await executeOrgMerge({
      loserOrgId: w.loserId,
      survivorOrgId: w.survivorId,
      partnerId: w.partnerId,
      performedBy: w.actor.id,
      performedByEmail: w.actor.email,
    });

    const [merged] = (await getTestDb().execute(sql`
      SELECT count(*)::int AS n FROM org_merge_events
       WHERE loser_org_id = ${w.loserId} AND survivor_org_id = ${w.survivorId}`)) as unknown as Array<{ n: number }>;
    expect(merged!.n, 'the merge committed').toBe(1);
    // The device moved to the survivor; the held watch stayed with the loser.
    const [device] = (await getTestDb().execute(sql`SELECT org_id FROM devices WHERE id = ${held.deviceId}`)) as unknown as Array<{ org_id: string }>;
    expect(device!.org_id).toBe(w.survivorId);
    const [watch] = (await getTestDb().execute(sql`
      SELECT org_id, state, device_id FROM ai_agent_fix_watches WHERE id = ${held.watchId}`)) as unknown as Array<{ org_id: string; state: string; device_id: string }>;
    expect(watch).toEqual({ org_id: w.loserId, state: 'held_qualified', device_id: held.deviceId });

    // The revocation written in the merge transaction persisted with it.
    const revoked = await rowById(survivorPromotion);
    expect(revoked).toMatchObject({ org_id: w.survivorId, revoked_via: 'org_merge' });
    expect(revoked!.revoked_at).not.toBeNull();
    expect(await readWispPromotion(w.survivorId, OP_KEY)).toMatchObject({ valid: false, invalidBy: 'revoked' });

    // Erasing the loser removes its watch; the survivor's revocation stays.
    await cascadeDeleteOrg(w.loserId, w.actor.id, w.actor.email);
    const [left] = (await getTestDb().execute(sql`
      SELECT count(*)::int AS n FROM ai_agent_fix_watches WHERE id = ${held.watchId}`)) as unknown as Array<{ n: number }>;
    expect(left!.n).toBe(0);
    expect(await rowById(survivorPromotion)).toMatchObject({ revoked_via: 'org_merge' });
  });

  it('real merge, then erasure: the survivor\'s promotion reads invalid and revoked by org_merge; the merge is not blocked', async () => {
    const w = await seedWorld();
    const survivorPromotion = await seedPromotion(w, w.survivorId);
    const loserPromotion = await seedPromotion(w, w.loserId);
    expect(await readWispPromotion(w.survivorId, OP_KEY)).toMatchObject({ valid: true, row: { id: survivorPromotion } });
    expect(await readWispPromotion(w.loserId, OP_KEY)).toMatchObject({ valid: true, row: { id: loserPromotion } });

    const result = await executeOrgMerge({
      loserOrgId: w.loserId,
      survivorOrgId: w.survivorId,
      partnerId: w.partnerId,
      performedBy: w.actor.id,
      performedByEmail: w.actor.email,
    });
    expect(result).toBeDefined();
    const [merged] = (await getTestDb().execute(sql`
      SELECT count(*)::int AS n FROM org_merge_events
       WHERE loser_org_id = ${w.loserId} AND survivor_org_id = ${w.survivorId}`)) as unknown as Array<{ n: number }>;
    expect(merged!.n, 'the merge committed').toBe(1);

    // The survivor's promotion was revoked in the merge transaction.
    const revoked = await rowById(survivorPromotion);
    expect(revoked).toMatchObject({ org_id: w.survivorId, revoked_via: 'org_merge', revoked_by_user_id: null });
    expect(revoked!.revoked_at).not.toBeNull();
    // The reason is exported with the survivor's data: it says why, and names
    // neither the other organization's id nor its name.
    expect(revoked!.revoked_reason).toMatch(/another organization was merged into this one/i);
    expect(revoked!.revoked_reason).not.toContain(w.loserId);
    expect(revoked!.revoked_reason).not.toContain(w.survivorId);
    expect(revoked!.revoked_reason).not.toContain(w.loserName);
    expect(await readWispPromotion(w.survivorId, OP_KEY)).toMatchObject({
      valid: false,
      invalidBy: 'revoked',
      row: { id: survivorPromotion },
    });

    // The loser's promotion did not move into the survivor and was not revoked.
    expect(await rowById(loserPromotion)).toMatchObject({ org_id: w.loserId, revoked_at: null });
    const survivorRows = (await getTestDb().execute(sql`
      SELECT id FROM wisp_operation_promotions WHERE org_id = ${w.survivorId}`)) as unknown as Array<{ id: string }>;
    expect(survivorRows.map((row) => row.id)).toEqual([survivorPromotion]);

    // The loser's erasure removes its promotion with it.
    const stats = await cascadeDeleteOrg(w.loserId, w.actor.id, w.actor.email);
    expect(stats.tablesDeleted.wisp_operation_promotions).toBe(1);
    expect(await rowById(loserPromotion)).toBeUndefined();
    expect(await rowById(survivorPromotion)).toMatchObject({ revoked_via: 'org_merge' });
  });

  it('a survivor promotion an operator already revoked keeps that revocation, and the merge completes', async () => {
    const w = await seedWorld();
    const promotionId = await seedPromotion(w, w.survivorId);
    await expect(withSystemDbAccessContext(() => revokeWispPromotionByOperator(
      { orgId: w.survivorId, promotionId, reason: 'Not trusted for this customer yet' },
      { userId: w.approverId },
    ))).resolves.toBe('revoked');
    const before = await rowById(promotionId);
    expect(before).toMatchObject({ revoked_via: 'operator', revoked_by_user_id: w.approverId });
    expect(before!.revoked_at).not.toBeNull();

    await executeOrgMerge({
      loserOrgId: w.loserId,
      survivorOrgId: w.survivorId,
      partnerId: w.partnerId,
      performedBy: w.actor.id,
      performedByEmail: w.actor.email,
    });
    const [merged] = (await getTestDb().execute(sql`
      SELECT count(*)::int AS n FROM org_merge_events
       WHERE loser_org_id = ${w.loserId} AND survivor_org_id = ${w.survivorId}`)) as unknown as Array<{ n: number }>;
    expect(merged!.n, 'the merge committed').toBe(1);

    const after = await rowById(promotionId);
    expect({
      revoked_via: after!.revoked_via,
      revoked_by_user_id: after!.revoked_by_user_id,
      revoked_at: after!.revoked_at,
      revoked_reason: after!.revoked_reason,
    }).toEqual({
      revoked_via: before!.revoked_via,
      revoked_by_user_id: before!.revoked_by_user_id,
      revoked_at: before!.revoked_at,
      revoked_reason: before!.revoked_reason,
    });
  });

  it('a merge with no promotions on either side writes none', async () => {
    const w = await seedWorld();

    await executeOrgMerge({
      loserOrgId: w.loserId,
      survivorOrgId: w.survivorId,
      partnerId: w.partnerId,
      performedBy: w.actor.id,
      performedByEmail: w.actor.email,
    });

    const rows = (await getTestDb().execute(sql`SELECT count(*)::int AS n FROM wisp_operation_promotions`)) as unknown as Array<{ n: number }>;
    expect(rows[0]!.n).toBe(0);
    expect(await readWispPromotion(w.survivorId, OP_KEY)).toEqual({ row: null, valid: false, invalidBy: null });
  });

  it('a merge serialises with a promotion being granted: a grant still open when the merge starts is revoked by it', async () => {
    const w = await seedWorld();
    const grant = await holdGrant(w);

    let mergeSettled = false;
    const merge = executeOrgMerge({
      loserOrgId: w.loserId,
      survivorOrgId: w.survivorId,
      partnerId: w.partnerId,
      performedBy: w.actor.id,
      performedByEmail: w.actor.email,
    }).then(
      () => ({ ok: true as const, error: null }),
      (error: unknown) => ({ ok: false as const, error }),
    ).finally(() => { mergeSettled = true; });

    // Until the merge waits behind the open grant, or finishes without waiting.
    let blockedIn: string | null = null;
    const deadline = Date.now() + 60_000;
    try {
      while (!mergeSettled && blockedIn === null) {
        if (Date.now() > deadline) throw new Error('the merge neither waited on the grant nor finished within 60 s');
        const [waiting] = await queriesWaitingBehind(grant.pid);
        if (waiting) blockedIn = waiting;
        else await new Promise((r) => setTimeout(r, 25));
      }
    } catch (err) {
      // Never leave the grant's transaction open: the next test's truncate would wait on it.
      await grant.commit().catch(() => undefined);
      await merge;
      throw err;
    }

    // The grant writes its audit row and commits while Phase B is still open
    // (with no serialisation, the merge has already committed by now).
    await grant.commit();
    const outcome = await merge;
    expect(outcome.ok, String(outcome.error)).toBe(true);

    expect(await unrevokedSurvivorRows(w), 'unrevoked survivor promotions once the merge and the grant both committed').toBe(0);
    expect(blockedIn, 'the merge waited on the survivor\'s operation lock').toMatch(/pg_advisory_xact_lock\(hashtextextended/i);
    expect(await rowById(grant.promotionId)).toMatchObject({ org_id: w.survivorId, revoked_via: 'org_merge' });
    expect(await readWispPromotion(w.survivorId, OP_KEY)).toMatchObject({ valid: false, invalidBy: 'revoked' });
  });

  it('the preview counts the loser\'s promotions as erased with it, not moved, and says the survivor\'s will be revoked', async () => {
    const w = await seedWorld();
    await seedPromotion(w, w.survivorId);
    await seedPromotion(w, w.loserId);

    const preview = await previewOrgMerge(w.loserId, w.survivorId, w.partnerId);
    expect(preview.tables.find((t) => t.table === 'wisp_operation_promotions')).toMatchObject({ loserRows: 1, wouldDrop: 1 });
    expect(preview.warnings.filter((line) => /REVOKE 1 Wisp promotion of the surviving organization/.test(line))).toHaveLength(1);
  });
});
