import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const scrollWithinNearest = vi.hoisted(() => vi.fn());
vi.mock('@/lib/scrollWithin', () => ({ scrollWithinNearest }));

import TicketAiCards from './TicketAiCards';
import type { TicketAiDraft, TicketReplyState } from './ticketWorkbenchTypes';

const reviewState: TicketReplyState = {
  mode: 'review',
  offeredIntentId: 'int-1',
  viewerApprovalRequestId: 'apr-1',
  canSendAsAi: true,
  recipient: 'pat@customer.example',
  disclosureLine: 'This reply was written by an AI assistant and approved by a technician.',
  lastHold: null,
};

function draftWith(replyState?: TicketReplyState, editedBody: string | null = null): TicketAiDraft {
  return { id: 'draft-1', kind: 'reply', content: 'Hello Pat', editedBody, createdAt: '2026-12-04T00:00:00Z', runId: null, replyState };
}

function renderCards(draft: TicketAiDraft, aiOverrides: Record<string, unknown> = {}) {
  const sendAiDraftAsAi = vi.fn();
  const sendAiDraft = vi.fn();
  const ai = {
    triageSuggestion: null, triageLoading: false, applyingTriage: false, rejectingTriage: false,
    aiDrafts: [draft], draftContent: {} as Record<string, string>, setDraftContent: vi.fn(),
    sendingDraftId: null, discardingDraftId: null, sendingAsAiId: null, aiSendOutcome: {},
    aiProposal: null, postingProposal: false, sendAiDraft, sendAiDraftAsAi, discardAiDraft: vi.fn(),
    ...aiOverrides,
  };
  render(<TicketAiCards config={null} categories={[]} ai={ai as never} />);
  return { sendAiDraftAsAi, sendAiDraft };
}

