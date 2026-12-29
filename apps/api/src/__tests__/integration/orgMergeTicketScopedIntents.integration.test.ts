/**
 * #13217: an org merge where the merged-away org holds ticket-scoped action
 * intents.
 *
 * Before the fix, `executeOrgMerge` aborted with 23503 on
 * `action_intents_scope_ticket_org_fk`. `tickets` repoints to the survivor,
 * while `action_intents` stays with the loser (its org_id is trigger-immutable),
 * so `(scope_ticket_id, org_id)` could no longer match any ticket.
 *
 * Runs the real `executeOrgMerge` (Phase B: one system-scoped transaction on
 * the `breeze_app` pool, under forced RLS) and then reads the result back with
 * the superuser client and with org-scoped `breeze_app` contexts.
 *
 * Expected result:
 *   - the merge commits and the loser's tickets belong to the survivor;
 *   - every loser intent still exists, still belongs to the loser, keeps
 *     `scope_kind = 'ticket'`, its status and its whole approval record, and
 *     only its ticket pointer is cleared;
 *   - a cleared ticket-scoped intent resolves as a tombstone, and the database
 *     refuses a reply published through the live one on its moved ticket;
 *   - the survivor's own ticket-scoped intents are untouched;
 *   - the merge summary says what happened;
 *   - the loser's intents stay invisible to the survivor org under RLS.
 */
import './setup';
import { getTestDb } from './setup';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { sql } from 'drizzle-orm';
import { db, withSystemDbAccessContext } from '../../db';
import { ticketComments } from '../../db/schema';
import { executeOrgMerge, previewOrgMerge } from '../../services/orgMerge';
import { resolveIntentTargetTicket } from '../../services/actionIntents/intentTargetScope';
import { aiReplyRow, asAppFor, expectGuard, insertReplyIntent, seedReplyWorld, type ReplyWorld } from './aiReplyIntentFixtures';

const V0_CONTENT = 'Thanks, we are looking into this.';

interface IntentRow {
  id: string;
  org_id: string;
  partner_id: string;
  status: string;
  scope_kind: string | null;
  scope_ticket_id: string | null;
  decided_by_user_id: string | null;
  decided_via: string | null;
  decided_assurance_level: number | null;
  decided_at: string | null;
  arguments: unknown;
  argument_digest: string;
  requesting_agent_run_id: string | null;
  idempotency_key: string;
  created_at: string;
}

async function intentRows(ids: string[]): Promise<Map<string, IntentRow>> {
  const rows = (await getTestDb().execute(sql`
    SELECT id, org_id, partner_id, status, scope_kind, scope_ticket_id,
           decided_by_user_id, decided_via, decided_assurance_level, decided_at::text AS decided_at,
           arguments, argument_digest, requesting_agent_run_id, idempotency_key, created_at::text AS created_at
      FROM action_intents
     WHERE id IN (${sql.join(ids.map((id) => sql`${id}::uuid`), sql`, `)})`)) as unknown as IntentRow[];
  return new Map(rows.map((r) => [r.id, r]));
}

async function ticketOrg(ticketId: string): Promise<string | undefined> {
  const rows = (await getTestDb().execute(sql`SELECT org_id FROM tickets WHERE id = ${ticketId}::uuid`)) as unknown as Array<{ org_id: string }>;
  return rows[0]?.org_id;
}

/** Loser intents: a completed one on `ticket`, an approved (still live) one on `ticketB`. Survivor: one on its own ticket. */
async function seedIntents(w: ReplyWorld) {
  const completedRun = await w.newRun(w.ticket.id);
  const completedId = await insertReplyIntent(w, { ticketId: w.ticket.id, runId: completedRun.id, content: V0_CONTENT });
  await getTestDb().execute(sql`UPDATE action_intents SET status = 'completed' WHERE id = ${completedId}::uuid`);

  const liveRun = await w.newRun(w.ticketB.id);
  const liveId = await insertReplyIntent(w, { ticketId: w.ticketB.id, runId: liveRun.id, content: V0_CONTENT, status: 'approved' });

  const survivorRun = await w.newRun(w.otherOrgTicket.id);
  const survivorId = await insertReplyIntent(w, {
    ticketId: w.otherOrgTicket.id,
    runId: survivorRun.id,
    content: V0_CONTENT,
    orgId: w.otherOrg.id,
    status: 'approved',
  });
  return { completedId, liveId, liveRunId: liveRun.id, survivorId };
}

