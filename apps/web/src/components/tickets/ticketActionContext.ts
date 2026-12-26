// The open ticket's `runAction`: a message that arrives when the ticket is no
// longer on screen names it. Without a ticket around it, `runAction` as it is.
import { createContext, useCallback, useContext, useRef, type RefObject } from 'react';
import { runAction as run, type RunActionOptions } from '../../lib/runAction';
import { ticketDisplayNumber, type TicketDetail } from './ticketConfig';
import type { TFunction } from './ticketWorkbenchTypes';

export type RunAction = <T = unknown>(options: RunActionOptions<T>) => Promise<T>;

const TicketActionContext = createContext<RunAction | null>(null);
export const TicketActionProvider = TicketActionContext.Provider;

/** For what a ticket draws: use it in place of `runAction`. */
export const useTicketAction = (): RunAction => useContext(TicketActionContext) ?? run;

/**
 * `messageText()` is called when something starts, and what it returns when its
 * message is shown: by then another ticket, or the board, can be on screen.
 */
export function useTicketMessages({ ticketId, ticket, onScreenId, t }: {
  ticketId: string;
  ticket: TicketDetail | null;
  /** The ticket on screen as of now; null once the view is gone. */
  onScreenId: RefObject<string | null>;
  t: TFunction;
}): { messageText: () => (message: string) => string; runAction: RunAction } {
  const numbers = useRef(new Map<string, string>());
  if (ticket) numbers.current.set(ticket.id, ticketDisplayNumber(ticket));
  const messageText = useCallback(() => {
    const named = numbers.current.get(ticketId);
    return (message: string) => (onScreenId.current === ticketId || !named ? message : t('tickets:ticketRecord.message', { number: named, message }));
  }, [ticketId, onScreenId, t]);
  const runAction = useCallback<RunAction>((options) => run({ ...options, toastText: messageText() }), [messageText]);
  return { messageText, runAction };
}
