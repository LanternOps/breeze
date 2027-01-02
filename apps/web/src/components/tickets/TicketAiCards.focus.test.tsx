/** Where the focus goes when a press takes an AI card, or its button, away. */
import { act, fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import TicketAiCards from './TicketAiCards';
import type { TicketAiDraft, TicketReplyState } from './ticketWorkbenchTypes';

const review: TicketReplyState = {
  mode: 'review', offeredIntentId: 'int-1', viewerApprovalRequestId: 'apr-1', canSendAsAi: true,
  recipient: 'pat@example.com', disclosureLine: null, lastHold: null,
};
const draft = (kind: TicketAiDraft['kind'], replyState?: TicketReplyState): TicketAiDraft =>
  ({ id: `d-${kind}`, kind, content: 'Hello', editedBody: null, createdAt: '2026-12-04T00:00:00Z', runId: null, replyState });
const reply = draft('reply');
const note = draft('resolution_note');
const triage = { modelVersion: 'm', confidence: 0.9, priority: 'high', categoryId: null, categoryName: null, reasons: [] };
const handlers = {
  setDraftContent: vi.fn(), sendAiDraft: vi.fn(), sendAiDraftAsAi: vi.fn(), discardAiDraft: vi.fn(),
  applyTriageSuggestion: vi.fn(), rejectTriageSuggestion: vi.fn(), postAiProposalNote: vi.fn(),
};
const START = {
  triageSuggestion: null, triageLoading: false, applyingTriage: false, rejectingTriage: false, aiDrafts: [] as TicketAiDraft[], draftContent: {},
  sendingDraftId: null, discardingDraftId: null, sendingAsAiId: null, aiSendOutcome: {}, aiProposal: null, postingProposal: false, ...handlers,
};

function draw(first: Record<string, unknown>) {
  const page = (ai: Record<string, unknown>) => (
    <main>
      <h1>A ticket</h1>
      <TicketAiCards config={null} categories={[]} ai={{ ...START, ...ai } as never} />
      <button type="button">Other</button>
    </main>
  );
  const view = render(page(first));
  return (ai: Record<string, unknown>) => view.rerender(page(ai));
}
/** As the keyboard does it: the button has the focus when it is pressed. */
const press = (testId: string) => {
  const button = screen.getByTestId(testId);
  act(() => button.focus());
  fireEvent.click(button);
  return button;
};

describe('the focus after a press on an AI card', () => {
  it.each(['apply', 'reject'])('triage %s: goes to the card that stands there now', (action) => {
    const to = draw({ triageSuggestion: triage, aiDrafts: [reply] });
    press(`ticket-triage-${action}`);
    to({ aiDrafts: [reply] });
    expect(screen.getByTestId('ticket-ai-draft-reply')).toHaveFocus();
  });

  it.each(['send', 'discard'])('%s: goes to the next draft', (action) => {
    const to = draw({ triageSuggestion: triage, aiDrafts: [reply, note] });
    press(`ticket-ai-draft-reply-${action}`);
    to({ triageSuggestion: triage, aiDrafts: [note] });
    expect(screen.getByTestId('ticket-ai-draft-resolution_note')).toHaveFocus();
  });

  it('the last card: goes to the card before it', () => {
    const to = draw({ triageSuggestion: triage, aiDrafts: [note] });
    press('ticket-ai-draft-resolution_note-discard');
    to({ triageSuggestion: triage });
    expect(screen.getByRole('group', { name: 'Suggested triage' })).toHaveFocus();
  });

  it('the only card: goes to the heading of the ticket', () => {
    const to = draw({ aiDrafts: [reply] });
    press('ticket-ai-draft-reply-send');
    to({});
    expect(screen.getByRole('heading', { level: 1 })).toHaveFocus();
  });

  it('a note that was posted: its card goes too', () => {
    const to = draw({ aiProposal: { runId: 'r', proposal: { summary: 'Sum' } }, aiDrafts: [reply] });
    const button = press('ai-agent-run-triage-post-note');
    to({ aiProposal: { runId: 'r', proposal: { summary: 'Sum' } }, postingProposal: true, aiDrafts: [reply] });
    // Switched off while it posts: the card is still there, and nothing moves yet.
    expect(button).toHaveAttribute('aria-disabled', 'true');
    expect(button).toHaveFocus();
    expect(screen.getByTestId('ticket-ai-draft-reply')).not.toHaveFocus();
    to({ aiDrafts: [reply] });
    expect(screen.getByTestId('ticket-ai-draft-reply')).toHaveFocus();
  });

  it('a reply approved for the AI stays as a card, and has the focus when its button is switched off', () => {
    const to = draw({ aiDrafts: [draft('reply', review)] });
    press('ticket-ai-draft-reply-send-as-ai');
    to({ aiDrafts: [draft('reply', { ...review, canSendAsAi: false })], aiSendOutcome: { 'd-reply': { kind: 'pending' } } });
    expect(screen.getByTestId('ticket-ai-draft-reply')).toHaveFocus();
  });

  it.each([
    ['ticket-ai-draft-reply-send', { sendingDraftId: 'd-reply' }],
    ['ticket-ai-draft-reply-discard', { discardingDraftId: 'd-reply' }],
    ['ticket-ai-draft-reply-send-as-ai', { sendingAsAiId: 'd-reply' }],
    ['ticket-triage-apply', { applyingTriage: true }],
    ['ticket-triage-reject', { rejectingTriage: true }],
  ])('%s: a press that fails leaves the focus on the button, which is not switched off meanwhile', (testId, busy) => {
    const shown = { triageSuggestion: triage, aiDrafts: [draft('reply', review)] };
    const to = draw(shown);
    const button = press(testId);
    to({ ...shown, ...busy });
    // A browser takes the focus from a button that is `disabled`.
    expect(button).toHaveAttribute('aria-disabled', 'true');
    expect(button).toBeEnabled();
    to(shown);
    expect(button).toHaveFocus();
  });

  it('while one press runs, no second one starts', () => {
    vi.clearAllMocks();
    draw({
      triageSuggestion: triage, applyingTriage: true, aiDrafts: [draft('reply', review)], sendingDraftId: 'd-reply',
    });
    for (const id of ['ticket-triage-apply', 'ticket-triage-reject', 'ticket-ai-draft-reply-send', 'ticket-ai-draft-reply-discard', 'ticket-ai-draft-reply-send-as-ai']) press(id);
    for (const handler of Object.values(handlers)) expect(handler).not.toHaveBeenCalled();
  });

  it('leaves the focus where the person went meanwhile', () => {
    const to = draw({ aiDrafts: [reply, note] });
    press('ticket-ai-draft-reply-send');
    act(() => screen.getByRole('button', { name: 'Other' }).focus());
    to({ aiDrafts: [note] });
    expect(screen.getByRole('button', { name: 'Other' })).toHaveFocus();
  });
});

// Measured in a browser at 360 px: the recipient, the disclosure line and the proposal pushed the ticket sideways.
it('a long word in any card breaks', () => {
  draw({ aiDrafts: [draft('reply', review)] });
  expect(screen.getByTestId('ticket-ai-cards')).toHaveClass('[overflow-wrap:anywhere]');
});
