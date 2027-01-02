import { REQUEST_TEXT_MAX, useRequestsStore } from '../requests/requestsStore';
import { useChatStore, withProposalCard } from '../stores/chatStore';
import { draftFromChat, personWrote } from './draftFromChat';
import { newProposalCard, PROPOSAL_SUBJECT_MAX, type ProposalCardState } from './requestProposal';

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

/** Change a card where it is: in the conversation on screen, or in one left behind. */
function patch(id: string, change: Partial<ProposalCardState>): void {
  const changed = (cards: Record<string, ProposalCardState>) => ({ ...cards, [id]: { ...cards[id]!, ...change } });
  useChatStore.setState((s) => {
    if (s.proposals[id]) return { proposals: changed(s.proposals) };
    const held = Object.entries(s.parked).find(([, c]) => c.proposals[id]);
    if (!held) return {};
    const [key, c] = held;
    return { parked: { ...s.parked, [key]: { ...c, proposals: changed(c.proposals) } } };
  });
}

const card = (id: string): ProposalCardState | undefined => useChatStore.getState().proposals[id];

/** The text can change: shown, not sending, and no send whose outcome is unknown. */
export function proposalEditable(c: ProposalCardState): boolean {
  return c.status === 'shown' && !c.sending && !c.locked && !c.detached;
}

/** Errors after which the request may exist: the text is fixed from then on. */
const OUTCOME_UNKNOWN = new Set(['network', 'maybe_sent']);

export function editProposal(id: string): void {
  const c = card(id);
  if (c && proposalEditable(c)) patch(id, { editing: true });
}

export function setProposalText(id: string, change: Partial<Pick<ProposalCardState, 'subject' | 'summary'>>): void {
  const c = card(id);
  if (c && proposalEditable(c)) patch(id, change);
}

/** Not now: the card goes away for this chat and nothing is filed. */
export function dismissProposal(id: string): void {
  if (card(id)?.status === 'shown' && !card(id)?.sending) patch(id, { status: 'dismissed' });
}

/**
 * Send: one request per card. A second press while sending does nothing; a
 * failure keeps the text and the nonce, so Try again cannot file twice.
 * `onSent` opens the new request's thread, if the card's conversation is still on screen.
 */
export async function sendProposal(id: string, onSent: (requestId: string) => void): Promise<void> {
  const current = card(id);
  if (!current || current.status !== 'shown' || current.sending || current.detached || !proposalReady(current)) return;
  patch(id, { sending: true, error: null });
  const outcome = await useRequestsStore.getState().sendFromChat({
    subject: current.subject,
    text: current.summary,
    wantsPerson: current.proposal.wantsPerson,
    sessionId: current.sessionId,
    clientNonce: current.clientNonce,
  });
  if (!outcome.ok) {
    patch(id, {
      sending: false,
      error: outcome.error,
      locked: current.locked || OUTCOME_UNKNOWN.has(outcome.error),
      detached: outcome.error === 'gone',
    });
    return;
  }
  patch(id, { sending: false, error: null, editing: false, status: 'sent', requestId: outcome.request.id });
  // Left behind, the card says so when the person comes back.
  if (card(id)) onSent(outcome.request.id);
}

/**
 * The chat could not be attached: start the send form with the card's
 * summary (ahead of any text already in the form, unless it is in there from
 * an earlier press) and its wantsPerson.
 */
export function proposalToSendForm(id: string): void {
  const c = card(id);
  if (!c) return;
  const requests = useRequestsStore.getState();
  const current = requests.draft.text;
  requests.setDraft({
    text: current.includes(c.summary) ? current : current.trim() ? `${c.summary}\n\n${current}` : c.summary,
    ...(c.proposal.wantsPerson ? { wantsPerson: true } : {}),
  });
  requests.show({ kind: 'form' });
}

/**
 * Talk to a person (Task 31). With something the person wrote in a chat that
 * has a session, add a card drafted from the chat (`draftFromChat`, wanting a
 * person), bound to that chat like a card from the stream and open for
 * editing; a press while that card is still open focuses it instead. Otherwise
 * start the send form wanting a person. No model call, and nothing is sent
 * until the person presses Send. The caller moves to the Requests tab for
 * `form`.
 */
export function talkToPerson(): { kind: 'card'; proposalId: string } | { kind: 'form' } {
  const chat = useChatStore.getState();
  const sessionId = chat.sessionId;
  if (sessionId && personWrote(chat.messages)) {
    // A detached card (its chat could not be attached) no longer counts as open.
    const open = Object.values(chat.proposals).find(
      (c) => c.origin === 'talk' && c.sessionId === sessionId && c.status === 'shown' && !c.detached,
    );
    if (open) {
      const id = open.proposal.proposalId;
      patch(id, { focusRequest: open.focusRequest + 1 });
      return { kind: 'card', proposalId: id };
    }
    const proposal = { proposalId: crypto.randomUUID(), ...draftFromChat(chat.messages), wantsPerson: true };
    const created: ProposalCardState = { ...newProposalCard(proposal, sessionId, 'talk'), editing: true, focusRequest: 1 };
    useChatStore.setState((s) => withProposalCard(s, created));
    return { kind: 'card', proposalId: proposal.proposalId };
  }
  const requests = useRequestsStore.getState();
  requests.setDraft({ wantsPerson: true });
  requests.show({ kind: 'form', focus: true });
  return { kind: 'form' };
}

/** The card took the focus Talk to a person asked for; a remount takes none. */
export function proposalFocused(id: string): void {
  if (card(id)?.focusRequest) patch(id, { focusRequest: 0 });
}
