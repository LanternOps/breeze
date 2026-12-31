import type { AssistRequestSummary } from '@breeze/shared';
import { and, desc, eq, isNull, sql, type SQL } from 'drizzle-orm';
import { db } from '../../db';
import { assistRequests, ticketComments, tickets, users } from '../../db/schema';
import { commentAuthorRoleSql } from '../ticketCommentProvenance';
import { startedBy, starterNameSql } from './startedBy';
import { ownedRequestConditions, type RequestDevice, type RequestPrincipal } from './access';

type RequestDetail = AssistRequestSummary & { activitySeq: string; ticketId: string; startedBy: ReturnType<typeof startedBy> };

async function summaries(device: RequestDevice, principal: RequestPrincipal, condition: SQL, limit: number) {
  const providerReplyAt = sql`case when ${commentAuthorRoleSql(ticketComments, tickets)} <> 'requester' then ${ticketComments.createdAt} end`;
  const latest = db.select({
    authorName: ticketComments.authorName,
    userId: ticketComments.userId,
    replyAt: providerReplyAt.mapWith(ticketComments.createdAt).as('provider_reply_at'),
    // Every visible comment contributes to activity, including a later requester reply.
    activityAt: sql`max(${ticketComments.createdAt}) over ()`.as('comment_activity_at'),
  }).from(ticketComments)
    .where(and(eq(ticketComments.ticketId, tickets.id), eq(ticketComments.commentType, 'comment'),
      eq(ticketComments.isPublic, true), isNull(ticketComments.deletedAt)))
    .orderBy(sql`${providerReplyAt} desc nulls last`, desc(ticketComments.id)).limit(1).as('latest_public_reply');
  const lastActivity = sql`greatest(${tickets.updatedAt}, ${latest.activityAt}, ${assistRequests.createdAt})`;
  const rows = await db.select({
    id: assistRequests.id, ticketId: assistRequests.ticketId, number: sql<string>`coalesce(${tickets.internalNumber}, ${tickets.ticketNumber})`,
    starterName: starterNameSql(sql`true`),
    subject: tickets.subject, status: tickets.status, createdAt: assistRequests.createdAt,
    lastActivityAt: lastActivity.mapWith(assistRequests.createdAt), lastReplyAt: latest.replyAt,
    lastReplyBy: sql<string | null>`case when ${latest.replyAt} is not null then coalesce(${latest.authorName}, ${users.name}) end`,
    activitySeq: assistRequests.staffActivitySeq, unread: sql<boolean>`${assistRequests.staffActivitySeq} > ${assistRequests.readSeq}`,
  }).from(assistRequests).innerJoin(tickets, eq(tickets.id, assistRequests.ticketId))
    .leftJoinLateral(latest, sql`true`)
    .leftJoin(users, eq(users.id, latest.userId))
    .where(and(ownedRequestConditions(device, principal), condition, isNull(tickets.deletedAt)))
    .orderBy(desc(lastActivity), desc(assistRequests.id)).limit(limit);
  return rows.map((row): RequestDetail => ({
    startedBy: startedBy(row.starterName),
    ticketId: row.ticketId, activitySeq: row.activitySeq.toString(),
    id: row.id, number: row.number, subject: row.subject,
    state: row.status === 'pending' ? 'waiting' : row.status === 'resolved' || row.status === 'closed' ? 'done' : 'open',
    createdAt: row.createdAt.toISOString(), lastActivityAt: row.lastActivityAt.toISOString(),
    unread: row.unread, lastReplyBy: row.lastReplyBy, lastReplyAt: row.lastReplyAt?.toISOString() ?? null,
  }));
}

function publicSummary({ activitySeq: _sequence, ticketId: _ticketId, ...summary }: RequestDetail) {
  return summary;
}

export async function listAssistRequests(device: RequestDevice, principal: RequestPrincipal) {
  return (await summaries(device, principal, isNull(assistRequests.foldedIntoRequestId), 50)).map(publicSummary);
}

export async function getOwnedRequestDetail(device: RequestDevice, principal: RequestPrincipal, id: string) {
  const [summary] = await summaries(device, principal, eq(assistRequests.id, id), 1);
  return summary ?? null;
}

export async function getOwnedRequestSummary(device: RequestDevice, principal: RequestPrincipal, id: string) {
  const detail = await getOwnedRequestDetail(device, principal, id);
  return detail && publicSummary(detail);
}
