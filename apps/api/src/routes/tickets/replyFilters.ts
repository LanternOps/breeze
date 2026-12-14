import { aliasedTable, and, count, eq, inArray, not, sql } from 'drizzle-orm';
import { db } from '../../db';
import { ticketComments, tickets, userNotifications } from '../../db/schema';
import { requesterReplyDedupePrefix } from '../../jobs/ticketRequesterReplyNotify';
import { commentAuthorRoleSql } from '../../services/ticketCommentProvenance';
import { escapeLike } from '../../utils/sql';

// Escape the producer's literal text. The variable part is a database UUID,
// whose canonical text contains no LIKE wildcards.
const [beforeId, afterId] = escapeLike(requesterReplyDedupePrefix('{id}')).split('{id}');

function unreadForTicket(userId: string) {
  return and(
    eq(userNotifications.userId, userId),
    eq(userNotifications.read, false),
    sql`${userNotifications.dedupeKey} like (${beforeId} || cast(${tickets.id} as text) || ${afterId + '%'})`,
  );
}

export function unreadRepliesCondition(userId: string, unread: boolean) {
  const hasUnread = sql`exists (select 1 from ${userNotifications} where ${unreadForTicket(userId)})`;
  return unread ? hasUnread : not(hasUnread);
}

export async function unreadReplyCounts(userId: string, ticketIds: string[]) {
  if (!ticketIds.length) return new Map<string, number>();
  const rows = await db.select({ id: tickets.id, unread: count() })
    .from(tickets)
    .innerJoin(userNotifications, unreadForTicket(userId))
    .where(inArray(tickets.id, ticketIds))
    .groupBy(tickets.id);
  return new Map(rows.map(row => [row.id, row.unread]));
}

export function waitingForTechnicianCondition(
  openStatuses: readonly (typeof tickets.$inferSelect.status)[],
  waiting: boolean,
) {
  const c = aliasedTable(ticketComments, 'reply_comment');
  const role = commentAuthorRoleSql(c, tickets);
  // No eligible comment means not waiting, including for the negative filter.
  const predicate = sql`(${inArray(tickets.status, [...openStatuses])} and coalesce((
    select ${role} from ${ticketComments} as ${c}
    where ${c.ticketId} = ${tickets.id} and ${c.isPublic} and ${c.deletedAt} is null
      and ${role} <> 'system'
    order by ${c.createdAt} desc, ${c.id} desc
    limit 1
  ) in ('requester', 'participant'), false))`;
  return waiting ? predicate : not(predicate);
}
