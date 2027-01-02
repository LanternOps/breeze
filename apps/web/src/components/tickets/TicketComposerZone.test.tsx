import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { createStore } from 'zustand/vanilla';
import { fetchWithAuth } from '../../stores/auth';
import { useDockStore } from '../../stores/dockStore';
import { resetTicketSessionStoreForTests, useTicketSessionStore } from '../../stores/ticketSessionStore';
import { clearTicketComposerDrafts } from '@/lib/ticketComposerDrafts';
import TicketComposerZone from './TicketComposerZone';
import type { TicketAiDraft, TicketReplyState } from './ticketWorkbenchTypes';
import type { AssistLive } from './useAssistLive';
import { expectSamePageClick } from '@/__tests__/expectSamePageClick';

vi.mock('../../stores/auth', async importOriginal => ({
  ...await importOriginal<typeof import('../../stores/auth')>(), fetchWithAuth: vi.fn(),
}));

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
      canWrite
      config={null}
      categories={[]}
      ai={ai as never}
      resolve={{ open: false, note: createStore(() => ''), noteRef: { current: null }, onCancel: vi.fn(), onSubmit: vi.fn() }}
      pending={{ open: null, reason: createStore(() => ''), onCancel: vi.fn(), onSubmit: vi.fn() }}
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

  it('after a successful approval (canSendAsAi now false) shows Approved, not the notApprover line', () => {
    renderZone(draftWith({ ...reviewState, canSendAsAi: false }), { aiSendOutcome: { 'draft-1': { kind: 'pending' } } });
    expect(screen.getByText('Approved. The reply will appear in a moment.')).toBeInTheDocument();
    expect(screen.queryByText("You can't approve this reply. Use Send as me.")).toBeNull();
  });

  // #13580: after a reload there is no in-page outcome; the card renders from
  // the API's approvalStatus alone.
  it('after a reload, an approved reply waiting to send says Approved, never notApprover', () => {
    renderZone(draftWith({ ...reviewState, offeredIntentId: null, viewerApprovalRequestId: null, canSendAsAi: false, approvalStatus: 'approved_pending_send' }));
    expect(screen.getByText('Approved. The reply will appear in a moment.')).toBeInTheDocument();
    expect(screen.queryByText("You can't approve this reply. Use Send as me.")).toBeNull();
    expect(screen.getByTestId('ticket-ai-draft-reply-send-as-ai')).toBeDisabled();
  });

  it('after a reload, a sent reply says Sent, never notApprover or Approved', () => {
    renderZone(draftWith({ ...reviewState, offeredIntentId: null, viewerApprovalRequestId: null, canSendAsAi: false, approvalStatus: 'sent' }));
    expect(screen.getByText('Sent as the AI assistant.')).toBeInTheDocument();
    expect(screen.queryByText("You can't approve this reply. Use Send as me.")).toBeNull();
    expect(screen.queryByText('Approved. The reply will appear in a moment.')).toBeNull();
  });

  it('an API sent state wins over the in-page Approved outcome', () => {
    renderZone(draftWith({ ...reviewState, canSendAsAi: false, approvalStatus: 'sent' }), { aiSendOutcome: { 'draft-1': { kind: 'pending' } } });
    expect(screen.getByText('Sent as the AI assistant.')).toBeInTheDocument();
    expect(screen.queryByText('Approved. The reply will appear in a moment.')).toBeNull();
  });

  it('a viewer who truly cannot approve a reply awaiting a decision still sees notApprover', () => {
    renderZone(draftWith({ ...reviewState, viewerApprovalRequestId: null, canSendAsAi: false, approvalStatus: 'awaiting_decision' }));
    expect(screen.getByText("You can't approve this reply. Use Send as me.")).toBeInTheDocument();
    expect(screen.queryByText('Approved. The reply will appear in a moment.')).toBeNull();
    expect(screen.queryByText('Sent as the AI assistant.')).toBeNull();
    expect(screen.getByTestId('ticket-ai-draft-reply-send-as-ai')).toBeDisabled();
  });

  it('a viewer who can approve sees neither line and the button is offered', () => {
    renderZone(draftWith(reviewState));
    expect(screen.queryByText("You can't approve this reply. Use Send as me.")).toBeNull();
    expect(screen.queryByText('Approved. The reply will appear in a moment.')).toBeNull();
    expect(screen.getByTestId('ticket-ai-draft-reply-send-as-ai')).toBeEnabled();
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

const assistInfo = { entryPoint: 'form' as const, wantsPerson: false, blocking: false, ownerDisplayName: 'Pat Doe', deviceHostname: null, contactHint: null, hasConversation: false };

function liveState(overrides: Partial<AssistLive> = {}): AssistLive {
  return {
    available: true, joined: false, joining: false, error: null, takenBy: null, tookOverFrom: null,
    heldBy: null, selfElsewhere: false, elsewhere: null, carried: false, join: vi.fn(), leave: vi.fn(), takeOver: vi.fn(),
    switchHere: vi.fn(), keepOpen: vi.fn(), ...overrides,
  };
}

function renderLiveZone(live: AssistLive | null, ticketOverrides: Record<string, unknown> = {}) {
  return render(liveZone(live, ticketOverrides));
}

function liveZone(live: AssistLive | null, ticketOverrides: Record<string, unknown> = {}) {
  const ai = {
    triageSuggestion: null, triageLoading: false, applyingTriage: false, rejectingTriage: false,
    aiDrafts: [], draftContent: {}, setDraftContent: vi.fn(), sendingDraftId: null, discardingDraftId: null,
    sendingAsAiId: null, aiSendOutcome: {}, aiProposal: null, postingProposal: false,
  };
  return (
    <TicketComposerZone
      ticket={{ id: 'tk-1', orgId: 'org', subject: 'Help', internalNumber: 'T-1', deviceId: null, status: 'open', submitterName: 'Pat (form)', assist: assistInfo, ...ticketOverrides } as never}
      merged={false}
      canWrite
      config={null}
      categories={[]}
      ai={ai as never}
      resolve={{ open: false, note: createStore(() => ''), noteRef: { current: null }, onCancel: vi.fn(), onSubmit: vi.fn() }}
      pending={{ open: null, reason: createStore(() => ''), onCancel: vi.fn(), onSubmit: vi.fn() }}
      checklistConfirm={null}
      checklistCounts={null}
      onChecklistConfirmCancel={vi.fn()}
      onChecklistConfirmAccept={vi.fn()}
      onSend={vi.fn()}
      onUploadAttachment={vi.fn()}
      templates={[]}
      templateVars={{} as never}
      live={live}
    />
  );
}

describe('TicketComposerZone Join live', () => {
  it('carries a reply in the dock without joining and hides the button once carried', ({ onTestFinished }) => {
    useTicketSessionStore.getState().registerPage('tk-1', vi.fn());
    onTestFinished(() => resetTicketSessionStoreForTests());
    const live = liveState();
    renderLiveZone(live, { assist: { ...assistInfo, deviceHostname: 'Laptop' } });
    const button = screen.getByTestId('ticket-keep-reply-open');
    expect(button).toHaveTextContent('Keep reply open');
    fireEvent.click(button);
    expect(useTicketSessionStore.getState().carried).toEqual({
      ticketId: 'tk-1', orgId: 'org', subject: 'Help', number: 'T-1', deviceId: null,
      deviceHostname: 'Laptop', osAccount: 'Pat Doe',
    });
    expect(useDockStore.getState().active).toBe('ticketReply');
    expect(screen.queryByTestId('ticket-keep-reply-open')).toBeNull();
    expect(live.join).not.toHaveBeenCalled();
    expect(fetchWithAuth).not.toHaveBeenCalled();
  });

  it('with nothing to say, Join live and Keep reply open share one row (#14081)', () => {
    renderLiveZone(liveState());
    expect(screen.getByTestId('ticket-assist-live-status')).toHaveTextContent('');
    const text = screen.getByTestId('ticket-assist-live-text');
    // An empty sentence takes no 12rem basis, so the buttons do not wrap under it.
    expect(text.className).toContain('basis-0');
    expect(text.className).not.toContain('basis-48');
  });

  it.each([
    ['joined', { joined: true }],
    ['an ended session', { error: 'connection' }],
    ['live on another ticket', { elsewhere: { id: 'tk-2', number: 'T-2' } }],
    ['held by someone else', { heldBy: 'Sam' }],
  ] as const)('a live sentence (%s) keeps its room beside the button', (_name, overrides) => {
    renderLiveZone(liveState(overrides as Partial<AssistLive>));
    expect(screen.getByTestId('ticket-assist-live-status').textContent?.trim()).not.toBe('');
    expect(screen.getByTestId('ticket-assist-live-text').className).toContain('basis-48');
  });

  it('asks before taking over from the holder named by a refused join', () => {
    const live = liveState({ heldBy: 'Sam' });
    renderLiveZone(live);
    expect(screen.getByTestId('ticket-assist-live-status')).toHaveTextContent('Sam is live');
    const toggle = screen.getByTestId('ticket-assist-live-toggle');
    expect(toggle).toHaveTextContent('Take over live');
    fireEvent.click(toggle);
    expect(screen.getByRole('dialog')).toHaveTextContent('Sam');
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(live.takeOver).not.toHaveBeenCalled();
    fireEvent.click(toggle);
    fireEvent.click(screen.getByTestId('ticket-assist-live-confirm-takeover'));
    expect(live.takeOver).toHaveBeenCalledTimes(1);
    expect(live.join).not.toHaveBeenCalled();
  });

  it('shows the holder from the ticket before a join attempt', () => {
    const live = liveState();
    renderLiveZone(live, { assist: { ...assistInfo, live: { name: 'Sam', self: false } } });
    expect(screen.getByTestId('ticket-assist-live-status')).toHaveTextContent('Sam is live');
    expect(screen.getByTestId('ticket-assist-live-toggle')).toHaveTextContent('Take over live');
    fireEvent.click(screen.getByTestId('ticket-assist-live-toggle'));
    expect(screen.getByRole('dialog')).toHaveTextContent('Sam');
    expect(live.takeOver).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId('ticket-assist-live-confirm-takeover'));
    expect(live.takeOver).toHaveBeenCalledTimes(1);
  });

  it('offers to continue a session from another device with a plain join', () => {
    const live = liveState({ selfElsewhere: true });
    renderLiveZone(live, { assist: { ...assistInfo, live: { name: 'Sam', self: true } } });
    const toggle = screen.getByTestId('ticket-assist-live-toggle');
    expect(toggle).toHaveTextContent('Continue live here');
    fireEvent.click(toggle);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(live.join).toHaveBeenCalledTimes(1);
    expect(live.takeOver).not.toHaveBeenCalled();
  });

  it('offers Join live when the ticket\'s own presence is the claim this client just left (#14036)', () => {
    renderLiveZone(liveState({ selfElsewhere: false }), { assist: { ...assistInfo, live: { name: 'Sam', self: true } } });
    expect(screen.getByTestId('ticket-assist-live-toggle')).toHaveTextContent('Join live');
  });

  it('explains when the claim moved and offers to continue here', () => {
    renderLiveZone(liveState({ error: 'presence_moved' }));
    expect(screen.getByTestId('ticket-assist-live-status')).toHaveTextContent('You continued live on another device.');
    expect(screen.getByTestId('ticket-assist-live-toggle')).toHaveTextContent('Continue live here');
  });

  it.each([
    { elsewhere: { id: 'tk-2', number: 'T-2' }, elsewhereUnknown: false },
    { elsewhere: null, elsewhereUnknown: true },
  ])('offers to switch from another live ticket (unknown: $elsewhereUnknown)', async (state) => {
    const live = liveState(state);
    renderLiveZone(live);
    expect(screen.getByTestId('ticket-assist-live-status')).toHaveTextContent(state.elsewhere?.number ?? 'another ticket');
    const link = screen.queryByTestId('ticket-assist-live-elsewhere-link');
    if (state.elsewhere) {
      expect(link).toHaveAttribute('href', '/tickets#T-2');
      expect(link).toHaveTextContent(/^T-2$/);
      expect(screen.getByTestId('ticket-assist-live-status')).toHaveTextContent('You are live on T-2.');
      await expectSamePageClick(link!);
    } else {
      expect(link).toBeNull();
    }
    const toggle = screen.getByTestId('ticket-assist-live-toggle');
    expect(toggle).toHaveTextContent('Leave it and join here');
    fireEvent.click(toggle);
    expect(live.switchHere).toHaveBeenCalledTimes(1);
    expect(live.leave).not.toHaveBeenCalled();
  });

  it('keeps the typed reply when another technician takes over', ({ onTestFinished }) => {
    onTestFinished(() => clearTicketComposerDrafts());
    const { rerender } = renderLiveZone(liveState({ joined: true }));
    expect(screen.getByTestId('ticket-composer-recipient')).toHaveTextContent('Reply to Pat Doe · via Breeze Assist');
    fireEvent.change(screen.getByTestId('ticket-composer-input'), { target: { value: 'Still composing' } });
    rerender(liveZone(liveState({ error: 'presence_taken', takenBy: 'Alex' })));
    expect(screen.getByTestId('ticket-assist-live-status')).toHaveTextContent('Alex joined live. You are no longer live.');
    expect(screen.getByTestId('ticket-composer-input')).toHaveValue('Still composing');
  });

  it('offers Join live on a joinable Assist ticket', () => {
    const live = liveState();
    renderLiveZone(live);
    const button = screen.getByTestId('ticket-assist-live-toggle');
    expect(button.tagName).toBe('BUTTON');
    expect(button).toHaveTextContent('Join live');
    fireEvent.click(button);
    expect(live.join).toHaveBeenCalledTimes(1);
    // Nothing is said until something happens.
    expect(screen.getByTestId('ticket-assist-live-status')).toHaveTextContent('');
  });

  it('is absent without ticket write permission (live is null)', () => {
    renderLiveZone(null);
    expect(screen.queryByTestId('ticket-assist-live')).toBeNull();
    expect(screen.queryByTestId('ticket-assist-live-toggle')).toBeNull();
    expect(screen.queryByTestId('ticket-keep-reply-open')).toBeNull();
  });

  it('is absent when the ticket cannot be joined (closed, or not an Assist ticket)', () => {
    renderLiveZone(liveState({ available: false }));
    expect(screen.queryByTestId('ticket-assist-live-toggle')).toBeNull();
    expect(screen.queryByTestId('ticket-keep-reply-open')).toBeNull();
  });

  it('while joined reads Leave and says who is live, in a polite live region', () => {
    const live = liveState({ joined: true });
    renderLiveZone(live);
    const button = screen.getByTestId('ticket-assist-live-toggle');
    expect(button).toHaveTextContent('Leave');
    expect(button).toHaveTextContent('Leave live');
    fireEvent.click(button);
    expect(live.leave).toHaveBeenCalledTimes(1);
    const status = screen.getByTestId('ticket-assist-live-status');
    expect(status).toHaveAttribute('role', 'status');
    expect(status).toHaveAttribute('aria-live', 'polite');
    expect(status).toHaveTextContent('You are live with Pat Doe. Your public replies appear in Assist right away.');
    expect(status).not.toHaveTextContent('Internal notes stay internal.');
  });

  it('falls back to the submitter name when Assist has no account name', () => {
    renderLiveZone(liveState({ joined: true }), { assist: { ...assistInfo, ownerDisplayName: null } });
    expect(screen.getByTestId('ticket-assist-live-status')).toHaveTextContent('You are live with Pat (form).');
  });

  // The composer's mode reaches the zone through onModeChange (the Join live line).
  it('says internal notes stay internal in a polite region of its own while the composer is on an internal note', () => {
    renderLiveZone(liveState({ joined: true }));
    const internal = () => screen.queryByTestId('ticket-assist-live-internal');
    expect(internal()).toHaveTextContent('');
    fireEvent.click(screen.getByTestId('ticket-composer-tab-internal'));
    expect(internal()).toHaveAttribute('role', 'status');
    expect(internal()).toHaveAttribute('aria-live', 'polite');
    expect(internal()).toHaveTextContent('Internal notes stay internal.');
    // Toggling announces only that sentence: the main line does not change.
    expect(screen.getByTestId('ticket-assist-live-status')).not.toHaveTextContent('Internal notes stay internal.');
    expect(screen.getByTestId('ticket-assist-live-status')).not.toContainElement(internal());
    fireEvent.click(screen.getByTestId('ticket-composer-tab-reply'));
    expect(internal()).toHaveTextContent('');
  });

  it('uses the extra-small button size', () => {
    renderLiveZone(liveState());
    expect(screen.getByTestId('ticket-assist-live-toggle').className).toMatch(/(^| )px-2( |$)/);
    expect(screen.getByTestId('ticket-assist-live-toggle').className).toMatch(/(^| )py-1( |$)/);
  });

  it('without a name for the person, the line still reads as a sentence', () => {
    renderLiveZone(liveState({ joined: true }), { submitterName: null, assist: { ...assistInfo, ownerDisplayName: null } });
    expect(screen.getByTestId('ticket-assist-live-status')).toHaveTextContent('You are live. Your public replies appear in Assist right away.');
  });

  it('says whom the join took over from', () => {
    renderLiveZone(liveState({ joined: true, tookOverFrom: 'Alex Kim' }));
    expect(screen.getByTestId('ticket-assist-live-status')).toHaveTextContent('You took over from Alex Kim.');
  });

  it('says who joined when another technician took over', () => {
    renderLiveZone(liveState({ error: 'presence_taken', takenBy: 'Alex Kim' }));
    expect(screen.getByTestId('ticket-assist-live-status')).toHaveTextContent('Alex Kim joined live. You are no longer live.');
  });

  it('shows Joining while the join is in flight', () => {
    renderLiveZone(liveState({ joining: true }));
    expect(screen.getByTestId('ticket-assist-live-toggle')).toBeDisabled();
    expect(screen.getByTestId('ticket-assist-live-toggle')).toHaveTextContent('Joining');
  });

  it('says why the joined state ended, even once the ticket can no longer be joined', () => {
    renderLiveZone(liveState({ available: false, error: 'ticket_closed' }));
    expect(screen.queryByTestId('ticket-assist-live-toggle')).toBeNull();
    expect(screen.queryByTestId('ticket-keep-reply-open')).toBeNull();
    expect(screen.getByTestId('ticket-assist-live-status')).toHaveTextContent('You are no longer live: the ticket is closed.');
  });
});