describe('TicketAiCards reply card', () => {
  it('review mode shows Send as AI assistant with recipient and disclosure; draft mode does not', () => {
    const { sendAiDraftAsAi, sendAiDraft } = renderCards(draftWith(reviewState));
    const button = screen.getByTestId('ticket-ai-draft-reply-send-as-ai');
    expect(button.closest('.print\\:hidden')).not.toBeNull(); // An answer that nobody sent is not on paper.
    expect(button).toHaveTextContent('Send as AI assistant');
    expect(button).toBeEnabled();
    expect(screen.getByTestId('ticket-ai-draft-reply-recipient')).toHaveTextContent('To: pat@customer.example');
    expect(screen.getByTestId('ticket-ai-draft-reply-disclosure')).toHaveTextContent(reviewState.disclosureLine!);
    expect(screen.getByText('Sent as the AI assistant, approved by you')).toBeInTheDocument();
    expect(screen.getByTestId('ticket-ai-draft-reply-send')).toBeInTheDocument();

    fireEvent.click(button);
    // The displayed text is always sent, edited or not: the server compares it with what the offer pins.
    expect(sendAiDraftAsAi).toHaveBeenCalledWith(expect.objectContaining({ id: 'draft-1' }), 'Hello Pat');
    expect(sendAiDraft).not.toHaveBeenCalled();
  });

  it('a draft with a saved edit shows the edit and sends it, never the original', () => {
    const { sendAiDraftAsAi } = renderCards(draftWith(reviewState, 'Hello Pat, saved edit'));
    expect(screen.getByTestId('ticket-ai-draft-reply-content')).toHaveValue('Hello Pat, saved edit');
    fireEvent.click(screen.getByTestId('ticket-ai-draft-reply-send-as-ai'));
    expect(sendAiDraftAsAi).toHaveBeenCalledWith(expect.anything(), 'Hello Pat, saved edit');
  });

  it('sends the text being edited on the card', () => {
    const { sendAiDraftAsAi } = renderCards(draftWith(reviewState), { draftContent: { 'draft-1': 'Hello Pat, edited' } });
    fireEvent.click(screen.getByTestId('ticket-ai-draft-reply-send-as-ai'));
    expect(sendAiDraftAsAi).toHaveBeenCalledWith(expect.anything(), 'Hello Pat, edited');
  });

  it('draft mode has no AI send, recipient or disclosure', () => {
    renderCards(draftWith({ ...reviewState, mode: 'draft' }));
    expect(screen.queryByTestId('ticket-ai-draft-reply-send-as-ai')).toBeNull();
    expect(screen.queryByTestId('ticket-ai-draft-reply-recipient')).toBeNull();
    expect(screen.queryByTestId('ticket-ai-draft-reply-disclosure')).toBeNull();
    expect(screen.getByTestId('ticket-ai-draft-reply-send')).toBeInTheDocument();
  });

  it('no replyState leaves the card unchanged', () => {
    renderCards(draftWith(undefined));
    expect(screen.queryByTestId('ticket-ai-draft-reply-send-as-ai')).toBeNull();
    expect(screen.getByTestId('ticket-ai-draft-reply-send')).toBeInTheDocument();
  });

  it('is disabled with the notApprover hint when the viewer cannot approve; Send as me stays', () => {
    renderCards(draftWith({ ...reviewState, canSendAsAi: false }));
    expect(screen.getByTestId('ticket-ai-draft-reply-send-as-ai')).toBeDisabled();
    expect(screen.getByText("You can't approve this reply. Use Send as me.")).toBeInTheDocument();
    expect(screen.getByTestId('ticket-ai-draft-reply-send')).toBeEnabled();
  });

  it('after a successful approval (canSendAsAi now false) shows Approved, not the notApprover line', () => {
    renderCards(draftWith({ ...reviewState, canSendAsAi: false }), { aiSendOutcome: { 'draft-1': { kind: 'pending' } } });
    expect(screen.getByText('Approved. The reply will appear in a moment.')).toBeInTheDocument();
    expect(screen.queryByText("You can't approve this reply. Use Send as me.")).toBeNull();
  });

  // #13580: after a reload there is no in-page outcome; the card renders from
  // the API's approvalStatus alone.
  it('after a reload, an approved reply waiting to send says Approved, never notApprover', () => {
    renderCards(draftWith({ ...reviewState, offeredIntentId: null, viewerApprovalRequestId: null, canSendAsAi: false, approvalStatus: 'approved_pending_send' }));
    expect(screen.getByText('Approved. The reply will appear in a moment.')).toBeInTheDocument();
    expect(screen.queryByText("You can't approve this reply. Use Send as me.")).toBeNull();
    expect(screen.getByTestId('ticket-ai-draft-reply-send-as-ai')).toBeDisabled();
  });

  it('after a reload, a sent reply says Sent, never notApprover or Approved', () => {
    renderCards(draftWith({ ...reviewState, offeredIntentId: null, viewerApprovalRequestId: null, canSendAsAi: false, approvalStatus: 'sent' }));
    expect(screen.getByText('Sent as the AI assistant.')).toBeInTheDocument();
    expect(screen.queryByText("You can't approve this reply. Use Send as me.")).toBeNull();
    expect(screen.queryByText('Approved. The reply will appear in a moment.')).toBeNull();
  });

  it('an API sent state wins over the in-page Approved outcome', () => {
    renderCards(draftWith({ ...reviewState, canSendAsAi: false, approvalStatus: 'sent' }), { aiSendOutcome: { 'draft-1': { kind: 'pending' } } });
    expect(screen.getByText('Sent as the AI assistant.')).toBeInTheDocument();
    expect(screen.queryByText('Approved. The reply will appear in a moment.')).toBeNull();
  });

  it('a viewer who truly cannot approve a reply awaiting a decision still sees notApprover', () => {
    renderCards(draftWith({ ...reviewState, viewerApprovalRequestId: null, canSendAsAi: false, approvalStatus: 'awaiting_decision' }));
    expect(screen.getByText("You can't approve this reply. Use Send as me.")).toBeInTheDocument();
    expect(screen.queryByText('Approved. The reply will appear in a moment.')).toBeNull();
    expect(screen.queryByText('Sent as the AI assistant.')).toBeNull();
    expect(screen.getByTestId('ticket-ai-draft-reply-send-as-ai')).toBeDisabled();
  });

  it('a viewer who can approve sees neither line and the button is offered', () => {
    renderCards(draftWith(reviewState));
    expect(screen.queryByText("You can't approve this reply. Use Send as me.")).toBeNull();
    expect(screen.queryByText('Approved. The reply will appear in a moment.')).toBeNull();
    expect(screen.getByTestId('ticket-ai-draft-reply-send-as-ai')).toBeEnabled();
  });

  it('shows the held reason from replyState.lastHold', () => {
    renderCards(draftWith({ ...reviewState, lastHold: 'reply_sensitive_topic' }));
    const hold = screen.getByTestId('ticket-ai-draft-reply-hold');
    expect(hold).toHaveTextContent('Not sent as the AI assistant');
    expect(hold).toHaveTextContent('The ticket mentions a sensitive topic, so a technician should reply.');
  });

  it('shows the hold a send attempt just returned', () => {
    renderCards(draftWith(reviewState), { aiSendOutcome: { 'draft-1': { kind: 'hold', code: 'reply_daily_cap' } } });
    expect(screen.getByTestId('ticket-ai-draft-reply-hold')).toHaveTextContent('Not sent as the AI assistant');
  });

  it('shows the needs-device state', () => {
    renderCards(draftWith(reviewState), { aiSendOutcome: { 'draft-1': { kind: 'needs_device' } } });
    expect(screen.getByTestId('ticket-ai-draft-reply-step-up-needs-device'))
      .toHaveTextContent('Set up an approver device to send as the AI assistant, or use Send as me.');
    expect(screen.getByTestId('ticket-ai-draft-reply-send')).toBeEnabled();
  });
});

