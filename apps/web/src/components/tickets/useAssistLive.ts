import { useEffect, useLayoutEffect, useRef } from 'react';
import type { AssistLiveEnd } from '../../lib/assistLiveSession';
import { carriedFromTicket, useTicketSessionStore } from '../../stores/ticketSessionStore';
import type { TicketDetail } from './ticketConfig';

export {
  ASSIST_LIVE_HEARTBEAT_MS,
  ASSIST_LIVE_FEED_MS,
  ASSIST_LIVE_TTL_MS,
  ASSIST_LIVE_HIDDEN_MS,
  ASSIST_LIVE_HEARTBEAT_TIMEOUT_MS,
  type AssistLiveEnd,
} from '../../lib/assistLiveSession';

export type AssistLiveTicket = TicketDetail;

export interface AssistLive {
  /** The ticket is one a technician can join: a live Assist request that is not closed. */
  available: boolean;
  joined: boolean;
  /** A join for this ticket is in flight. */
  joining: boolean;
  /** Set when the joined state ended by itself; cleared on the next join. */
  error: AssistLiveEnd | null;
  /** With `presence_taken`: the technician who joined. */
  takenBy: string | null;
  /** While joined: the technician this join took over from, if any. */
  tookOverFrom: string | null;
  heldBy: string | null;
  elsewhere: { id: string; number: string } | null;
  elsewhereUnknown?: boolean;
  carried: boolean;
  takeOver(): Promise<void>;
  switchHere(): Promise<void>;
  keepOpen(): void;
  join: () => Promise<void>;
  leave: () => Promise<void>;
}

/** The session owns the claim and timers. The page registers reloadFeed via
 * useTicketOnScreen and reloads the full ticket after a refused join. */
export function useAssistLive({ ticketId, ticket, reloadTicket }: {
  ticketId: string;
  ticket: AssistLiveTicket | null;
  reloadFeed: () => Promise<unknown> | unknown;
  reloadTicket?: () => void;
}): AssistLive {
  const current = ticket?.id === ticketId ? ticket : null;
  const available = Boolean(current?.assist) && current?.status !== 'closed';
  const joined = useTicketSessionStore(s => s.claimed === ticketId);
  const carried = useTicketSessionStore(s => s.carried?.ticketId === ticketId);
  const live = useTicketSessionStore(s => s.live.ticketId === ticketId ? s.live : null);
  const joining = live?.phase === 'joining';
  const reload = useRef<{ ticketId: string; reloadTicket?: () => void } | null>(null);
  useLayoutEffect(() => {
    reload.current = { ticketId, reloadTicket };
    return () => { reload.current = null; };
  }, [ticketId, reloadTicket]);

  // End a closed or detached request immediately, without waiting for renewal.
  useEffect(() => {
    if (!current || (!joined && !joining)) return;
    const { endLive } = useTicketSessionStore.getState();
    if (current.mergedIntoTicketId) endLive(ticketId, 'ticket_merged');
    else if (current.continuedAs?.ticketId) endLive(ticketId, 'ticket_continued');
    else if (current.status === 'closed') endLive(ticketId, 'ticket_closed');
    else if (!current.assist) endLive(ticketId, 'not_assist_ticket');
  }, [current, ticketId, joined, joining]);

  async function join(options?: { takeover?: boolean; switchTicket?: boolean }) {
    const session = useTicketSessionStore.getState();
    if (!available || session.claimed === ticketId || joining) return;
    if (options) await session.join(ticketId, options);
    else await session.join(ticketId);
    const result = useTicketSessionStore.getState();
    if (reload.current?.ticketId !== ticketId) return;
    // Held and elsewhere are answers, not a changed ticket: only an ended join
    // (closed, no longer an Assist request, no access) reloads the page.
    if (result.live.ticketId === ticketId && result.live.phase === 'ended') {
      reload.current.reloadTicket?.();
    }
  }

  return {
    available, joined, joining, carried,
    error: live?.end ?? null,
    takenBy: live?.end === 'presence_taken' ? live.holderName : null,
    heldBy: live?.phase === 'held' ? live.holderName : null,
    tookOverFrom: live?.tookOverFrom ?? null,
    elsewhere: live?.elsewhere ?? null,
    elsewhereUnknown: live?.phase === 'elsewhere' && !live.elsewhere,
    join: () => join(),
    takeOver: () => join({ takeover: true }),
    switchHere: () => join({ switchTicket: true }),
    leave: async () => {
      const session = useTicketSessionStore.getState();
      if (session.claimed === ticketId) await session.leave();
    },
    keepOpen: () => {
      if (current) useTicketSessionStore.getState().carry(carriedFromTicket(current), { open: true });
    },
  };
}
