import { REQUEST_TEXT_MAX, useRequestsStore } from '../requests/requestsStore';
import { useChatStore } from '../stores/chatStore';
import { PROPOSAL_SUBJECT_MAX, type ProposalCardState } from './requestProposal';

/*
 * What the proposal card's buttons do (#13240 W07). The card's state lives in
 * the chat store, so a tab switch keeps Not now, a sent card and a send in
 * progress. Sending goes through the Requests store's create path.
 */

/** Edited text follows the send form's rules: some text, within the limits. */
export function proposalReady(card: ProposalCardState): boolean {
  return (
    card.subject.trim().length > 0 &&
    card.subject.length <= PROPOSAL_SUBJECT_MAX &&
    card.summary.trim().length > 0 &&
    card.summary.length <= REQUEST_TEXT_MAX
  );
}

function patch(id: string, change: Partial<ProposalCardState>): void {
  useChatStore.setState((s) => {
    const card = s.proposals[id];
    return card ? { proposals: { ...s.proposals, [id]: { ...card, ...change } } } : {};
  });
}

const card = (id: string): ProposalCardState | undefined => useChatStore.getState().proposals[id];

export function editProposal(id: string): void {
  if (card(id)?.status === 'shown' && !card(id)?.sending) patch(id, { editing: true });
}

export function setProposalText(id: string, change: Partial<Pick<ProposalCardState, 'subject' | 'summary'>>): void {
  if (card(id)?.sending) return;
  patch(id, change);
}

/** Not now: the card goes away for this chat and nothing is filed. */
export function dismissProposal(id: string): void {
  if (card(id)?.status === 'shown' && !card(id)?.sending) patch(id, { status: 'dismissed' });
}

/**
 * Send: one request per card. A second press while sending does nothing; a
 * failure keeps the text and the nonce, so Try again cannot file twice.
 * `onSent` opens the new request's thread.
 */
export async function sendProposal(id: string, onSent: (requestId: string) => void): Promise<void> {
  const current = card(id);
  if (!current || current.status !== 'shown' || current.sending || !proposalReady(current)) return;
  patch(id, { sending: true, error: null });
  const outcome = await useRequestsStore.getState().sendFromChat({
    subject: current.subject,
    text: current.summary,
    wantsPerson: current.proposal.wantsPerson,
    sessionId: current.sessionId ?? useChatStore.getState().sessionId,
    clientNonce: current.clientNonce,
  });
  if (!outcome.ok) {
    patch(id, { sending: false, error: outcome.error });
    return;
  }
  patch(id, { sending: false, error: null, editing: false, status: 'sent', requestId: outcome.request.id });
  onSent(outcome.request.id);
}