// The cards end what the person reads and writes in: nothing may come or go over a draft.
describe('TicketAiCards while the triage is read', () => {
  const suggestion = { modelVersion: 'm', confidence: 0.8, priority: 'high', categoryId: null, categoryName: null, reasons: [] };
  const cards = (over: Record<string, unknown>) => {
    const ai = {
      triageSuggestion: null, triageLoading: false, applyingTriage: false, rejectingTriage: false, aiDrafts: [draftWith()], draftContent: {},
      setDraftContent: vi.fn(), sendingDraftId: null, discardingDraftId: null, sendingAsAiId: null, aiSendOutcome: {}, aiProposal: null, postingProposal: false, ...over,
    };
    return <TicketAiCards config={null} categories={[]} ai={ai as never} />;
  };

  it('the first time, a draft waits for the card that stands over it', () => {
    const { rerender } = render(cards({ triageLoading: true }));
    expect(screen.getByTestId('ticket-triage-suggestion')).toHaveTextContent('Checking');
    expect(screen.queryByTestId('ticket-ai-draft-reply')).toBeNull();
    rerender(cards({ triageLoading: false, triageSuggestion: suggestion }));
    expect(screen.getByTestId('ticket-triage-apply')).toBeInTheDocument();
    expect(screen.getByTestId('ticket-ai-draft-reply')).toBeInTheDocument();
  });

  it('read again after a change of the ticket, no card comes, goes or folds', () => {
    const { rerender } = render(cards({ triageLoading: true }));
    rerender(cards({}));
    rerender(cards({ triageLoading: true }));
    expect(screen.queryByTestId('ticket-triage-suggestion')).toBeNull();
    expect(screen.getByTestId('ticket-ai-draft-reply')).toBeInTheDocument();

    rerender(cards({ triageSuggestion: suggestion }));
    const apply = screen.getByTestId('ticket-triage-apply');
    rerender(cards({ triageSuggestion: suggestion, triageLoading: true }));
    expect(screen.getByTestId('ticket-triage-apply')).toBe(apply);
  });
});

