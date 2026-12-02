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
 * Per-test fixtures (`./setup` truncates the tenant tables before each test).
 */
import './setup';
import { getTestDb } from './setup';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { db, withSystemDbAccessContext } from '../../db';
import { aiAgents } from '../../db/schema';
import { executeOrgMerge } from '../../services/orgMerge';
import { cascadeDeleteOrg } from '../../services/tenantCascade';
import { readWispPromotion, revokeWispPromotionByOperator } from '../../services/wisp/promotions';
import { createOrganization, createPartner, createUser } from './db-utils';

const OP_KEY = 'manage_services:restart';

interface World {
  partnerId: string;
  survivorId: string;
  loserId: string;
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

let priorDrain: string | undefined;
beforeEach(() => {
  priorDrain = process.env.ORG_MERGE_FENCE_DRAIN_MS;
  process.env.ORG_MERGE_FENCE_DRAIN_MS = '0';
});
afterEach(() => {
  if (priorDrain === undefined) delete process.env.ORG_MERGE_FENCE_DRAIN_MS;
  else process.env.ORG_MERGE_FENCE_DRAIN_MS = priorDrain;
});

describe('an org merge and Wisp promotions (A18)', () => {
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
    expect(revoked!.revoked_reason).toContain(w.loserId);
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
});
