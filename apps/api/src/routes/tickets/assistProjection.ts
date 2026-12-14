import type { AssistRequestEntryPoint } from '@breeze/shared';
import { and, eq, sql, type SQL } from 'drizzle-orm';
import { db } from '../../db';
import { assistRequests, tickets as ticketsTable } from '../../db/schema';
import { loadTicketRequestFamilies, type TicketFamilyScope, type TicketKey } from '../../services/assistRequests/family';
import { readAssistPresenceHolder } from '../../services/assistRequests/presence';
import { startedBy } from '../../services/assistRequests/startedBy';
import { requestHeadFrom } from '../../services/assistRequests/foldChain';

/** Ticket-owned request fields and the conversation indicator for the caller's visible family. */
export interface TicketAssistBlock {
  entryPoint: AssistRequestEntryPoint;
  startedBy: ReturnType<typeof startedBy>;
  wantsPerson: boolean;
  blocking: boolean;
  ownerDisplayName: string | null;
  deviceHostname: string | null;
  contactHint: string | null;
  hasConversation: boolean;
}

export interface TicketAssistLive {
  name: string;
  self: boolean;
}

/** The ticket detail's assist block; list rows carry `TicketAssistBlock` without `live`. */
export type TicketAssistDetailBlock = TicketAssistBlock & { live: TicketAssistLive | null };


/**
 * Who is live on the ticket, for the ticket detail only (one Redis read).
 * Redis only. Run outside any withDbTransaction callback and outside any
 * Promise.all with database queries. A store failure is logged and yields null.
 * Only the holder's display name and whether it is the caller leave the server.
 */
export async function loadAssistLive(ticketId: string, userId: string): Promise<TicketAssistLive | null> {
  const holder = await readAssistPresenceHolder(ticketId, (err) => {
    console.warn('[tickets] live presence read failed', {
      ticketId,
      kind: err instanceof Error ? err.name : typeof err,
      error: err instanceof Error ? err.message : String(err),
    });
  });
  return holder ? { name: holder.name, self: holder.userId === userId } : null;
}

/** Where the conversation of a continued or merged request carries on. */
export interface TicketContinuedAs {
  ticketId: string;
  ticketNumber: string | null;
}

/**
 * One batched lookup for a page of tickets (never a query per row). `folded`
 * stays server-side: it only says whether `loadContinuedAs` has work to do.
 */
export async function loadAssistBlocks(
  tickets: readonly TicketKey[],
  axes: TicketFamilyScope,
): Promise<Map<string, { block: TicketAssistBlock; folded: boolean }>> {
  const out = new Map<string, { block: TicketAssistBlock; folded: boolean }>();
  if (tickets.length === 0) return out;
  const orgByTicket = new Map(tickets.map((t) => [t.id, t.orgId]));
  const rows = await loadTicketRequestFamilies(tickets, axes);
  const withConversation = new Set(rows.filter(r => r.conversationSessionId !== null).map(r => r.rootTicketId));
  for (const row of rows) {
    if (row.depth !== 0 || orgByTicket.get(row.ticketId) !== row.orgId) continue;
    out.set(row.ticketId, {
      block: {
        entryPoint: row.entryPoint,
        startedBy: startedBy(row.starterName),
        // The same rule as `wantsPersonCondition`: only a live (unfolded) row
        // wants a person; a folded row's request continues on another ticket.
        wantsPerson: row.wantsPerson && row.foldedIntoRequestId === null,
        blocking: row.blocking,
        ownerDisplayName: row.ownerDisplayName,
        deviceHostname: row.deviceHostname,
        contactHint: row.contactHint,
        // The link is offered only when the conversation route would serve it.
        hasConversation: withConversation.has(row.ticketId),
      },
      folded: row.foldedIntoRequestId !== null,
    });
  }
  return out;
}

/**
 * The ticket list's "Wants a person" filter (#13240 W07): the ticket's own live
 * request row asked for a person. Matched on ticket AND org, like the block
 * above; a folded row (its request continued on another ticket) never matches.
 * `false` is the negation, so tickets with no request row are "the rest".
 * Correlated against the outer `tickets` row and run in the request's own DB
 * context; `assist_requests.ticket_id` is unique, so each probe is one index
 * lookup.
 */
export function wantsPersonCondition(wants: boolean): SQL {
  const exists = sql`exists (select 1 from ${assistRequests} where ${and(
    eq(assistRequests.ticketId, ticketsTable.id),
    eq(assistRequests.orgId, ticketsTable.orgId),
    sql`${assistRequests.foldedIntoRequestId} is null`,
    sql`${assistRequests.wantsPerson}`,
  )})`;
  return wants ? exists : sql`not ${exists}`;
}

/**
 * For the old ticket of a continued or merged request: the live ticket at the
 * head of its fold chain. `canSee` applies the ticket route's own access
 * checks, so a head the caller cannot open is reported as null.
 */
export async function loadContinuedAs(
  ticket: TicketKey,
  canSee: (ticketId: string) => Promise<{ id: string; internalNumber: string | null; ticketNumber: string | null } | null>,
): Promise<TicketContinuedAs | null> {
  // A ticket move can cross organizations. This navigation link uses the destination's ticket gate.
  const chain = requestHeadFrom(sql`assist_requests.ticket_id = ${ticket.id} AND assist_requests.org_id = ${ticket.orgId}`, sql`true`);
  const [head] = await db.execute<{ ticket_id: string }>(sql`
    WITH RECURSIVE family AS (${chain})
    SELECT ticket_id FROM family WHERE folded_into_request_id IS NULL AND depth > 0 LIMIT 1
  `);
  if (!head || head.ticket_id === ticket.id) return null;
  const visible = await canSee(head.ticket_id);
  if (!visible) return null;
  return { ticketId: visible.id, ticketNumber: visible.internalNumber ?? visible.ticketNumber ?? null };
}
