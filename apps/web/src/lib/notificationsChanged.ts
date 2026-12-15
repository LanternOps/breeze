/** Fired on `window` when something outside the bell changed the caller's
 *  notification rows (for example, opening a thread marks its replies read).
 *  The bell refetches; the event carries nothing. */
export const NOTIFICATIONS_CHANGED_EVENT = 'breeze:notifications-changed';

export function announceNotificationsChanged(): void {
  if (typeof window !== 'undefined') window.dispatchEvent(new Event(NOTIFICATIONS_CHANGED_EVENT));
}

/** Fired on `window` by the bell when new unread ticket-reply rows arrive.
 *  The detail maps each ticket id to its number of new rows, which is how the
 *  ticket list counts unread replies, so a listed row can raise its badge
 *  without refetching the list. */
export const TICKET_REPLIES_ARRIVED_EVENT = 'breeze:ticket-replies-arrived';

export type TicketReplyArrivals = Record<string, number>;

export function announceTicketRepliesArrived(counts: TicketReplyArrivals): void {
  if (typeof window === 'undefined' || Object.keys(counts).length === 0) return;
  window.dispatchEvent(new CustomEvent<TicketReplyArrivals>(TICKET_REPLIES_ARRIVED_EVENT, { detail: counts }));
}

/** Listens for {@link TICKET_REPLIES_ARRIVED_EVENT}; returns the unsubscribe. */
export function onTicketRepliesArrived(handler: (counts: TicketReplyArrivals) => void): () => void {
  const listener = (event: Event) => handler((event as CustomEvent<TicketReplyArrivals>).detail);
  window.addEventListener(TICKET_REPLIES_ARRIVED_EVENT, listener);
  return () => window.removeEventListener(TICKET_REPLIES_ARRIVED_EVENT, listener);
}
