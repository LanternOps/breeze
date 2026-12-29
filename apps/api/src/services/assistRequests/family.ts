import { and, eq, inArray, sql, type SQL } from 'drizzle-orm';
import { db } from '../../db';
import { aiSessions, assistRequests, devices, tickets } from '../../db/schema';
import type { AuthContext } from '../../middleware/auth';
import { ticketCounterpartScopeCondition } from '../../routes/tickets/siteScope';
import { starterNameSql } from './startedBy';
import { requestFamilyFrom } from './foldChain';

export interface TicketKey { id: string; orgId: string }
export type TicketFamilyScope = Pick<AuthContext, 'allowedSiteIds' | 'allowedDeviceIds' | 'scope' | 'partnerId'>;

export type TicketFamilyRow = Pick<typeof assistRequests.$inferSelect,
  'orgId' | 'ticketId' | 'entryPoint' | 'wantsPerson' | 'blocking' | 'ownerDisplayName' | 'contactHint' | 'foldedIntoRequestId'
> & {
  rootTicketId: string;
  starterName: string | null;
  requestId: string;
  depth: number;
  deviceHostname: string | null;
  conversationSessionId: string | null;
  ticketNumber: string | null;
  startedAt: string | null;
  sentAt: string;
};

/** Preserve the handoff cutoff at PostgreSQL timestamp precision. */
export const requestSentAtUtc = () =>
  sql<string>`to_char(${assistRequests.createdAt} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US')`;

/**
 * Primary and related conversations require a ticket the caller can open through the scoped ticket
 * lookup and an origin device in the caller's site and device scope. Each hop matches the root
 * request's organization, owner, device, install and ownership epoch. The result omits owner keys,
 * client nonces and read cursors. The route limits messages to the selected request's handoff
 * cutoff and audits the read before returning the response.
 */
export async function loadTicketRequestFamilies(
  roots: readonly TicketKey[], axes: TicketFamilyScope,
): Promise<TicketFamilyRow[]> {
  if (!roots.length) return [];
  const pairs = roots.map(({ id, orgId }) => sql`(${id}::uuid, ${orgId}::uuid)`);
  const family = requestFamilyFrom(sql`(t.id, t.org_id) IN (${sql.join(pairs, sql`, `)})
    AND EXISTS (SELECT 1 FROM readable_tickets WHERE id = t.id)`);
  const origin: SQL[] = [eq(devices.id, assistRequests.originDeviceId), eq(devices.orgId, assistRequests.orgId)];
  if (axes.allowedDeviceIds) origin.push(inArray(devices.id, axes.allowedDeviceIds));
  if (axes.allowedSiteIds) origin.push(inArray(devices.siteId, axes.allowedSiteIds));
  const reach = and(
    ticketCounterpartScopeCondition(axes),
    axes.scope === 'partner' ? sql`${tickets.partnerId} = ${axes.partnerId}::uuid` : undefined,
  );
  return db.execute<TicketFamilyRow>(sql`
    WITH RECURSIVE readable_tickets AS NOT MATERIALIZED (
      SELECT id, org_id, internal_number, ticket_number FROM tickets
      WHERE tickets.deleted_at IS NULL ${reach ? sql`AND ${reach}` : sql``}
    ), family AS (${family})
    SELECT family.root_ticket_id AS "rootTicketId", family.depth, family.id AS "requestId",
      CASE WHEN family.depth = 0 THEN ${starterNameSql(
        sql`EXISTS (SELECT 1 FROM readable_tickets rt WHERE rt.id = member.ticket_id AND rt.org_id = member.org_id)`,
        sql`family.root_ticket_id`,
      )} END AS "starterName",
      family.ticket_id AS "ticketId", family.org_id AS "orgId",
      coalesce(readable_tickets.internal_number, readable_tickets.ticket_number) AS "ticketNumber",
      assist_requests.entry_point AS "entryPoint", assist_requests.wants_person AS "wantsPerson",
      assist_requests.blocking, assist_requests.owner_display_name AS "ownerDisplayName",
      assist_requests.contact_hint AS "contactHint", family.folded_into_request_id AS "foldedIntoRequestId",
      devices.hostname AS "deviceHostname", ai_sessions.id AS "conversationSessionId",
      to_char(ai_sessions.created_at, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "startedAt",
      ${requestSentAtUtc()} AS "sentAt"
    FROM family
    JOIN assist_requests ON assist_requests.id = family.id
    JOIN readable_tickets ON readable_tickets.id = family.ticket_id AND readable_tickets.org_id = family.org_id
    LEFT JOIN devices ON ${and(...origin)}
    LEFT JOIN ai_sessions ON ${and(eq(aiSessions.id, assistRequests.aiSessionId),
      eq(aiSessions.orgId, assistRequests.orgId), eq(aiSessions.deviceId, devices.id))}
    ORDER BY ai_sessions.created_at DESC NULLS LAST, family.id
  `);
}