async function merge(w: ReplyWorld) {
  return executeOrgMerge({
    loserOrgId: w.org.id,
    survivorOrgId: w.otherOrg.id,
    partnerId: w.partner.id,
    performedBy: w.approver.id,
  });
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

describe('org merge with ticket-scoped action intents in the merged-away org (#13217)', () => {
  it('commits, moves the tickets, and keeps every intent with only its ticket pointer cleared', async () => {
    const w = await seedReplyWorld();
    const { completedId, liveId, liveRunId, survivorId } = await seedIntents(w);
    const ids = [completedId, liveId, survivorId];
    const before = await intentRows(ids);

    const result = await merge(w);

    // The tickets moved.
    expect(await ticketOrg(w.ticket.id)).toBe(w.otherOrg.id);
    expect(await ticketOrg(w.ticketB.id)).toBe(w.otherOrg.id);

    const after = await intentRows(ids);
    // Nothing was deleted.
    expect(after.size).toBe(3);

    for (const id of [completedId, liveId]) {
      const b = before.get(id)!;
      const a = after.get(id)!;
      // The pointer was set before the merge, so the clear below is the merge's doing.
      expect(b.scope_ticket_id, id).not.toBeNull();
      expect(a.scope_ticket_id, id).toBeNull();
      // Everything else is the row as it was: the intent stays with the loser
      // (org_id is immutable), with its status and its approval record.
      const { scope_ticket_id: _a, ...restAfter } = a;
      const { scope_ticket_id: _b, ...restBefore } = b;
      expect(restAfter, id).toEqual(restBefore);
      expect(a.org_id).toBe(w.org.id);
      expect(a.scope_kind).toBe('ticket');
      expect(a.decided_by_user_id).toBe(w.approver.id);
      expect(a.decided_via).toBe('webauthn_platform');
      // A cleared ticket scope is a tombstone, which fails closed at release.
      expect(resolveIntentTargetTicket({ scopeKind: 'ticket', scopeDeviceId: null, scopeTicketId: a.scope_ticket_id }))
        .toEqual({ kind: 'tombstone' });
    }
    expect(after.get(completedId)!.status).toBe('completed');
    expect(after.get(liveId)!.status).toBe('approved');

    // The live intent is still 'approved', but it can no longer publish on the
    // ticket it was approved for: that ticket now belongs to the survivor.
    await expectGuard(
      withSystemDbAccessContext(() => db.insert(ticketComments)
        .values(aiReplyRow(w, { ticketId: w.ticketB.id, runId: liveRunId, intentId: liveId, content: V0_CONTENT }))),
      'intent_wrong_org',
    );

    // The survivor's own intent is untouched, pointer included.
    expect(after.get(survivorId)).toEqual(before.get(survivorId));
    expect(after.get(survivorId)!.scope_ticket_id).toBe(w.otherOrgTicket.id);

    // The operator is told.
    expect(result.warnings.some((n) => n.startsWith('action_intents: cleared the ticket pointer on 2 '))).toBe(true);
  }, 180_000);

  it('the loser\'s intents stay invisible to the survivor org under breeze_app RLS after the merge', async () => {
    const w = await seedReplyWorld();
    const { completedId, liveId, survivorId } = await seedIntents(w);

    await merge(w);

    const asApp = asAppFor(w);
    const visibleTo = async (orgId: string) => {
      const rows = (await asApp(orgId, () => db.execute(sql`
        SELECT id FROM action_intents
         WHERE id IN (${completedId}::uuid, ${liveId}::uuid, ${survivorId}::uuid)`))) as unknown as Array<{ id: string }>;
      return rows.map((r) => r.id).sort();
    };
    expect(await visibleTo(w.otherOrg.id)).toEqual([survivorId]);
    expect(await visibleTo(w.org.id)).toEqual([completedId, liveId].sort());
  }, 180_000);

  it('the preview still reports the loser\'s intents as erased with the merged-away org', async () => {
    const w = await seedReplyWorld();
    await seedIntents(w);

    const preview = await previewOrgMerge(w.org.id, w.otherOrg.id, w.partner.id);

    expect(preview.tables.find((t) => t.table === 'action_intents'))
      .toMatchObject({ policy: 'leave-for-erasure', loserRows: 2, wouldDrop: 2 });
  }, 120_000);

  it('a merge with no ticket-scoped intents in the loser adds no note', async () => {
    const w = await seedReplyWorld();

    const result = await merge(w);

    expect(result.warnings.some((n) => n.startsWith('action_intents:'))).toBe(false);
  }, 180_000);
});
