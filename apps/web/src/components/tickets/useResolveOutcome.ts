import { useCallback, useEffect, useRef, useState } from 'react';
import { readForCheck, readUntilAnswered, type CheckState, type OutcomeCheck } from '../../lib/outcomeCheck';
import type { TicketDetail } from './ticketConfig';

/** Somebody else resolved the ticket first; the name when it is known. */
export interface ResolveConflict { name: string | null }

/** The ticket carries another note than the one that was sent: the server kept what was there. An older API does not say. */
export const keptAnotherNote = (ticket: Partial<TicketDetail> | null | undefined, note: string): boolean =>
  ticket?.resolutionNote !== undefined && (ticket.resolutionNote ?? '').trim() !== note;

const ENDED = new Set(['resolved', 'closed']);
/** The name only decorates the message: it does not wait longer for it. */
const NAME_WAIT_MS = 3_000;

function resolverOf(ticket: TicketDetail): string | null {
  const change = ticket.comments
    ?.filter((comment) => comment.commentType === 'status_change' && ENDED.has(comment.newValue ?? '')
      && !ENDED.has(comment.oldValue ?? '')) // a resolved status that got another name
    .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt))
    .at(-1);
  return change?.authorName?.trim() || null;
}

const readTicket = (ticketId: string) => readForCheck<TicketDetail>(`/tickets/${ticketId}`).then((read) => read.data);

/** Who resolved it. Null when that cannot be read, or not soon. */
export function readResolver(ticketId: string): Promise<string | null> {
  let timer: ReturnType<typeof setTimeout>;
  const late = new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), NAME_WAIT_MS); });
  return Promise.race([readTicket(ticketId).then(resolverOf, () => null), late]).finally(() => clearTimeout(timer));
}

/**
 * What became of "Resolve" when no answer came, or when another person was
 * faster (#14905). A check goes on when the person goes to another ticket: its
 * message names the ticket then.
 */
export function useResolveOutcome(ticketId: string) {
  const [states, setStates] = useState<Readonly<Record<string, CheckState | undefined>>>({});
  const checks = useRef(new Map<string, OutcomeCheck<TicketDetail>>());
  const [conflict, setConflict] = useState<ResolveConflict | null>(null);
  useEffect(() => { setConflict(null); }, [ticketId]);

  /** `resolved`: with this note. `not_known`: this person may not read the ticket. */
  const check = useCallback(async (note: string): Promise<'resolved' | 'not_resolved' | 'not_known' | ResolveConflict> => {
    const mine = readUntilAnswered(() => readTicket(ticketId), (state) => setStates((all) => ({ ...all, [ticketId]: state })),
      (ticket) => ENDED.has(ticket.status));
    checks.current.set(ticketId, mine);
    const answer = await mine.answer;
    checks.current.delete(ticketId);
    setStates((all) => ({ ...all, [ticketId]: undefined }));
    if (!answer) return 'not_known';
    if (!ENDED.has(answer.value.status)) return 'not_resolved';
    return keptAnotherNote(answer.value, note) ? { name: resolverOf(answer.value) } : 'resolved';
  }, [ticketId]);
  const retry = useCallback(() => checks.current.get(ticketId)?.retry(), [ticketId]);

  return { checking: states[ticketId] ?? null, check, retry, conflict, setConflict };
}
