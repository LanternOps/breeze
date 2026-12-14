/**
 * Org merge: detach the merged-away org's ticket-scoped action intents from
 * their tickets before the walk moves those tickets (#13217).
 *
 * `action_intents` stays with the loser org. Its `org_id` is trigger-immutable
 * (`action_intents_block_content_update`), so the registry classifies it
 * `leave-for-erasure`. `tickets` is a plain `repoint`. The composite FK
 * `action_intents_scope_ticket_org_fk (scope_ticket_id, org_id) ->
 * tickets(id, org_id)` therefore cannot hold once a loser ticket moves: the
 * intent keeps `(ticket, loser)` and the ticket becomes `(ticket, survivor)`.
 * The FK is DEFERRABLE INITIALLY IMMEDIATE, and the merge runs under
 * `SET CONSTRAINTS ALL DEFERRED`, but deferral only moves the check to COMMIT.
 * The pair can never resolve, so the merge aborted with 23503.
 *
 * Clearing `scope_ticket_id` is the only legal fix. The immutability trigger
 * allows exactly one change to the pointer, non-null to NULL. Every other
 * ticket-moving path does the same thing:
 *   - ticket org move: `moveTicketOrg` in ticketService.ts
 *   - device org move: `moveDeviceOrgInTransaction`, for the device's tickets
 *   - ticket merge: ticketMerge/movers.ts
 * It covers every status. A terminal intent carries the same FK, and the
 * issue was reproduced with a completed intent. Those paths clear the
 * pointers of the tickets they move; this one clears every loser intent's
 * pointer, which is the same set because a merge moves every loser ticket
 * (`tickets` is a plain repoint). If that ever becomes selective, narrow the
 * WHERE clause to match.
 *
 * Nothing else on the intent changes: the status, the approval decision
 * (decided_by/at/via/assurance), the arguments, the digests and `scope_kind`
 * are all kept. A live intent whose ticket scope has been cleared fails
 * closed: `resolveIntentTargetTicket` returns a tombstone, `actorContext`
 * raises `IntentScopeLostError` (released as `agent_scope_lost`), and
 * `ticket_comments_ai_reply_guard` refuses a reply through it because the
 * intent's org no longer matches the ticket's. It cannot act on a ticket that
 * now belongs to the survivor. The rows are erased with the loser shell, which the merge preview
 * already reports.
 *
 * Runs once, inside the Phase B transaction, before the resolve/move walk.
 * That makes it independent of the walk order: no table's move phase has run
 * yet, `tickets` included.
 */
import { sql } from 'drizzle-orm';
import * as dbModule from '../db';
import { extractRowCount } from '../db/rowCount';

export interface IntentScopeDetachOutcome {
  detached: number;
  notes: string[];
}

export async function detachLoserTicketScopedIntents(loserOrgId: string): Promise<IntentScopeDetachOutcome> {
  dbModule.assertInTransaction('detachLoserTicketScopedIntents');
  const detached = extractRowCount(
    await dbModule.db.execute(sql`
      UPDATE action_intents
         SET scope_ticket_id = NULL
       WHERE org_id = ${loserOrgId}::uuid
         AND scope_ticket_id IS NOT NULL`),
  );
  return {
    detached,
    notes: detached > 0
      ? [
          `action_intents: cleared the ticket pointer on ${detached} ticket-scoped action intent(s) of the `
          + 'merged-away org. Their tickets move to the surviving organization. The intents stay with the '
          + 'merged-away org (their organization cannot change) and keep their status and approval record. '
          + 'A pending intent among them can no longer be released, because its ticket scope is gone.',
        ]
      : [],
  };
}
