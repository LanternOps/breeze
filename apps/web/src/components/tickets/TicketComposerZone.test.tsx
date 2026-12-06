import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import TicketComposerZone from './TicketComposerZone';
import type { TicketAiDraft, TicketReplyState } from './ticketWorkbenchTypes';

vi.mock('./TicketComposer', () => ({ default: () => null }));
vi.mock('./TicketQuickTimeEntry', () => ({ default: () => null }));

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

function renderZone(draft: TicketAiDraft, aiOverrides: Record<string, unknown> = {}) {
  const sendAiDraftAsAi = vi.fn();
  const sendAiDraft = vi.fn();
  const ai = {
    triageSuggestion: null, triageLoading: false, applyingTriage: false, rejectingTriage: false,
    aiDrafts: [draft], draftContent: {} as Record<string, string>, setDraftContent: vi.fn(),
    sendingDraftId: null, discardingDraftId: null, sendingAsAiId: null, aiSendOutcome: {},
    aiProposal: null, postingProposal: false, sendAiDraft, sendAiDraftAsAi, discardAiDraft: vi.fn(),
    ...aiOverrides,
  };
  render(
    <TicketComposerZone
      ticket={{ id: 'tk-1' } as never}
      merged={false}
      config={null}
      categories={[]}
      ai={ai as never}
      resolve={{ open: false, note: '', setNote: vi.fn(), noteRef: { current: null }, onCancel: vi.fn(), onSubmit: vi.fn() }}
      pending={{ open: null, reason: '', setReason: vi.fn(), onCancel: vi.fn(), onSubmit: vi.fn() }}
      checklistConfirm={null}
      checklistCounts={null}
      onChecklistConfirmCancel={vi.fn()}
      onChecklistConfirmAccept={vi.fn()}
      onSend={vi.fn()}
      onUploadAttachment={vi.fn()}
      templates={[]}
      templateVars={{} as never}
    />,
  );
  return { sendAiDraftAsAi, sendAiDraft };
}

describe('TicketComposerZone AI reply card', () => {
  it('review mode shows Send as AI assistant with recipient and disclosure; draft mode does not', () => {
    const { sendAiDraftAsAi, sendAiDraft } = renderZone(draftWith(reviewState));
    const button = screen.getByTestId('ticket-ai-draft-reply-send-as-ai');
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
    const { sendAiDraftAsAi } = renderZone(draftWith(reviewState, 'Hello Pat, saved edit'));
    expect(screen.getByTestId('ticket-ai-draft-reply-content')).toHaveValue('Hello Pat, saved edit');
    fireEvent.click(screen.getByTestId('ticket-ai-draft-reply-send-as-ai'));
    expect(sendAiDraftAsAi).toHaveBeenCalledWith(expect.anything(), 'Hello Pat, saved edit');
  });

  it('sends the text being edited on the card', () => {
    const { sendAiDraftAsAi } = renderZone(draftWith(reviewState), { draftContent: { 'draft-1': 'Hello Pat, edited' } });
    fireEvent.click(screen.getByTestId('ticket-ai-draft-reply-send-as-ai'));
    expect(sendAiDraftAsAi).toHaveBeenCalledWith(expect.anything(), 'Hello Pat, edited');
  });

  it('draft mode has no AI send, recipient or disclosure', () => {
    renderZone(draftWith({ ...reviewState, mode: 'draft' }));
    expect(screen.queryByTestId('ticket-ai-draft-reply-send-as-ai')).toBeNull();
    expect(screen.queryByTestId('ticket-ai-draft-reply-recipient')).toBeNull();
    expect(screen.queryByTestId('ticket-ai-draft-reply-disclosure')).toBeNull();
    expect(screen.getByTestId('ticket-ai-draft-reply-send')).toBeInTheDocument();
  });

  it('no replyState leaves the card unchanged', () => {
    renderZone(draftWith(undefined));
    expect(screen.queryByTestId('ticket-ai-draft-reply-send-as-ai')).toBeNull();
    expect(screen.getByTestId('ticket-ai-draft-reply-send')).toBeInTheDocument();
  });

  it('is disabled with the notApprover hint when the viewer cannot approve; Send as me stays', () => {
    renderZone(draftWith({ ...reviewState, canSendAsAi: false }));
    expect(screen.getByTestId('ticket-ai-draft-reply-send-as-ai')).toBeDisabled();
    expect(screen.getByText("You can't approve this reply. Use Send as me.")).toBeInTheDocument();
    expect(screen.getByTestId('ticket-ai-draft-reply-send')).toBeEnabled();
  });

  it('shows the held reason from replyState.lastHold', () => {
    renderZone(draftWith({ ...reviewState, lastHold: 'reply_sensitive_topic' }));
    const hold = screen.getByTestId('ticket-ai-draft-reply-hold');
    expect(hold).toHaveTextContent('Not sent as the AI assistant');
    expect(hold).toHaveTextContent('The ticket mentions a sensitive topic, so a technician should reply.');
  });

  it('shows the hold a send attempt just returned', () => {
    renderZone(draftWith(reviewState), { aiSendOutcome: { 'draft-1': { kind: 'hold', code: 'reply_daily_cap' } } });
    expect(screen.getByTestId('ticket-ai-draft-reply-hold')).toHaveTextContent('Not sent as the AI assistant');
  });

  it('shows the needs-device state', () => {
    renderZone(draftWith(reviewState), { aiSendOutcome: { 'draft-1': { kind: 'needs_device' } } });
    expect(screen.getByTestId('ticket-ai-draft-reply-step-up-needs-device'))
      .toHaveTextContent('Set up an approver device to send as the AI assistant, or use Send as me.');
    expect(screen.getByTestId('ticket-ai-draft-reply-send')).toBeEnabled();
  });
});
