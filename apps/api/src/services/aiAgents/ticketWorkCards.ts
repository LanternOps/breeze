/**
 * AI-run helpdesk loop W05 (#4176, sub-issue #12388): a ticket's diagnosis
 * cards expire when the ticket is resolved or closed, or when a continuation
 * replaces the run that proposed them (spec §4.7).
 *
 * Cards stay device-scoped action intents; the ticket reaches them through
 * `requesting_agent_run_id` -> `ai_agent_runs.ticket_id`. This module only
 * pulls `approval_expires_at` forward to now() on `pending_approval` cards.
 * The intent expiry reaper (`jobs/intentExpiryReaper.ts`) then expires them
 * on its next pass and writes the standard expiry rows, outbox events and
 * audit, so there is no second expiry writer. `approved` and `executing`
 * cards, and every settled one, are never touched. `approval_expires_at` is a
 * lifecycle column, outside the intent immutability trigger's deny-list.
 */
import { sql } from 'drizzle-orm';
import { db, runOutsideDbContext, withSystemDbAccessContext } from '../../db';
import { ANONYMOUS_ACTOR_ID } from '../auditEvents';
import { createAuditLogAsync } from '../auditService';

export type TicketWorkCardExpiryCause = 'ticket_resolved' | 'run_superseded';

export const TICKET_WORK_CARDS_EXPIRED_AUDIT_ACTION = 'ai_agent.ticket_work.cards_expired';

/**
 * Pulls `approval_expires_at` to now() on the pending cards of the ticket's
 * `ticket_work` runs (all of them, or only `runIds`). Org-pinned twice: the
 * run is the caller's org, and the intent is the run's org. Returns the ids it
 * shortened. Runs in its own short system context, so it may be called from
 * an event handler or right after a run admission.
 */
export async function expireTicketWorkCards(input: {
  orgId: string;
  ticketId: string;
  cause: TicketWorkCardExpiryCause;
  runIds?: readonly string[];
}): Promise<string[]> {
  const { orgId, ticketId, cause, runIds } = input;
  if (runIds !== undefined && runIds.length === 0) return [];
  const runFilter = runIds === undefined
    ? sql``
    : sql` AND r.id = ANY(${sql`ARRAY[${sql.join(runIds.map((id) => sql`${id}`), sql`, `)}]::uuid[]`})`;
  // The status-change event may be stale (the ticket reopened since): the
  // ticket is re-read in the same statement, never trusted from the payload.
  const ticketFilter = cause === 'ticket_resolved'
    ? sql` AND EXISTS (SELECT 1 FROM tickets t WHERE t.id = r.ticket_id AND t.org_id = r.org_id AND t.status IN ('resolved', 'closed'))`
    : sql``;
  const rows = await runOutsideDbContext(() => withSystemDbAccessContext(() => db.execute<{ id: string }>(sql`
    UPDATE action_intents a
       SET approval_expires_at = LEAST(COALESCE(a.approval_expires_at, a.expires_at), now())
      FROM ai_agent_runs r
     WHERE a.requesting_agent_run_id = r.id
       AND a.org_id = r.org_id
       AND r.org_id = ${orgId}
       AND r.ticket_id = ${ticketId}
       AND r.profile = 'ticket_work'${runFilter}${ticketFilter}
       AND a.status = 'pending_approval'
    RETURNING a.id
  `)));
  const intentIds = Array.from(rows as Iterable<{ id: string }>, (r) => r.id);
  if (intentIds.length > 0) {
    await createAuditLogAsync({
      orgId,
      actorType: 'system',
      actorId: ANONYMOUS_ACTOR_ID,
      action: TICKET_WORK_CARDS_EXPIRED_AUDIT_ACTION,
      resourceType: 'ticket',
      resourceId: ticketId,
      details: { cause, intentIds },
      result: 'success',
    });
  }
  return intentIds;
}
