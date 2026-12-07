import { and, eq, inArray, sql, type SQL } from 'drizzle-orm';
import { db } from '../../db';
import { aiSessions, assistRequests, devices, tickets as ticketsTable } from '../../db/schema';
import type { AuthContext } from '../../middleware/auth';

/**
 * The technician's view of a Breeze Assist request (#13240 W05, plan Task 27).
 *
 * Every field comes from the `assist_requests` row, except `deviceHostname`,
 * which is the origin device's current hostname, shown only when the caller's
 * site and device allowlists admit that device (the origin may differ from the
 * ticket's device, which the route already gated). The row is matched on
 * `ticket_id` AND `org_id` and read in the request's DB context, so RLS is the
 * floor under the route's own ticket checks. The owner key, the nonce and the
 * read cursor are never selected.
 */
export interface TicketAssistBlock {
  entryPoint: 'form' | 'chat';
  wantsPerson: boolean;
  blocking: boolean;
  ownerDisplayName: string | null;
  deviceHostname: string | null;
  contactHint: string | null;
  hasConversation: boolean;
}

/** Where the conversation of a continued or merged request carries on. */
export interface TicketContinuedAs {
  ticketId: string;
  ticketNumber: string | null;
}

interface TicketKey { id: string; orgId: string }
type DeviceAxes = Pick<AuthContext, 'allowedSiteIds' | 'allowedDeviceIds'>;

/** The site and exact-device axes RLS does not enforce (see ./siteScope). */
function originDeviceVisible(axes: DeviceAxes): SQL[] {
  const conditions: SQL[] = [];
  if (axes.allowedDeviceIds) {
    conditions.push(axes.allowedDeviceIds.length > 0 ? inArray(devices.id, axes.allowedDeviceIds) : sql`false`);
  }
  if (axes.allowedSiteIds) {
    conditions.push(axes.allowedSiteIds.length > 0 ? inArray(devices.siteId, axes.allowedSiteIds) : sql`false`);
  }
  return conditions;
}

function assistBlocksQuery(tickets: readonly TicketKey[], axes: DeviceAxes) {
  const ticketIds = [...new Set(tickets.map((t) => t.id))];
  const orgIds = [...new Set(tickets.map((t) => t.orgId))];
  return db
    .select({
      ticketId: assistRequests.ticketId,
      orgId: assistRequests.orgId,
      entryPoint: assistRequests.entryPoint,
      wantsPerson: assistRequests.wantsPerson,
      blocking: assistRequests.blocking,
      ownerDisplayName: assistRequests.ownerDisplayName,
      contactHint: assistRequests.contactHint,
      aiSessionId: assistRequests.aiSessionId,
      foldedIntoRequestId: assistRequests.foldedIntoRequestId,
      deviceHostname: devices.hostname,
      // Non-null when the caller may see the origin computer (the join below).
      originVisible: devices.id,
      // Non-null when the linked session is in the request's org and on its
      // origin computer: the conversation route serves only that binding.
      conversationSessionId: aiSessions.id,
    })
    .from(assistRequests)
    .leftJoin(devices, and(
      eq(devices.id, assistRequests.originDeviceId),
      eq(devices.orgId, assistRequests.orgId),
      ...originDeviceVisible(axes),
    ))
    .leftJoin(aiSessions, and(
      eq(aiSessions.id, assistRequests.aiSessionId),
      eq(aiSessions.orgId, assistRequests.orgId),
      eq(aiSessions.deviceId, assistRequests.originDeviceId),
    ))
    .where(and(inArray(assistRequests.ticketId, ticketIds), inArray(assistRequests.orgId, orgIds)));
}

/**
 * One batched lookup for a page of tickets (never a query per row). `folded`
 * stays server-side: it only says whether `loadContinuedAs` has work to do.
 */
export async function loadAssistBlocks(
  tickets: readonly TicketKey[],
  axes: DeviceAxes,
): Promise<Map<string, { block: TicketAssistBlock; folded: boolean }>> {
  const out = new Map<string, { block: TicketAssistBlock; folded: boolean }>();
  if (tickets.length === 0) return out;
  const orgByTicket = new Map(tickets.map((t) => [t.id, t.orgId]));
  const rows = await assistBlocksQuery(tickets, axes);
  for (const row of rows) {
    // The batch filters ticket ids and org ids separately; keep only the pair.
    if (orgByTicket.get(row.ticketId) !== row.orgId) continue;
    out.set(row.ticketId, {
      block: {
        entryPoint: row.entryPoint,
        // The same rule as `wantsPersonCondition`: only a live (unfolded) row
        // wants a person; a folded row's request continues on another ticket.
        wantsPerson: row.wantsPerson && row.foldedIntoRequestId === null,
        blocking: row.blocking,
        ownerDisplayName: row.ownerDisplayName,
        deviceHostname: row.deviceHostname,
        contactHint: row.contactHint,
        // The link is offered only when the conversation route would serve it.
        hasConversation: row.aiSessionId !== null && row.originVisible !== null && row.conversationSessionId !== null,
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

/** Matches the helper side's bound on a fold chain (services/assistRequests/access.ts). */
const MAX_FOLD_HOPS = 64;

/**
 * For the old ticket of a continued or merged request: the live ticket at the
 * head of its fold chain. `canSee` applies the ticket route's own access
 * checks, so a head the caller cannot open is reported as null.
 */
export async function loadContinuedAs(
  ticket: TicketKey,
  canSee: (ticketId: string) => Promise<{ id: string; internalNumber: string | null; ticketNumber: string | null } | null>,
): Promise<TicketContinuedAs | null> {
  const [head] = await db.execute<{ ticket_id: string }>(sql`
    WITH RECURSIVE chain(id, ticket_id, parent, depth) AS (
      SELECT id, ticket_id, folded_into_request_id, 0 FROM assist_requests
        WHERE ticket_id = ${ticket.id} AND org_id = ${ticket.orgId}
      UNION ALL
      SELECT ar.id, ar.ticket_id, ar.folded_into_request_id, chain.depth + 1
        FROM chain JOIN assist_requests ar ON ar.id = chain.parent
        WHERE chain.depth < ${MAX_FOLD_HOPS}
    )
    SELECT ticket_id FROM chain WHERE parent IS NULL AND depth > 0 LIMIT 1
  `);
  if (!head || head.ticket_id === ticket.id) return null;
  const visible = await canSee(head.ticket_id);
  if (!visible) return null;
  return { ticketId: visible.id, ticketNumber: visible.internalNumber ?? visible.ticketNumber ?? null };
}
