import type { TicketComment, TicketDetail } from '../components/tickets/ticketConfig';

/** What other people did on a ticket since this person began to write a reply. */
export interface OthersNews {
  answer?: { name: string | null; at: string };
  /** The customer wrote: the latest message. */
  customer?: { at: string };
  status?: { status: string; name: string | null };
}

/** The ticket as it was when the person began to write. `ids` is null while no conversation was there to compare with. */
export interface WritingBase { ids: ReadonlySet<string> | null; status?: string; statusName?: string | null }

type Seen = Pick<TicketDetail, 'status' | 'statusName' | 'comments'>;

export const baseOf = (ticket: Seen | undefined): WritingBase => (ticket
  ? { ids: new Set((ticket.comments ?? []).map((comment) => comment.id)), status: ticket.status, statusName: ticket.statusName ?? null }
  : { ids: null });

const latest = (comments: TicketComment[]): TicketComment | undefined =>
  comments.reduce<TicketComment | undefined>((a, b) => (a && Date.parse(a.createdAt) > Date.parse(b.createdAt) ? a : b), undefined);

/**
 * `isCustomer` tells a message of the customer: that one is no second person who
 * answers, but news of its own. A status counts when somebody else set it and it is another one.
 */
export function newsSince(base: WritingBase, ticket: Seen, userId: string, isCustomer: (comment: TicketComment) => boolean): OthersNews | undefined {
  const { ids } = base;
  if (!ids) return undefined;
  const fresh = (ticket.comments ?? []).filter((comment) => !ids.has(comment.id) && !comment.deleted && !comment.mergedFromTicketId);
  const answer = latest(fresh.filter((comment) => comment.commentType === 'comment' && comment.isPublic && comment.userId !== userId && !isCustomer(comment)));
  const customer = latest(fresh.filter(isCustomer));
  const change = latest(fresh.filter((comment) => comment.commentType === 'status_change'));
  const moved = ticket.status !== base.status || (ticket.statusName ?? null) !== (base.statusName ?? null);
  const news: OthersNews = {
    ...(answer ? { answer: { name: answer.authorName?.trim() || null, at: answer.createdAt } } : {}),
    ...(customer ? { customer: { at: customer.createdAt } } : {}),
    ...(change && change.userId !== userId && moved ? { status: { status: ticket.status, name: ticket.statusName ?? null } } : {}),
  };
  return news.answer || news.customer || news.status ? news : undefined;
}

export const sameNews = (a: OthersNews | undefined, b: OthersNews | undefined): boolean => JSON.stringify(a) === JSON.stringify(b);
