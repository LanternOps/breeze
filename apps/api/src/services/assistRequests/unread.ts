import type { AssistRequestsUnread } from '@breeze/shared';
import { and, eq, isNull, sql } from 'drizzle-orm';
import { db } from '../../db';
import { assistRequests, tickets } from '../../db/schema';
import { ownedRequestConditions, type RequestDevice, type RequestPrincipal } from './access';
import { assistRevisionSql } from './revisions';

const UNREAD_LIST_LIMIT = 200;

export async function getAssistRequestsUnread(device: RequestDevice, principal: RequestPrincipal): Promise<AssistRequestsUnread> {
  const isUnread = sql`${tickets.id} is not null and ${assistRequests.staffActivitySeq} > ${assistRequests.readSeq}`;
  // All owned rows contribute to the digest. A visible ticket supplies the state for counts and list membership.
  const owned = db.select({
    id: assistRequests.id,
    entryPoint: assistRequests.entryPoint,
    readSeq: assistRequests.readSeq,
    ownerKey: assistRequests.ownerKey,
    staffActivitySeq: assistRequests.staffActivitySeq,
    foldedIntoRequestId: assistRequests.foldedIntoRequestId,
    status: tickets.status,
    isUnread: sql<boolean>`${isUnread}`.as('is_unread'),
    activityRank: sql`row_number() over (partition by (${isUnread})
      order by ${assistRequests.staffActivitySeq} desc, ${assistRequests.id})`.as('activity_rank'),
  }).from(assistRequests).leftJoin(tickets, and(
    eq(tickets.id, assistRequests.ticketId), eq(tickets.orgId, assistRequests.orgId),
    isNull(assistRequests.foldedIntoRequestId), isNull(tickets.deletedAt), isNull(tickets.mergedIntoTicketId),
  )).where(ownedRequestConditions(device, principal)).as('owned_requests');

  const [summary] = await db.select({
    revision: assistRevisionSql(owned),
    count: sql<number>`count(*) filter (where ${owned.isUnread})::int`,
    open: sql<number>`count(*) filter (where ${owned.status} in ('new', 'open', 'on_hold', 'pending'))::int`,
    unread: sql<AssistRequestsUnread['unread']>`coalesce(jsonb_agg(
      jsonb_strip_nulls(jsonb_build_object(
        'id', ${owned.id}, 'activitySeq', ${owned.staffActivitySeq}::text,
        'started', CASE WHEN ${owned.entryPoint} = 'technician' AND ${owned.readSeq} = 0 THEN true END))
      order by ${owned.activityRank}
    ) filter (where ${owned.isUnread} and ${owned.activityRank} <= ${UNREAD_LIST_LIMIT}), '[]'::jsonb)`,
  }).from(owned).groupBy(owned.ownerKey);

  return summary ?? { count: 0, open: 0, unread: [] };
}
