import { hashFor, parseQueueHash } from '../tickets/ticketsPageHash';

export const REPLY_TOAST_BURST_MS = 60_000;

export type ReplyFields = {
  reason?: string;
  ticketId?: string;
  commentId?: string;
};

type Arrival = ReplyFields & { type: string; title: string; read: boolean; href?: string };

const TICKETS_HASH = '/tickets#';

// The API stores `/tickets#<number>` on the bell row; its key is kept and the
// message anchor added. Any other stored link is left to the caller.
export function replyHref(
  { type, reason, ticketId, commentId, link }: ReplyFields & { type: string; link?: string },
) {
  if (type !== 'ticket' || reason !== 'requester_reply' || !ticketId) return undefined;
  if (link && !link.startsWith(TICKETS_HASH)) return undefined;
  const stored = link ? parseQueueHash(link.slice(TICKETS_HASH.length)) : null;
  if (stored?.comment) return link;
  return '/tickets' + hashFor({ selection: stored?.selection ?? ticketId, comment: commentId ?? null });
}

export function replyToastsFor(arrivals: Arrival[], ctx: {
  carriedTicketId: string | null;
  pageTicketId: string | null;
  lastToastAt: Map<string, number>;
  now: number;
}) {
  const toasts: { ticketId: string; title: string; href: string }[] = [];
  for (const row of arrivals) {
    const { ticketId, title } = row;
    const href = replyHref(row);
    if (!href || row.read || !ticketId || ticketId === ctx.carriedTicketId || ticketId === ctx.pageTicketId) continue;
    const last = ctx.lastToastAt.get(ticketId);
    if (last !== undefined && ctx.now - last < REPLY_TOAST_BURST_MS) continue;
    ctx.lastToastAt.set(ticketId, ctx.now);
    toasts.push({ ticketId, title, href: row.href ?? href });
  }
  return toasts;
}

// New unread reply rows per ticket. The list's badge counts a ticket's unread
// reply rows (the API's `unreadReplies`), so each row here adds one to it.
export function replyArrivalCounts(arrivals: Arrival[]) {
  const counts: Record<string, number> = {};
  for (const row of arrivals) {
    if (row.read || !row.ticketId || !replyHref(row)) continue;
    counts[row.ticketId] = (counts[row.ticketId] ?? 0) + 1;
  }
  return counts;
}
