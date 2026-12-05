/**
 * The one writer of a new AI ticket draft (P2-4 #4191; extracted for W07
 * #4176 so the triage run's review-mode slot and the `manage_tickets` draft
 * action share it).
 *
 * One transaction: SELECT ... FOR UPDATE the current active draft of this
 * kind (serialises concurrent writers on the SAME ticket+kind —
 * ticket_drafts_active_uq is a plain, non-deferrable partial unique on
 * (ticket_id, kind) WHERE state='active'), SUPERSEDE it first, THEN insert the
 * new active row — never the reverse. Superseding first is load-bearing:
 * inserting the new active row before flipping the old one off 'active'
 * collides with ticket_drafts_active_uq on every normal supersession. The new
 * row's id is minted client-side so the UPDATE can stamp `supersededBy`
 * before the row exists.
 *
 * Two concurrent writers can both read "no active row" and both insert; the
 * partial unique index catches the loser, which retries once so it supersedes
 * the winner. The transaction is a savepoint when a context is held, and the
 * catch sits outside it.
 *
 * Returns the superseded draft and its offered reply intent (W07), so the
 * caller can cancel that intent once this commits.
 */
import type { TicketReplyClass } from '@breeze/shared';
import { and, eq } from 'drizzle-orm';
import { db } from '../db';
import { ticketDrafts } from '../db/schema/ticketDrafts';
import { assertTicketNotMerged } from './ticketMerge/errors';
import { lockTicketForWrite } from './ticketRowLock';
import { TicketServiceError } from './ticketService';

export interface InsertTicketDraftInput {
  orgId: string;
  ticketId: string;
  runId: string | null;
  kind: 'reply' | 'resolution_note';
  content: string;
  replyClass: TicketReplyClass | null;
}

export interface InsertedTicketDraft {
  id: string;
  superseded: { id: string; intentId: string | null } | null;
}

function isUniqueViolation(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  if ((err as { code?: unknown }).code === '23505') return true;
  return isUniqueViolation((err as { cause?: unknown }).cause);
}

async function insertTicketDraftOnce(input: InsertTicketDraftInput): Promise<InsertedTicketDraft> {
  return db.transaction(async (tx) => {
    const [existingActive] = await tx
      .select({ id: ticketDrafts.id, intentId: ticketDrafts.intentId })
      .from(ticketDrafts)
      .where(and(
        eq(ticketDrafts.ticketId, input.ticketId),
        eq(ticketDrafts.kind, input.kind),
        eq(ticketDrafts.state, 'active'),
      ))
      .limit(1)
      .for('update');
    // #8972 W1: the ticket row after the draft (#3778 order: drafts are
    // pre-ticket children), so no draft lands on a merged tombstone.
    assertTicketNotMerged(await lockTicketForWrite(tx, input.ticketId));

    const newDraftId = crypto.randomUUID();

    if (existingActive) {
      await tx.update(ticketDrafts)
        // No outcomeBy: no person decided a supersede.
        .set({ state: 'superseded', supersededBy: newDraftId, outcome: 'superseded', outcomeAt: new Date() })
        .where(eq(ticketDrafts.id, existingActive.id));
    }

    const [inserted] = await tx.insert(ticketDrafts).values({
      id: newDraftId,
      orgId: input.orgId,
      ticketId: input.ticketId,
      runId: input.runId,
      content: input.content,
      kind: input.kind,
      replyClass: input.replyClass,
    }).returning({ id: ticketDrafts.id });
    if (!inserted) throw new TicketServiceError('Failed to store draft', 500);

    return { id: inserted.id, superseded: existingActive ? { id: existingActive.id, intentId: existingActive.intentId ?? null } : null };
  });
}

export async function insertTicketDraft(input: InsertTicketDraftInput): Promise<InsertedTicketDraft> {
  try {
    return await insertTicketDraftOnce(input);
  } catch (err) {
    if (isUniqueViolation(err)) return insertTicketDraftOnce(input);
    throw err;
  }
}
