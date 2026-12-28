import { aliasedTable, and, count, eq, inArray, isNotNull, not, sql } from 'drizzle-orm';
import { db } from '../../db';
import { ticketComments, tickets, userNotifications } from '../../db/schema';
import { requesterReplyDedupePrefix } from '../../services/requesterReplyNotifications';
import { commentAuthorRoleSql } from '../../services/ticketCommentProvenance';
import { escapeLike } from '../../utils/sql';

// Escape the producer's literal text. The variable part is a database UUID,
// whose canonical text contains no LIKE wildcards.
const [beforeId, afterId] = escapeLike(requesterReplyDedupePrefix('{id}')).split('{id}');

// A function, not a module constant: route tests mock the schema without this table.
const replyTicketId = () => sql<string>`split_part(${userNotifications.dedupeKey}, ':', 2)`;

function unreadReplies(userId: string) {
  return and(
    eq(userNotifications.userId, userId),
    eq(userNotifications.read, false),
    isNotNull(userNotifications.dedupeKey),
    sql`${userNotifications.dedupeKey} like (${beforeId} || '%' || ${afterId} || '%')`,
  );
}

export function unreadRepliesCondition(userId: string, unread: boolean) {
  const ids = sql`(select ${replyTicketId()} from ${userNotifications} where ${unreadReplies(userId)})`;
  return sql`cast(${tickets.id} as text) ${unread ? sql`in` : sql`not in`} ${ids}`;
}

export async function unreadReplyCounts(userId: string, ticketIds: string[]) {
  if (!ticketIds.length) return new Map<string, number>();
  const rows = await db.select({ id: replyTicketId(), unread: count() })
    .from(userNotifications)
    .where(and(unreadReplies(userId), inArray(replyTicketId(), ticketIds)))
    .groupBy(replyTicketId());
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
