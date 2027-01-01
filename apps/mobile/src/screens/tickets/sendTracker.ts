import type { SaveFailure } from './saveFailure';

/**
 * Sends that are on their way, kept outside the screens.
 *
 * A technician can leave a ticket during a slow send and open it again. The
 * new screen shows the draft, which is the text being sent, so it has to know
 * that it must not send it a second time, and when it has arrived.
 */
export type SendResult =
  | { ok: true; sent: string; createdId?: string }
  | { ok: false; failure?: SaveFailure };

const inFlight = new Set<string>();
const listeners = new Map<string, Set<(result: SendResult) => void>>();

export const commentSendKey = (owner: string | null, ticketId: string): string =>
  `comment:${owner ?? ''}:${ticketId}`;
export const newTicketSendKey = (owner: string | null): string => `ticket:${owner ?? ''}`;

export function isSending(key: string): boolean {
  return inFlight.has(key);
}

/** False when that send is already on its way: also the lock against a second tap. */
export function beginSend(key: string): boolean {
  if (inFlight.has(key)) return false;
  inFlight.add(key);
  return true;
}

export function endSend(key: string, result: SendResult): void {
  if (!inFlight.delete(key)) return;
  for (const listener of [...(listeners.get(key) ?? [])]) listener(result);
}

export function onSendEnd(key: string, listener: (result: SendResult) => void): () => void {
  const set = listeners.get(key) ?? new Set();
  set.add(listener);
  listeners.set(key, set);
  return () => {
    set.delete(listener);
    if (set.size === 0 && listeners.get(key) === set) listeners.delete(key);
  };
}
