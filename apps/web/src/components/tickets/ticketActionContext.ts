// The open ticket's `runAction`: a message that arrives when the ticket is no
// longer on screen names it. Without a ticket around it, `runAction` as it is.
import { createContext, useCallback, useContext, useMemo, useRef, type RefObject } from 'react';
import { runAction as run, type RunActionOptions } from '../../lib/runAction';
import { ticketDisplayNumber, type TicketDetail } from './ticketConfig';
import type { TFunction } from './ticketWorkbenchTypes';

export type RunAction = <T = unknown>(options: RunActionOptions<T>) => Promise<T>;

/**
 * Called when something starts. What it returns is put on its messages when
 * they are shown: by then another ticket, or the board, can be on screen.
 */
export type MessageText = () => (message: string) => string;

const asItIs: MessageText = () => (message) => message;
const TicketActionContext = createContext<{ runAction: RunAction; messageText: MessageText }>({ runAction: run, messageText: asItIs });
export const TicketActionProvider = TicketActionContext.Provider;

/** For what a ticket draws: use it in place of `runAction`. */
export const useTicketAction = (): RunAction => useContext(TicketActionContext).runAction;
/** For a message that does not come from `useTicketAction`. */
export const useTicketMessageText = (): MessageText => useContext(TicketActionContext).messageText;

/** The value of the provider, for the one that draws the ticket. */
export function useTicketMessages({ ticketId, ticket, onScreenId, t }: {
  ticketId: string;
  ticket: TicketDetail | null;
  /** The ticket on screen as of now; null once the view is gone. */
  onScreenId: RefObject<string | null>;
  t: TFunction;
}): { runAction: RunAction; messageText: MessageText } {
  const numbers = useRef(new Map<string, string>());
  if (ticket) numbers.current.set(ticket.id, ticketDisplayNumber(ticket));
  const messageText = useCallback<MessageText>(() => {
    const named = numbers.current.get(ticketId);
    return (message: string) => (onScreenId.current === ticketId || !named ? message : t('tickets:ticketRecord.message', { number: named, message }));
  }, [ticketId, onScreenId, t]);
  const runAction = useCallback<RunAction>((options) => run({ ...options, toastText: messageText() }), [messageText]);
  return useMemo(() => ({ runAction, messageText }), [runAction, messageText]);
}