// The cards end the conversation, and a ticket opens at its top.
describe('"AI draft waiting" while the draft is out of sight', () => {
  const LINK = 'ticket-ai-draft-waiting';
  // jsdom has no layout: the thread shows 0 to 400, and the draft starts at `draftTop`.
  // `composer`, where there is one, covers the thread from its top on.
  let draftTop = 0;
  let composer = { top: 400, height: 100 };
  beforeEach(() => {
    draftTop = 900;
    composer = { top: 400, height: 100 };
    scrollWithinNearest.mockReset();
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      const id = this.dataset.testid;
      const [top, height] = id?.startsWith('ticket-ai-draft-re') ? [draftTop, 150]
        : id === 'composer' ? [composer.top, composer.height]
        // What sticks stands as far over the lower edge as it says itself.
        : [400 - (parseFloat(this.style.bottom) || 0), 0];
      return { top, bottom: top + height, height } as DOMRect;
    });
  });
  afterEach(() => { vi.restoreAllMocks(); });
  const scrollTo = (top: number) => act(() => { draftTop = top; fireEvent.scroll(screen.getByTestId('thread')); });

  const resolution = { id: 'draft-2', kind: 'resolution_note', content: 'Replaced the fuser', editedBody: null, createdAt: '2026-12-04T00:00:00Z', runId: null };
  const suggestion = { modelVersion: 'm', confidence: 0.8, priority: 'high', categoryId: null, categoryName: null, reasons: [] };
  const thread = (over: Record<string, unknown> = {}) => {
    const ai = {
      triageSuggestion: null, triageLoading: false, aiDrafts: [draftWith()], draftContent: {}, setDraftContent: vi.fn(),
      sendingDraftId: null, discardingDraftId: null, sendingAsAiId: null, aiSendOutcome: {}, aiProposal: null, postingProposal: false, ...over,
    };
    return <div data-testid="thread"><TicketAiCards config={null} categories={[]} ai={ai as never} /></div>;
  };

  it('shows, goes when the card scrolls into view, and comes back', () => {
    render(thread());
    expect(screen.getByRole('button', { name: 'AI draft waiting' })).toBe(screen.getByTestId(LINK));
    scrollTo(395); // a sliver of the card is not the card
    expect(screen.getByTestId(LINK)).toBeInTheDocument();
    scrollTo(300);
    expect(screen.queryByTestId(LINK)).toBeNull();
    scrollTo(900);
    expect(screen.getByTestId(LINK)).toBeInTheDocument();
  });

  it('goes to the card, with the focus on it', () => {
    render(thread());
    fireEvent.click(screen.getByTestId(LINK));
    const card = screen.getByTestId('ticket-ai-draft-reply');
    expect(card).toHaveFocus();
    expect(card).toHaveAccessibleName('AI-drafted reply');
    expect(scrollWithinNearest.mock.calls).toEqual([[card, { block: 'start' }]]);
  });

  it.each([
    ['a thread that scrolls by itself, by the part that the composer covers', 'auto', '60px', true],
    ['a workbench that scrolls as a whole, by the height of the composer', 'visible', '100px', false],
  ])('stands over the composer in %s', (_name, overflowY, bottom, bringsThread) => {
    composer = { top: 340, height: 100 };
    const draw = (top: number) => { draftTop = top; return <div>{thread()}<div data-testid="composer" /></div>; };
    const { rerender } = render(draw(900));
    const place = screen.getByTestId('thread');
    place.style.overflowY = overflowY;
    rerender(draw(900));
    const link = screen.getByTestId(LINK);
    expect(link.parentElement).toHaveStyle({ bottom });
    // Under the composer a card is not in view.
    scrollTo(350);
    expect(screen.getByTestId(LINK)).toBeInTheDocument();
    fireEvent.click(link);
    expect(scrollWithinNearest.mock.calls.map(([node]) => node === place)).toEqual(bringsThread ? [false, true] : [false]);
  });

  it('is one link with one text for two drafts, and leads to the first', () => {
    render(thread({ aiDrafts: [draftWith(), resolution] }));
    fireEvent.click(screen.getByRole('button', { name: 'AI draft waiting' }));
    expect(screen.getByTestId('ticket-ai-draft-reply')).toHaveFocus();
  });

  it('shows for a resolution note, and goes when the draft is discarded', () => {
    const { rerender } = render(thread({ aiDrafts: [resolution] }));
    expect(screen.getByTestId(LINK)).toHaveTextContent('AI draft waiting');
    rerender(thread({ aiDrafts: [] }));
    expect(screen.queryByTestId(LINK)).toBeNull();
  });

  it.each([
    ['approved', { aiDrafts: [draftWith({ ...reviewState, approvalStatus: 'approved_pending_send' })] }],
    ['approved just now', { aiDrafts: [draftWith(reviewState)], aiSendOutcome: { 'draft-1': { kind: 'pending' } } }],
    ['sent', { aiDrafts: [draftWith({ ...reviewState, approvalStatus: 'sent' })] }],
  ])('does not show for a reply that is %s: it waits for nobody', (_name, over) => {
    render(thread(over));
    expect(screen.getByTestId('ticket-ai-draft-reply')).toBeInTheDocument();
    expect(screen.queryByTestId(LINK)).toBeNull();
  });

  it('says nothing of a triage suggestion, nor before the cards are there', () => {
    const { rerender } = render(thread({ triageLoading: true }));
    expect(screen.queryByTestId(LINK)).toBeNull();
    rerender(thread({ aiDrafts: [], triageSuggestion: suggestion }));
    expect(screen.queryByTestId(LINK)).toBeNull();
  });
});
