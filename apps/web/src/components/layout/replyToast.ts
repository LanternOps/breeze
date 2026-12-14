import { hashFor } from '../tickets/ticketsPageHash';

export const REPLY_TOAST_BURST_MS = 60_000;

export type ReplyFields = {
  reason?: string;
  ticketId?: string;
  commentId?: string;
};

type Arrival = ReplyFields & { type: string; title: string; read: boolean; href?: string };

export function replyHref({ type, reason, ticketId, commentId }: ReplyFields & { type: string }) {
  if (type !== 'ticket' || reason !== 'requester_reply' || !ticketId) return undefined;
  return '/tickets' + hashFor({ selection: ticketId, comment: commentId ?? null });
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
