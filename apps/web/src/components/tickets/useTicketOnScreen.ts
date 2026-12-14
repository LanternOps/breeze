import { useLayoutEffect, useRef } from 'react';
import { useDockStore } from '../../stores/dockStore';
import { carriedFromTicket, useTicketSessionStore } from '../../stores/ticketSessionStore';
import type { TicketDetail } from './ticketConfig';

export function useTicketOnScreen(ticketId: string, reload: () => void, ticket?: TicketDetail | null): void {
  const reloadRef = useRef(reload);
  const ticketRef = useRef(ticket);

  // Layout cleanups run before the next layout effects, so a direct switch
  // still sees the previous ticket even if the next detail is already loaded.
  useLayoutEffect(() => {
    reloadRef.current = reload;
    ticketRef.current = ticket;
  }, [reload, ticket]);

  useLayoutEffect(() => {
    const unregister = useTicketSessionStore.getState().registerPage(ticketId, () => reloadRef.current());
    return () => {
      unregister();
      // `claimed`, not `live`: a refused join on another ticket rewrites `live`
      // while this ticket's claim keeps running.
      const { claimed, carry } = useTicketSessionStore.getState();
      const last = ticketRef.current;
      if (claimed === ticketId && last?.id === ticketId) {
        carry(carriedFromTicket(last), { open: useDockStore.getState().active === null });
      }
    };
  }, [ticketId]);
}
