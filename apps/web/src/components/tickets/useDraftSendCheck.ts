import { useCallback, useRef, useState } from 'react';
import { readForCheck, readUntilAnswered, type CheckState, type OutcomeCheck } from '../../lib/outcomeCheck';
import { lostMessageOf, rememberUnsettled } from '../../stores/ticketSessionStore';
import { wasStored, type LostMessage } from '../../stores/ticketSent';
import type { TicketDetail } from './ticketConfig';

/** `missing`: it is not in the conversation. `notKnown`: that may not be read. */
export type DraftSendResult = 'sent' | 'missing' | 'notKnown';

/**
 * After Send at a draft of the assistant without an answer: looks in the
 * conversation, as for a reply from the box. It goes on when the person has
 * gone to another ticket; the message then names this one.
 */
export function useDraftSendCheck(ticketId: string) {
  const [states, setStates] = useState<Record<string, CheckState>>({});
  const checks = useRef(new Map<string, OutcomeCheck<unknown>>());
  /** Call it at the press: what stands in the conversation by then is not this reply. */
  const begin = useCallback((content: string) => lostMessageOf(ticketId, { content, isPublic: true, attachmentIds: [] }), [ticketId]);
  const look = useCallback(async (draftId: string, lost: LostMessage): Promise<DraftSendResult> => {
    const check = readUntilAnswered(
      () => readForCheck<TicketDetail>(`/tickets/${ticketId}`),
      (state) => setStates((prev) => ({ ...prev, [draftId]: state })),
      (read) => wasStored(lost, read),
    );
    checks.current.set(draftId, check);
    const answer = await check.answer;
    checks.current.delete(draftId);
    setStates(({ [draftId]: _over, ...rest }) => rest);
    if (answer && wasStored(lost, answer.value)) return 'sent';
    // The person can type the same words into the reply box: that press looks first.
    rememberUnsettled(ticketId, lost);
    return answer ? 'missing' : 'notKnown';
  }, [ticketId]);
  const retry = useCallback((draftId: string) => checks.current.get(draftId)?.retry(), []);
  const isLooking = useCallback((draftId: string) => checks.current.has(draftId), []);
  return { states, begin, look, retry, isLooking };
}
