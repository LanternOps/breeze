import type { AssistRequestsUnread } from '@breeze/shared';
import { and, eq, isNull, sql } from 'drizzle-orm';
import { db } from '../../db';
import { assistRequests, tickets } from '../../db/schema';
import { ownedRequestConditions, type RequestDevice, type RequestPrincipal } from './access';
import { assistRevisionSql } from './revisions';

export async function getAssistRequestsUnread(device: RequestDevice, principal: RequestPrincipal): Promise<AssistRequestsUnread> {
  // Keep all owned rows in the digest. Only visible heads have a matching ticket for the badge and list.
  const [summary] = await db.select({
    revision: assistRevisionSql(),
    open: sql<number>`count(*) filter (where ${tickets.status} in ('new', 'open', 'on_hold', 'pending'))::int`,
    unread: sql<AssistRequestsUnread['unread']>`coalesce(jsonb_agg(
      jsonb_build_object('id', ${assistRequests.id}, 'activitySeq', ${assistRequests.staffActivitySeq}::text)
      order by ${assistRequests.id}
    ) filter (where ${tickets.id} is not null and ${assistRequests.staffActivitySeq} > ${assistRequests.readSeq}), '[]'::jsonb)`,
  }).from(assistRequests).leftJoin(tickets, and(
    eq(tickets.id, assistRequests.ticketId), eq(tickets.orgId, assistRequests.orgId),
    isNull(assistRequests.foldedIntoRequestId), isNull(tickets.deletedAt), isNull(tickets.mergedIntoTicketId),
  )).where(ownedRequestConditions(device, principal)).groupBy(assistRequests.ownerKey);

  if (!summary) return { count: 0, open: 0, unread: [] };
  return { ...summary, count: summary.unread.length };
}
