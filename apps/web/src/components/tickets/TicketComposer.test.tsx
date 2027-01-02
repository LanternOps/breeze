import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, render, screen, fireEvent, waitFor } from '@testing-library/react';

const { showToastMock } = vi.hoisted(() => ({ showToastMock: vi.fn() }));
vi.mock('../shared/Toast', () => ({ showToast: showToastMock }));
const { navigateToMock } = vi.hoisted(() => ({ navigateToMock: vi.fn() }));
vi.mock('@/lib/navigation', () => ({ navigateTo: navigateToMock }));

import TicketComposer from './TicketComposer';
import { resetTicketSessionStoreForTests, useTicketSessionStore } from '@/stores/ticketSessionStore';
vi.mock('@/stores/auth', async (original) => ({
  ...await original<typeof import('@/stores/auth')>(), fetchWithAuth: vi.fn(),
}));
import { apiLogout, fetchWithAuth, useAuthStore } from '@/stores/auth';
import { ActionError } from '../../lib/runAction';
import { clearTicketComposerDrafts, getTicketComposerDraft, setTicketComposerDraft } from '@/lib/ticketComposerDrafts';

describe('TicketComposer', () => {
  const onSend = vi.fn().mockResolvedValue(undefined);
  beforeEach(() => onSend.mockClear());

  describe('shared reply', () => {
    const draftKey = 'shared';
    const session = useTicketSessionStore.getState;
    const props = {
      draftKey, requesterName: 'Pat',
      onSend: (content: string, isPublic: boolean) => session().send(draftKey, content, isPublic),
      onUploadAttachment: (file: File) => session().upload(draftKey, file),
    };
    beforeEach(() => {
      resetTicketSessionStoreForTests();
      clearTicketComposerDrafts();
      vi.mocked(fetchWithAuth).mockReset();
    });

    it('keeps only public reply, recipient and attachments in compact mode', async () => {
      render(<TicketComposer {...props} compact onSend={onSend} requesterEmail="pat@example.com"
        toolbarExtra={<button>Ask AI</button>} onLogTime={vi.fn()} focusRequest={{ mode: 'internal', token: 1 }}
        templates={[{ id: '1', name: 'Greeting', body: 'Hi', category: null, sortOrder: 0, isActive: true }]} />);
      expect(screen.queryByRole('radiogroup')).toBeNull();
      expect(screen.queryByTestId('canned-picker-button')).toBeNull();
      expect(screen.queryByTestId('ticket-composer-log-time')).toBeNull();
      expect(screen.queryByText('Ask AI')).toBeNull();
      expect(screen.getByTestId('ticket-composer-recipient')).toHaveTextContent('Pat gets a notice by email. It does not contain your text.');
      expect(screen.getByTestId('ticket-composer-recipient')).toHaveAttribute('title', 'pat@example.com');
      expect(screen.getByTestId('ticket-composer-attach')).toBeEnabled();
      fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Hi' } });
      expect(getTicketComposerDraft(draftKey)).toEqual({ content: 'Hi', mode: 'reply' });
      fireEvent.click(screen.getByTestId('ticket-composer-send'));
      await waitFor(() => expect(onSend).toHaveBeenCalledWith('Hi', true, []));
    });

    it('never reveals, overwrites or deletes an internal draft in compact mode', async () => {
      const draft = { content: 'Private', mode: 'internal' as const, attachmentNames: ['private.png'] };
      setTicketComposerDraft(draftKey, draft);
      vi.mocked(fetchWithAuth).mockResolvedValueOnce(Response.json({ data: { id: 'internal' } }));
      await session().upload(draftKey, new File(['x'], 'private.png'));
      vi.mocked(fetchWithAuth).mockResolvedValueOnce(Response.json({ success: true }));
      const view = render(<TicketComposer {...props} compact />);
      expect(screen.getByRole('textbox')).toHaveValue('');
      expect(screen.queryByTestId('ticket-composer-chip-private.png')).toBeNull();
      expect(screen.queryByTestId('ticket-composer-lost-attachments')).toBeNull();
      for (const value of ['Hi', '', draft.content]) {
        fireEvent.change(screen.getByRole('textbox'), { target: { value } });
        expect(getTicketComposerDraft(draftKey)).toEqual(draft);
      }
      fireEvent.click(screen.getByTestId('ticket-composer-send'));
      await waitFor(() => expect(screen.getByRole('textbox')).toHaveValue(''));
      expect(getTicketComposerDraft(draftKey)).toEqual(draft);
      expect(fetchWithAuth).toHaveBeenLastCalledWith('/tickets/shared/comments', {
        method: 'POST', body: JSON.stringify({ content: draft.content, isPublic: true, attachmentIds: [] }),
      });
      view.unmount();
      render(<TicketComposer {...props} />);
      expect(screen.getByTestId('ticket-composer-tab-internal')).toHaveAttribute('aria-checked', 'true');
      expect(screen.getByRole('textbox')).toHaveValue(draft.content);
      expect(screen.getByTestId('ticket-composer-chip-private.png')).toBeVisible();
    });

    it('keeps the visible attachment when the page explicitly switches a note to reply', async () => {
      setTicketComposerDraft(draftKey, { mode: 'internal', content: 'Note', attachmentNames: ['file.png'] });
      vi.mocked(fetchWithAuth).mockResolvedValueOnce(Response.json({ data: { id: 'attachment' } }));
      await session().upload(draftKey, new File(['image'], 'file.png'));
      render(<TicketComposer {...props} />);
      fireEvent.click(screen.getByTestId('ticket-composer-tab-reply'));
      expect(screen.getByTestId('ticket-composer-chip-file.png')).toBeVisible();
    });

    it('keeps same-named public and internal files separate', async () => {
      setTicketComposerDraft(draftKey, { content: 'Private', mode: 'internal', attachmentNames: ['image.png'] });
      vi.mocked(fetchWithAuth)
        .mockResolvedValueOnce(Response.json({ data: { id: 'internal' } }))
        .mockResolvedValueOnce(Response.json({ data: { id: 'public' } }))
        .mockResolvedValueOnce(Response.json({ success: true }));
      await session().upload(draftKey, new File(['private'], 'image.png'));
      const dock = render(<TicketComposer {...props} compact />);
      fireEvent.change(screen.getByTestId('ticket-composer-file-input'), { target: { files: [new File(['public'], 'image.png')] } });
      await waitFor(() => expect(screen.getByTestId('ticket-composer-send')).toHaveAttribute('aria-disabled', 'false'));
      dock.unmount();
      const page = render(<TicketComposer {...props} />);
      expect(screen.getAllByTestId('ticket-composer-chip-image.png')).toHaveLength(1);
      page.unmount();
      render(<TicketComposer {...props} compact />);
      await act(async () => { fireEvent.click(screen.getByTestId('ticket-composer-send')); });
      expect(fetchWithAuth).toHaveBeenLastCalledWith('/tickets/shared/comments', {
        method: 'POST', body: JSON.stringify({ content: '', isPublic: true, attachmentIds: ['public'] }),
      });
      expect(session().attachments.shared).toMatchObject([{ id: 'internal' }]);
    });

    it('shares chips and pending sends across remounts and keeps the text after failure', async () => {
      let finish!: (response: Response) => void;
      vi.mocked(fetchWithAuth)
        .mockResolvedValueOnce(Response.json({ data: { id: 'a1' } }))
        .mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
      const page = render(<TicketComposer {...props} />);
      fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Hi' } });
      fireEvent.change(screen.getByTestId('ticket-composer-file-input'), { target: { files: [new File(['a'], 'a.png')] } });
      await waitFor(() => expect(session().attachments.shared?.[0]?.status).toBe('done'));
      fireEvent.click(screen.getByTestId('ticket-composer-send'));
      page.unmount();
      const dock = render(<TicketComposer {...props} compact />);
      expect(screen.getByTestId('ticket-composer-chip-a.png')).toBeVisible();
      expect(screen.queryByTestId('ticket-composer-lost-attachments')).toBeNull();
      expect(screen.getByTestId('ticket-composer-pending-send')).toHaveTextContent('Sending…');
      expect(screen.getByTestId('ticket-composer-send')).toHaveAttribute('aria-disabled', 'true');
      await act(async () => finish(Response.json({ error: 'Unavailable' }, { status: 409 })));
      dock.unmount();
      render(<TicketComposer {...props} />);
      expect(screen.getByText(/Not sent: Unavailable/)).toBeVisible();
      expect(screen.getByRole('textbox')).toHaveValue('Hi');
      fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
      expect(session().pendingSends.shared).toEqual([]);
      fireEvent.click(screen.getByTestId('ticket-composer-chip-remove-a.png'));
      expect(session().attachments.shared).toEqual([]);
      expect(screen.getByTestId('ticket-composer-send')).toHaveAttribute('aria-disabled', 'false');
    });

    it('clears a successful send that finished after remount', async () => {
      let finish!: (response: Response) => void;
      vi.mocked(fetchWithAuth).mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
      const page = render(<TicketComposer {...props} />);
      fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Hi' } });
      fireEvent.click(screen.getByTestId('ticket-composer-send'));
      page.unmount();
      render(<TicketComposer {...props} compact />);
      expect(screen.getByRole('textbox')).toBeEnabled();
      expect(screen.getByRole('textbox')).toHaveValue('');
      await act(async () => finish(Response.json({ success: true })));
      expect(screen.getByRole('textbox')).toHaveValue('');
      expect(getTicketComposerDraft(draftKey)).toBeUndefined();
    });

    it('retries the same file after remount and removes a permanent refusal', async () => {
      vi.mocked(fetchWithAuth)
        .mockResolvedValueOnce(Response.json({}, { status: 503 }))
        .mockResolvedValueOnce(Response.json({ code: 'ATTACHMENT_TOO_LARGE' }, { status: 413 }));
      const view = render(<TicketComposer {...props} />);
      fireEvent.change(screen.getByTestId('ticket-composer-file-input'), { target: { files: [new File(['a'], 'a.png')] } });
      await screen.findByTestId('ticket-composer-chip-retry-a.png');
      view.unmount();
      render(<TicketComposer {...props} compact />);
      fireEvent.click(screen.getByTestId('ticket-composer-chip-retry-a.png'));
      await waitFor(() => expect(session().attachments.shared).toEqual([]));
      expect(showToastMock).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining('a.png') }));
    });
  });

  // Reply / Internal note pick the visibility of the one message being
  // written; there is no second panel, so they are a radio group, not tabs
  // (tabs with no tabpanel announced a widget that was not there).
  it('exposes Reply / Internal note as a labelled radio group with one tab stop', () => {
    render(<TicketComposer requesterName="Pat" onSend={onSend} />);
    const group = screen.getByRole('radiogroup', { name: 'Comment visibility' });
    const reply = screen.getByTestId('ticket-composer-tab-reply');
    const internal = screen.getByTestId('ticket-composer-tab-internal');
    expect(reply).toHaveAttribute('role', 'radio');
    expect(internal).toHaveAttribute('role', 'radio');
    expect(group).toContainElement(reply);
    expect(group).toContainElement(internal);
    expect(reply).toHaveAttribute('aria-checked', 'true');
    expect(internal).toHaveAttribute('aria-checked', 'false');
    expect(reply).toHaveAttribute('tabindex', '0');
    expect(internal).toHaveAttribute('tabindex', '-1');
    expect(screen.queryByRole('tablist')).toBeNull();
    expect(screen.queryByRole('tab')).toBeNull();
    // Attach is an action, not a third mode.
    expect(group).not.toContainElement(screen.queryByTestId('ticket-composer-attach'));
  });

  it('arrow keys move focus and the checked mode, wrapping at both ends', () => {
    render(<TicketComposer requesterName="Pat" onSend={onSend} />);
    const reply = screen.getByTestId('ticket-composer-tab-reply');
    const internal = screen.getByTestId('ticket-composer-tab-internal');
    reply.focus();
    fireEvent.keyDown(reply, { key: 'ArrowRight' });
    expect(internal).toHaveAttribute('aria-checked', 'true');
    expect(internal).toHaveFocus();
    expect(screen.getByTestId('ticket-composer-internal-banner')).toBeInTheDocument();
    fireEvent.keyDown(internal, { key: 'ArrowDown' });
    expect(reply).toHaveAttribute('aria-checked', 'true');
    expect(reply).toHaveFocus();
    fireEvent.keyDown(reply, { key: 'ArrowLeft' });
    expect(internal).toHaveFocus();
    fireEvent.keyDown(internal, { key: 'ArrowUp' });
    expect(reply).toHaveFocus();
    expect(screen.queryByTestId('ticket-composer-internal-banner')).toBeNull();
  });

  describe('recipient line', () => {
    it.each([false, true])('names the Assist recipient in plain text (compact=%s)', compact => {
      render(<TicketComposer compact={compact} replyChannel="assist" requesterName="Dana" requesterEmail="d@example.com" onSend={onSend} />);
      const line = screen.getByTestId('ticket-composer-recipient');
      expect(line.tagName).toBe('P');
      expect(line.childElementCount).toBe(0);
      expect(line).toHaveAttribute('data-recipient', 'assist');
      expect(line).toHaveTextContent('Reply to Dana · via Breeze Assist');
      if (!compact) {
        fireEvent.click(screen.getByTestId('ticket-composer-tab-internal'));
        expect(screen.queryByTestId('ticket-composer-recipient')).toBeNull();
      }
    });

    it('uses the requester fallback for unnamed Assist replies without an email', () => {
      render(<TicketComposer replyChannel="assist" requesterName={null} onSend={onSend} />);
      expect(screen.getByTestId('ticket-composer-recipient')).toHaveTextContent('Reply to requester · via Breeze Assist');
    });

    it('in public mode, says who the reply emails, above Send', () => {
      render(<TicketComposer requesterName="Pat Smith" requesterEmail="pat@example.com" onSend={onSend} />);
      const line = screen.getByTestId('ticket-composer-recipient');
      expect(line).toHaveTextContent('Pat Smith gets a notice by email. It does not contain your text.');
      expect(line).toHaveAttribute('title', 'pat@example.com');
      expect(line).toHaveAttribute('data-recipient', 'email');
      // Reads before the Send button in DOM (and so in reading) order.
      expect(line.compareDocumentPosition(screen.getByTestId('ticket-composer-send')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    });

    it('names the address alone when the requester has no name', () => {
      render(<TicketComposer requesterName={null} requesterEmail="pat@example.com" onSend={onSend} />);
      expect(screen.getByTestId('ticket-composer-recipient')).toHaveTextContent('pat@example.com gets a notice by email. It does not contain your text.');
    });

    it('says plainly that nobody is emailed when there is no requester email on file', () => {
      render(<TicketComposer requesterName="Pat" requesterEmail={null} onSend={onSend} />);
      const line = screen.getByTestId('ticket-composer-recipient');
      expect(line).toHaveTextContent('No requester email on file');
      expect(line).toHaveAttribute('data-recipient', 'none');
      expect(line).not.toHaveTextContent('Emails');
    });

    it.each([['email', 'pat@example.com'], ['assist', null], [null, null]] as const)('is never cut short, whoever gets it (%s)', (replyChannel, requesterEmail) => {
      render(<TicketComposer replyChannel={replyChannel} requesterName="Pat" requesterEmail={requesterEmail} onSend={onSend} />);
      const line = screen.getByTestId('ticket-composer-recipient');
      expect(line).toHaveClass('break-words');
      expect(line).not.toHaveClass('truncate');
    });

    it('in internal mode, says who sees it where the recipient line was, not in the toolbar', () => {
      render(<TicketComposer requesterName="Pat" requesterEmail="pat@example.com" onSend={onSend} onLogTime={vi.fn()} />);
      fireEvent.click(screen.getByTestId('ticket-composer-tab-internal'));
      const banner = screen.getByTestId('ticket-composer-internal-banner');
      // Out of the toolbar, so the toolbar keeps one row with Log time and Ask AI.
      expect(screen.getByTestId('ticket-composer-toolbar')).not.toContainElement(banner);
      expect(banner.compareDocumentPosition(screen.getByTestId('ticket-composer-send')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    });

    it('caps only its contents to the host measure, not its rule or wash', () => {
      render(<TicketComposer requesterName="Pat" onSend={onSend} contentClassName="max-w-[78ch]" />);
      expect(screen.getByTestId('ticket-composer').className).not.toContain('max-w');
      expect(screen.getByTestId('ticket-composer-content').className).toContain('max-w-[78ch]');
    });

    it('in internal mode, drops the recipient line for the internal treatment', () => {
      render(<TicketComposer requesterName="Pat" requesterEmail="pat@example.com" onSend={onSend} />);
      fireEvent.click(screen.getByTestId('ticket-composer-tab-internal'));
      expect(screen.queryByTestId('ticket-composer-recipient')).toBeNull();
      expect(screen.getByTestId('ticket-composer-internal-banner')).toBeInTheDocument();
    });
  });

  it('offers Log time beside Attach when the host handles it', () => {
    const onLogTime = vi.fn();
    render(<TicketComposer requesterName="Pat" onSend={onSend} onUploadAttachment={vi.fn()} onLogTime={onLogTime} logTimeOpen={false} />);
    const button = screen.getByTestId('ticket-composer-log-time');
    expect(screen.getByTestId('ticket-composer-toolbar')).toContainElement(button);
    expect(button).toHaveTextContent('Log time');
    expect(button).toHaveAttribute('aria-expanded', 'false');
    // Attach comes first, Log time right after it.
    expect(screen.getByTestId('ticket-composer-attach').compareDocumentPosition(button) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    fireEvent.click(button);
    expect(onLogTime).toHaveBeenCalledTimes(1);
  });

  it('renders toolbar extras (Ask AI) beside canned responses', () => {
    render(<TicketComposer requesterName="Pat" onSend={onSend} toolbarExtra={<button type="button" data-testid="extra-tool">Ask AI</button>} />);
    expect(screen.getByTestId('ticket-composer-toolbar')).toContainElement(screen.getByTestId('extra-tool'));
  });

  it('keeps a half-written reply per draft key across a remount', () => {
    const { unmount } = render(<TicketComposer requesterName="Pat" onSend={onSend} draftKey="tk-draft-1" />);
    fireEvent.change(screen.getByTestId('ticket-composer-input'), { target: { value: 'Half a thought' } });
    unmount();
    render(<TicketComposer requesterName="Pat" onSend={onSend} draftKey="tk-draft-1" />);
    expect(screen.getByTestId('ticket-composer-input')).toHaveValue('Half a thought');
  });

  // An internal note restored as a public reply would email the requester
  // the moment Send is pressed: the draft keeps its mode with its text.
  // The composer zone's Join live line reads the mode (#13240 W08).
  it('reports its mode through onModeChange on mount with a restored internal draft, and on every toggle', () => {
    const { unmount } = render(<TicketComposer requesterName="Pat" onSend={onSend} draftKey="tk-draft-mode" />);
    fireEvent.click(screen.getByTestId('ticket-composer-tab-internal'));
    fireEvent.change(screen.getByTestId('ticket-composer-input'), { target: { value: 'Escalate' } });
    unmount();

    const onModeChange = vi.fn();
    render(<TicketComposer requesterName="Pat" onSend={onSend} draftKey="tk-draft-mode" onModeChange={onModeChange} />);
    expect(onModeChange.mock.calls).toEqual([['internal']]);
    fireEvent.click(screen.getByTestId('ticket-composer-tab-reply'));
    fireEvent.click(screen.getByTestId('ticket-composer-tab-internal'));
    expect(onModeChange.mock.calls).toEqual([['internal'], ['reply'], ['internal']]);
  });

  it('restores an internal-note draft in internal mode, never as a reply', () => {
    const { unmount } = render(<TicketComposer requesterName="Pat" onSend={onSend} draftKey="tk-draft-internal" />);
    fireEvent.click(screen.getByTestId('ticket-composer-tab-internal'));
    fireEvent.change(screen.getByTestId('ticket-composer-input'), { target: { value: 'Customer is difficult, escalate' } });
    unmount();

    render(<TicketComposer requesterName="Pat" onSend={onSend} draftKey="tk-draft-internal" />);
    expect(screen.getByTestId('ticket-composer-input')).toHaveValue('Customer is difficult, escalate');
    expect(screen.getByTestId('ticket-composer-tab-internal')).toHaveAttribute('aria-checked', 'true');
    expect(screen.getByTestId('ticket-composer-tab-reply')).toHaveAttribute('aria-checked', 'false');
    expect(screen.getByTestId('ticket-composer-internal-banner')).toBeInTheDocument();
    expect(screen.getByTestId('ticket-composer-send')).toHaveTextContent('Add internal note');
  });

  it('forgets a sent reply even when the composer unmounted while the POST was in flight', async () => {
    let land!: () => void;
    const slowSend = vi.fn(() => new Promise<void>((resolve) => { land = resolve; }));
    const { unmount } = render(<TicketComposer requesterName="Pat" onSend={slowSend} draftKey="tk-draft-sent" />);
    fireEvent.change(screen.getByTestId('ticket-composer-input'), { target: { value: 'On my way' } });
    fireEvent.click(screen.getByTestId('ticket-composer-send'));
    expect(slowSend).toHaveBeenCalledWith('On my way', true, []);
    // j/k (or the next-ticket offer) moves on before the POST answers.
    unmount();
    await act(async () => { land(); });

    render(<TicketComposer requesterName="Pat" onSend={onSend} draftKey="tk-draft-sent" />);
    expect(screen.getByTestId('ticket-composer-input')).toHaveValue('');
  });

  it('keeps the draft when the POST fails after the composer unmounted', async () => {
    let fail!: () => void;
    const failingSend = vi.fn(() => new Promise<void>((_, reject) => { fail = () => reject(new Error('500')); }));
    const { unmount } = render(<TicketComposer requesterName="Pat" onSend={failingSend} draftKey="tk-draft-failed" />);
    fireEvent.change(screen.getByTestId('ticket-composer-input'), { target: { value: 'Not sent yet' } });
    fireEvent.click(screen.getByTestId('ticket-composer-send'));
    unmount();
    await act(async () => { fail(); });

    render(<TicketComposer requesterName="Pat" onSend={onSend} draftKey="tk-draft-failed" />);
    expect(screen.getByTestId('ticket-composer-input')).toHaveValue('Not sent yet');
  });

  // Web sign-out is same-document: module state survives it, so the next
  // person to sign in on this browser must not find the last one's drafts.
  function leaveInternalDraft(key: string) {
    const { unmount } = render(<TicketComposer requesterName="Pat" onSend={onSend} draftKey={key} />);
    fireEvent.click(screen.getByTestId('ticket-composer-tab-internal'));
    fireEvent.change(screen.getByTestId('ticket-composer-input'), { target: { value: 'Private note' } });
    unmount();
  }

  function expectNoDraft(key: string) {
    render(<TicketComposer requesterName="Pat" onSend={onSend} draftKey={key} />);
    expect(screen.getByTestId('ticket-composer-input')).toHaveValue('');
    expect(screen.getByTestId('ticket-composer-tab-reply')).toHaveAttribute('aria-checked', 'true');
  }

  it('drops every unsent draft at sign-out', async () => {
    leaveInternalDraft('tk-draft-logout');
    await apiLogout('user_request');
    expectNoDraft('tk-draft-logout');
  });

  // Session expiry and the throttle mask's Sign Out end the session through the
  // store's logout() alone, which runs no logout hooks.
  it('drops every unsent draft when the session ends through the store logout alone', () => {
    leaveInternalDraft('tk-draft-store-logout');
    useAuthStore.getState().logout();
    expectNoDraft('tk-draft-store-logout');
  });

  // r / n route here through the workbench: the asked mode, then the caret.
  it('a host focus request sets the asked mode and focuses the box, once per request', () => {
    const { rerender } = render(<TicketComposer requesterName="Pat" onSend={onSend} />);
    const input = screen.getByTestId('ticket-composer-input');
    rerender(<TicketComposer requesterName="Pat" onSend={onSend} focusRequest={{ mode: 'internal', token: 1 }} />);
    expect(screen.getByTestId('ticket-composer-tab-internal')).toHaveAttribute('aria-checked', 'true');
    expect(input).toHaveFocus();

    // The same request again (a re-render) changes nothing the user did since.
    fireEvent.click(screen.getByTestId('ticket-composer-tab-reply'));
    rerender(<TicketComposer requesterName="Pat" onSend={onSend} focusRequest={{ mode: 'internal', token: 1 }} />);
    expect(screen.getByTestId('ticket-composer-tab-reply')).toHaveAttribute('aria-checked', 'true');

    rerender(<TicketComposer requesterName="Pat" onSend={onSend} focusRequest={{ mode: 'internal', token: 2 }} />);
    expect(screen.getByTestId('ticket-composer-tab-internal')).toHaveAttribute('aria-checked', 'true');
  });

  it('does not carry a draft to another ticket', () => {
    const { unmount } = render(<TicketComposer requesterName="Pat" onSend={onSend} draftKey="tk-draft-2" />);
    fireEvent.change(screen.getByTestId('ticket-composer-input'), { target: { value: 'For ticket two' } });
    unmount();
    render(<TicketComposer requesterName="Pat" onSend={onSend} draftKey="tk-draft-3" />);
    expect(screen.getByTestId('ticket-composer-input')).toHaveValue('');
  });

  describe('at rest on a phone (#14081)', () => {
    const atRest = () => screen.getByTestId('ticket-composer').getAttribute('data-at-rest') === 'true';

    it('is one line until focused: the toolbar and the send row hide below 640px', () => {
      render(<TicketComposer requesterName="Pat" onSend={onSend} onLogTime={vi.fn()} />);
      expect(atRest()).toBe(true);
      expect(screen.getByTestId('ticket-composer-toolbar').className).toContain('max-sm:hidden');
      expect(screen.getByTestId('ticket-composer-send').parentElement!.className).toContain('max-sm:hidden');
      expect(screen.getByTestId('ticket-composer-input').className).toContain('max-sm:h-10');
      expect(screen.getByTestId('ticket-composer-input').className).not.toContain('max-sm:h-16');

      fireEvent.focus(screen.getByTestId('ticket-composer-input'));
      expect(atRest()).toBe(false);
      expect(screen.getByTestId('ticket-composer-toolbar').className).not.toContain('max-sm:hidden');
      expect(screen.getByTestId('ticket-composer-input').className).toContain('max-sm:h-16');
    });

    it('folds back when focus leaves an empty box, never one with text', () => {
      render(<><TicketComposer requesterName="Pat" onSend={onSend} /><button type="button">elsewhere</button></>);
      const input = screen.getByTestId('ticket-composer-input');
      fireEvent.focus(input);
      fireEvent.blur(input, { relatedTarget: screen.getByText('elsewhere') });
      expect(atRest()).toBe(true);

      fireEvent.focus(input);
      fireEvent.change(input, { target: { value: 'Half a reply' } });
      fireEvent.blur(input, { relatedTarget: screen.getByText('elsewhere') });
      expect(atRest()).toBe(false);
    });

    it('stays open while focus moves within it, or a press inside it takes focus away', () => {
      render(<TicketComposer requesterName="Pat" onSend={onSend} />);
      const input = screen.getByTestId('ticket-composer-input');
      fireEvent.focus(input);
      fireEvent.blur(input, { relatedTarget: screen.getByTestId('ticket-composer-tab-internal') });
      expect(atRest()).toBe(false);
      // Safari never focuses a pressed button: the box blurs with no relatedTarget.
      fireEvent.pointerDown(screen.getByTestId('ticket-composer-tab-internal'));
      fireEvent.blur(input, { relatedTarget: null });
      expect(atRest()).toBe(false);
    });

    it('a cancelled press (a touch that became a scroll) does not keep it open (review)', () => {
      render(<><TicketComposer requesterName="Pat" onSend={onSend} /><button type="button">elsewhere</button></>);
      const input = screen.getByTestId('ticket-composer-input');
      fireEvent.focus(input);
      fireEvent.pointerDown(input);
      fireEvent(window, new Event('pointercancel'));
      fireEvent.blur(input, { relatedTarget: screen.getByText('elsewhere') });
      expect(atRest()).toBe(true);
    });

    it('after a press inside left nothing focused (Safari), a press outside folds it (review)', () => {
      render(<><TicketComposer requesterName="Pat" onSend={onSend} /><button type="button">elsewhere</button></>);
      const input = screen.getByTestId('ticket-composer-input');
      fireEvent.focus(input);
      fireEvent.pointerDown(screen.getByTestId('ticket-composer-tab-internal'));
      fireEvent.blur(input, { relatedTarget: null });
      fireEvent(window, new Event('pointerup'));
      expect(atRest()).toBe(false);
      fireEvent.pointerDown(screen.getByText('elsewhere'));
      expect(atRest()).toBe(true);
    });

    it('a press outside never folds one that holds text', () => {
      render(<><TicketComposer requesterName="Pat" onSend={onSend} /><button type="button">elsewhere</button></>);
      const input = screen.getByTestId('ticket-composer-input');
      fireEvent.focus(input);
      fireEvent.change(input, { target: { value: 'Half' } });
      fireEvent.pointerDown(screen.getByText('elsewhere'));
      expect(atRest()).toBe(false);
    });

    it('a host focus request (r / n) opens a resting composer', () => {
      const { rerender } = render(<TicketComposer requesterName="Pat" onSend={onSend} />);
      expect(atRest()).toBe(true);
      rerender(<TicketComposer requesterName="Pat" onSend={onSend} focusRequest={{ mode: 'internal', token: 1 }} />);
      expect(document.activeElement).toBe(screen.getByTestId('ticket-composer-input'));
      expect(atRest()).toBe(false);
    });

    it('stays open while an attachment is on it, even unfocused', async () => {
      const upload = vi.fn().mockResolvedValue({ id: 'att-1' });
      render(<><TicketComposer requesterName="Pat" onSend={onSend} onUploadAttachment={upload} /><button type="button">elsewhere</button></>);
      fireEvent.change(screen.getByTestId('ticket-composer-file-input'), { target: { files: [new File(['x'], 'shot.png', { type: 'image/png' })] } });
      await waitFor(() => expect(upload).toHaveBeenCalled());
      fireEvent.pointerDown(screen.getByText('elsewhere'));
      expect(atRest()).toBe(false);
    });

    it('is never at rest in the dock (compact)', () => {
      render(<TicketComposer compact requesterName="Pat" onSend={onSend} />);
      expect(atRest()).toBe(false);
    });
  });

  it('defaults to public reply mode', () => {
    render(<TicketComposer requesterName="Pat" onSend={onSend} />);
    expect(screen.getByTestId('ticket-composer-send')).toHaveTextContent('Send reply');
    expect(screen.queryByTestId('ticket-composer-internal-banner')).toBeNull();
    expect(screen.getByTestId('ticket-composer-input')).toHaveAttribute('placeholder', 'Reply to Pat…');
  });

  it('internal mode shows the banner, changes the send label and placeholder', () => {
    render(<TicketComposer requesterName="Pat" onSend={onSend} />);
    fireEvent.click(screen.getByTestId('ticket-composer-tab-internal'));
    expect(screen.getByTestId('ticket-composer-internal-banner')).toHaveTextContent('Internal');
    expect(screen.getByTestId('ticket-composer-send')).toHaveTextContent('Add internal note');
    expect(screen.getByTestId('ticket-composer-input')).toHaveAttribute('placeholder', 'Add an internal note…');
  });

  it('sends with isPublic matching the active mode', async () => {
    render(<TicketComposer requesterName="Pat" onSend={onSend} />);
    fireEvent.click(screen.getByTestId('ticket-composer-tab-internal'));
    fireEvent.change(screen.getByTestId('ticket-composer-input'), { target: { value: 'note body' } });
    fireEvent.click(screen.getByTestId('ticket-composer-send'));
    expect(onSend).toHaveBeenCalledWith('note body', false, []); // W08: ids arg
  });

  it('disables send on empty content', () => {
    render(<TicketComposer requesterName="Pat" onSend={onSend} />);
    expect(screen.getByTestId('ticket-composer-send')).toHaveAttribute('aria-disabled', 'true');
  });

  it('Cmd+Enter sends', () => {
    render(<TicketComposer requesterName="Pat" onSend={onSend} />);
    const input = screen.getByTestId('ticket-composer-input');
    fireEvent.change(input, { target: { value: 'hi' } });
    fireEvent.keyDown(input, { key: 'Enter', metaKey: true });
    expect(onSend).toHaveBeenCalledWith('hi', true, []); // W08: ids arg
  });

  it('hides the canned-response picker when there are no templates', () => {
    render(<TicketComposer requesterName="Pat" onSend={onSend} />);
    expect(screen.queryByTestId('canned-picker-button')).toBeNull();
  });

  it('inserts a canned response (with variables substituted) into the draft', () => {
    render(
      <TicketComposer
        requesterName="Pat"
        onSend={onSend}
        templates={[{ id: '1', name: 'Greeting', body: 'Hi {{requester_name}}', category: null, sortOrder: 0, isActive: true }]}
        templateVars={{ requester_name: 'Pat' }}
      />,
    );
    fireEvent.click(screen.getByTestId('canned-picker-button'));
    fireEvent.click(screen.getByTestId('canned-picker-option-1'));
    expect(screen.getByTestId('ticket-composer-input')).toHaveValue('Hi Pat');
  });

  it('splices a canned response at the caret (not just append)', () => {
    render(
      <TicketComposer
        requesterName="Pat"
        onSend={onSend}
        templates={[{ id: '1', name: 'Sig', body: '[sig]', category: null, sortOrder: 0, isActive: true }]}
        templateVars={{}}
      />,
    );
    const input = screen.getByTestId('ticket-composer-input') as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: 'Hello  world' } });
    // Place the caret between the two spaces (index 6).
    input.setSelectionRange(6, 6);
    fireEvent.click(screen.getByTestId('canned-picker-button'));
    fireEvent.click(screen.getByTestId('canned-picker-option-1'));
    expect(input.value).toBe('Hello [sig] world');
  });

  it('replaces the current selection when inserting a canned response', () => {
    render(
      <TicketComposer
        requesterName="Pat"
        onSend={onSend}
        templates={[{ id: '1', name: 'Sig', body: 'X', category: null, sortOrder: 0, isActive: true }]}
        templateVars={{}}
      />,
    );
    const input = screen.getByTestId('ticket-composer-input') as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: 'aBBBc' } });
    input.setSelectionRange(1, 4); // select "BBB"
    fireEvent.click(screen.getByTestId('canned-picker-button'));
    fireEvent.click(screen.getByTestId('canned-picker-option-1'));
    expect(input.value).toBe('aXc');
  });

  it('keeps the draft and re-enables send when onSend rejects', async () => {
    onSend.mockRejectedValueOnce(new Error('network down'));
    render(<TicketComposer requesterName="Pat" onSend={onSend} />);

    const input = screen.getByTestId('ticket-composer-input');
    fireEvent.change(input, { target: { value: 'important draft' } });
    fireEvent.click(screen.getByTestId('ticket-composer-send'));

    await waitFor(() => {
      expect(screen.getByTestId('ticket-composer-send')).toHaveTextContent('Send reply');
    });
    expect(input).toHaveValue('important draft');
    expect(screen.getByTestId('ticket-composer-send')).toHaveAttribute('aria-disabled', 'false');
    expect(input).not.toBeDisabled();
  });

  describe('restored draft that had attachments (#11710)', () => {
    const png = (name: string) => new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], name, { type: 'image/png' });
    const upload = (files: File[]) =>
      fireEvent.change(screen.getByTestId('ticket-composer-file-input'), { target: { files } });
    const sessionProps = (draftKey: string) => ({
      draftKey,
      onUploadAttachment(file: File) {
        vi.mocked(fetchWithAuth).mockResolvedValueOnce(Response.json({ data: { id: 'att-1' } }));
        return useTicketSessionStore.getState().upload(draftKey, file);
      },
      onSend(content: string, isPublic: boolean, ids: string[]) {
        onSend(content, isPublic, ids);
        vi.mocked(fetchWithAuth).mockResolvedValueOnce(Response.json({ success: true }));
        return useTicketSessionStore.getState().send(draftKey, content, isPublic);
      },
    });

    async function draftWithAttachments(key: string, names: string[]) {
      const first = render(<TicketComposer requesterName="Pat" {...sessionProps(key)} />);
      fireEvent.change(screen.getByTestId('ticket-composer-input'), { target: { value: 'see attached' } });
      upload(names.map(png));
      for (const n of names) await waitFor(() => expect(screen.queryByTestId(`ticket-composer-chip-uploading-${n}`)).toBeNull());
      first.unmount();
      // Simulate a reload where only the draft names survived, not an ordinary remount.
      resetTicketSessionStoreForTests();
    }

    it('warns that the attachments were not kept and blocks Send until dismissed', async () => {
      await draftWithAttachments('tk-att-1', ['a.png', 'b.png']);
      render(<TicketComposer requesterName="Pat" {...sessionProps('tk-att-1')} />);
      expect(screen.getByTestId('ticket-composer-input')).toHaveValue('see attached');
      const notice = screen.getByTestId('ticket-composer-lost-attachments');
      expect(notice).toHaveTextContent('2 attachments were not kept');
      expect(notice).toHaveTextContent('a.png');
      expect(screen.getByTestId('ticket-composer-send')).toHaveAttribute('aria-disabled', 'true');
      fireEvent.click(screen.getByTestId('ticket-composer-lost-attachments-dismiss'));
      expect(screen.queryByTestId('ticket-composer-lost-attachments')).toBeNull();
      expect(screen.getByTestId('ticket-composer-send')).toHaveAttribute('aria-disabled', 'false');
      fireEvent.click(screen.getByTestId('ticket-composer-send'));
      await waitFor(() => expect(onSend).toHaveBeenCalledWith('see attached', true, []));
    });

    it('resolves the notice when the files are attached again', async () => {
      await draftWithAttachments('tk-att-2', ['a.png']);
      render(<TicketComposer requesterName="Pat" {...sessionProps('tk-att-2')} />);
      expect(screen.getByTestId('ticket-composer-lost-attachments')).toBeInTheDocument();
      upload([png('a.png')]);
      await waitFor(() => expect(screen.queryByTestId('ticket-composer-lost-attachments')).toBeNull());
    });

    it('does not bring the notice back after the re-attached files are sent', async () => {
      await draftWithAttachments('tk-att-6', ['a.png']);
      render(<TicketComposer requesterName="Pat" {...sessionProps('tk-att-6')} />);
      upload([png('a.png')]);
      await waitFor(() => expect(screen.queryByTestId('ticket-composer-lost-attachments')).toBeNull());
      await waitFor(() => expect(screen.getByTestId('ticket-composer-send')).toHaveAttribute('aria-disabled', 'false'));
      fireEvent.click(screen.getByTestId('ticket-composer-send'));
      await waitFor(() => expect(onSend).toHaveBeenCalledWith('see attached', true, ['att-1']));
      await waitFor(() => expect(screen.getByTestId('ticket-composer-input')).toHaveValue(''));
      expect(screen.queryByTestId('ticket-composer-lost-attachments')).toBeNull();
      expect(getTicketComposerDraft('tk-att-6')).toBeUndefined();
    });

    it('lists only the files still missing after a partial re-attach and keeps Send blocked', async () => {
      await draftWithAttachments('tk-att-7', ['a.png', 'b.png']);
      render(<TicketComposer requesterName="Pat" {...sessionProps('tk-att-7')} />);
      upload([png('a.png')]);
      await waitFor(() => expect(screen.getByTestId('ticket-composer-lost-attachments')).toHaveTextContent('1 attachment was not kept'));
      expect(screen.getByTestId('ticket-composer-lost-attachments')).toHaveTextContent('b.png');
      expect(screen.getByTestId('ticket-composer-send')).toHaveAttribute('aria-disabled', 'true');
    });

    it('does not show the notice again after it was dismissed and the composer remounted', async () => {
      await draftWithAttachments('tk-att-8', ['a.png']);
      const second = render(<TicketComposer requesterName="Pat" {...sessionProps('tk-att-8')} />);
      fireEvent.click(screen.getByTestId('ticket-composer-lost-attachments-dismiss'));
      second.unmount();
      render(<TicketComposer requesterName="Pat" {...sessionProps('tk-att-8')} />);
      expect(screen.getByTestId('ticket-composer-input')).toHaveValue('see attached');
      expect(screen.queryByTestId('ticket-composer-lost-attachments')).toBeNull();
    });

    it('shows no notice for a text-only draft', () => {
      const { unmount } = render(<TicketComposer requesterName="Pat" onSend={onSend} draftKey="tk-att-3" />);
      fireEvent.change(screen.getByTestId('ticket-composer-input'), { target: { value: 'just text' } });
      unmount();
      render(<TicketComposer requesterName="Pat" onSend={onSend} draftKey="tk-att-3" />);
      expect(screen.queryByTestId('ticket-composer-lost-attachments')).toBeNull();
    });

    it('does not remember attachments once the draft was sent', async () => {
      const first = render(<TicketComposer requesterName="Pat" {...sessionProps('tk-att-4')} />);
      fireEvent.change(screen.getByTestId('ticket-composer-input'), { target: { value: 'hi' } });
      upload([png('a.png')]);
      await waitFor(() => expect(screen.queryByTestId('ticket-composer-chip-uploading-a.png')).toBeNull());
      fireEvent.click(screen.getByTestId('ticket-composer-send'));
      await waitFor(() => expect(onSend).toHaveBeenCalled());
      first.unmount();
      render(<TicketComposer requesterName="Pat" {...sessionProps('tk-att-4')} />);
      expect(screen.queryByTestId('ticket-composer-lost-attachments')).toBeNull();
    });

    it('forgets attachment names on sign-out like the draft text', async () => {
      await draftWithAttachments('tk-att-5', ['a.png']);
      clearTicketComposerDrafts();
      render(<TicketComposer requesterName="Pat" {...sessionProps('tk-att-5')} />);
      expect(screen.queryByTestId('ticket-composer-lost-attachments')).toBeNull();
    });
  });

  // ── W08 #3902: attachments ────────────────────────────────────────────────

  describe('attachments', () => {
    const png = (name: string) => new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], name, { type: 'image/png' });

    beforeEach(() => showToastMock.mockClear());

    const upload = (files: File[]) => {
      const input = screen.getByTestId('ticket-composer-file-input') as HTMLInputElement;
      fireEvent.change(input, { target: { files } });
    };

    it('restricts the picker to the four accepted types', () => {
      render(<TicketComposer requesterName="Pat" onSend={onSend} onUploadAttachment={vi.fn()} />);
      expect(screen.getByTestId('ticket-composer-file-input')).toHaveAttribute(
        'accept',
        'image/jpeg,image/png,image/webp,application/pdf'
      );
    });

    it('rejects a 6th file client-side with a toast and keeps the first five', async () => {
      const onUpload = vi.fn(async (f: File) => ({ id: `id-${f.name}` }));
      render(<TicketComposer requesterName="Pat" onSend={onSend} onUploadAttachment={onUpload} />);

      upload([1, 2, 3, 4, 5, 6].map((n) => png(`p${n}.png`)));

      await waitFor(() => expect(onUpload).toHaveBeenCalledTimes(5));
      expect(showToastMock).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' }));
      expect(screen.queryByTestId('ticket-composer-chip-p6.png')).toBeNull();
    });

    it('uploads each file and sends the claimed ids with the comment', async () => {
      const onUpload = vi.fn(async (f: File) => ({ id: `id-${f.name}` }));
      render(<TicketComposer requesterName="Pat" onSend={onSend} onUploadAttachment={onUpload} />);

      upload([png('a.png'), png('b.png')]);
      await waitFor(() => expect(screen.getByTestId('ticket-composer-send')).toHaveAttribute('aria-disabled', 'false'));

      fireEvent.change(screen.getByTestId('ticket-composer-input'), { target: { value: 'with files' } });
      fireEvent.click(screen.getByTestId('ticket-composer-send'));

      await waitFor(() =>
        expect(onSend).toHaveBeenCalledWith('with files', true, ['id-a.png', 'id-b.png'])
      );
    });

    it('disables Send while any chip is still uploading', async () => {
      let release!: (v: { id: string }) => void;
      const onUpload = vi.fn(() => new Promise<{ id: string }>((res) => { release = res; }));
      render(<TicketComposer requesterName="Pat" onSend={onSend} onUploadAttachment={onUpload} />);

      fireEvent.change(screen.getByTestId('ticket-composer-input'), { target: { value: 'text' } });
      upload([png('slow.png')]);

      await waitFor(() => expect(screen.getByTestId('ticket-composer-send')).toHaveAttribute('aria-disabled', 'true'));
      release({ id: 'id-slow' });
      await waitFor(() => expect(screen.getByTestId('ticket-composer-send')).toHaveAttribute('aria-disabled', 'false'));
    });

    it('allows sending an attachment-only comment with empty text', async () => {
      const onUpload = vi.fn(async () => ({ id: 'id-only' }));
      render(<TicketComposer requesterName="Pat" onSend={onSend} onUploadAttachment={onUpload} />);

      upload([png('only.png')]);
      await waitFor(() => expect(screen.getByTestId('ticket-composer-send')).toHaveAttribute('aria-disabled', 'false'));
      fireEvent.click(screen.getByTestId('ticket-composer-send'));

      await waitFor(() => expect(onSend).toHaveBeenCalledWith('', true, ['id-only']));
    });

    it('leaves a retry chip on a failed upload without disturbing the others', async () => {
      const onUpload = vi.fn(async (f: File) => {
        if (f.name === 'bad.png') throw new Error('507');
        return { id: `id-${f.name}` };
      });
      render(<TicketComposer requesterName="Pat" onSend={onSend} onUploadAttachment={onUpload} />);

      upload([png('good.png'), png('bad.png')]);

      // The failed file keeps a retryable chip; the successful one is untouched.
      await screen.findByTestId('ticket-composer-chip-retry-bad.png');
      expect(screen.getByTestId('ticket-composer-chip-good.png')).toBeInTheDocument();

      fireEvent.change(screen.getByTestId('ticket-composer-input'), { target: { value: 'partial' } });
      fireEvent.click(screen.getByTestId('ticket-composer-send'));
      // Only the successful id is claimed; the failed one is never invented.
      await waitFor(() => expect(onSend).toHaveBeenCalledWith('partial', true, ['id-good.png']));
      // The successful chip is cleared with the rest of the draft, but the
      // failed chip is NOT silently discarded — the user must still see and
      // act on (retry/remove) the file that never made it onto the comment.
      await waitFor(() => expect(screen.queryByTestId('ticket-composer-chip-good.png')).toBeNull());
      expect(screen.getByTestId('ticket-composer-chip-retry-bad.png')).toBeInTheDocument();
    });

    it('surfaces a partial-success toast when the note posts but a rejected attachment is dropped', async () => {
      const onUpload = vi.fn(async () => {
        throw new Error('415');
      });
      render(<TicketComposer requesterName="Pat" onSend={onSend} onUploadAttachment={onUpload} />);

      upload([png('notes.txt')]);
      await screen.findByTestId('ticket-composer-chip-retry-notes.txt');

      fireEvent.change(screen.getByTestId('ticket-composer-input'), { target: { value: 'see attached' } });
      fireEvent.click(screen.getByTestId('ticket-composer-send'));

      await waitFor(() => expect(onSend).toHaveBeenCalledWith('see attached', true, []));
      // Explicit partial-success feedback beyond the earlier upload-error toast —
      // the composer must not clear as though everything succeeded.
      await waitFor(() =>
        expect(showToastMock).toHaveBeenCalledWith(
          expect.objectContaining({ type: 'warning', message: expect.stringContaining('could not be added') })
        )
      );
      expect(screen.getByTestId('ticket-composer-chip-retry-notes.txt')).toBeInTheDocument();
      expect(screen.getByTestId('ticket-composer-input')).toHaveValue('');
    });

    it('says "Reply posted" for a public reply and "Note posted" for an internal note', async () => {
      const onUpload = vi.fn(async () => { throw new Error('network'); });
      render(<TicketComposer requesterName="Pat" onSend={onSend} onUploadAttachment={onUpload} />);
      upload([png('a.png')]);
      await screen.findByTestId('ticket-composer-chip-retry-a.png');
      fireEvent.change(screen.getByTestId('ticket-composer-input'), { target: { value: 'hi' } });
      fireEvent.click(screen.getByTestId('ticket-composer-send'));
      await waitFor(() =>
        expect(showToastMock).toHaveBeenCalledWith(expect.objectContaining({ type: 'warning', message: expect.stringContaining('Reply posted') }))
      );

      showToastMock.mockClear();
      fireEvent.click(screen.getByTestId('ticket-composer-tab-internal'));
      fireEvent.change(screen.getByTestId('ticket-composer-input'), { target: { value: 'hm' } });
      fireEvent.click(screen.getByTestId('ticket-composer-send'));
      await waitFor(() =>
        expect(showToastMock).toHaveBeenCalledWith(expect.objectContaining({ type: 'warning', message: expect.stringContaining('Note posted') }))
      );
    });

    describe('permanent rejections', () => {
      it.each([
        ['unsupported type', new ActionError('Only JPEG', 415, 'UNSUPPORTED_ATTACHMENT_TYPE'), 'notes.txt'],
        ['too large', new ActionError('too big', 413, 'ATTACHMENT_TOO_LARGE'), 'huge.png'],
      ])('drops a file refused as %s: no chip, no Retry, a reason toast', async (_label, err, name) => {
        const onUpload = vi.fn(async () => { throw err; });
        render(<TicketComposer requesterName="Pat" onSend={onSend} onUploadAttachment={onUpload} />);
        upload([png(name)]);
        await waitFor(() => expect(screen.queryByTestId(`ticket-composer-chip-${name}`)).toBeNull());
        expect(screen.queryByTestId(`ticket-composer-chip-retry-${name}`)).toBeNull();
        expect(showToastMock).toHaveBeenCalledWith(
          expect.objectContaining({ type: 'error', message: expect.stringContaining(name) })
        );
      });

      it.each([
        ['ticket deleted', new ActionError('gone', 409, 'TICKET_DELETED'), 'was deleted'],
        ['ticket merged', new ActionError('merged', 409, 'TICKET_MERGED', { code: 'TICKET_MERGED', details: { mergedIntoTicketId: 'tk-surv' } }), 'was merged'],
        ['ticket not found', new ActionError('nope', 404), 'could not be found'],
        ['malformed upload', new ActionError('bad', 400, 'INVALID_MULTIPART'), 'upload was malformed'],
      ])('treats %s as permanent: no chip, no Retry, a toast saying why', async (_label, err, reason) => {
        const onUpload = vi.fn(async () => { throw err; });
        render(<TicketComposer requesterName="Pat" onSend={onSend} onUploadAttachment={onUpload} />);
        upload([png('a.png')]);
        await waitFor(() => expect(screen.queryByTestId('ticket-composer-chip-a.png')).toBeNull());
        expect(screen.queryByTestId('ticket-composer-chip-retry-a.png')).toBeNull();
        expect(showToastMock).toHaveBeenCalledWith(
          expect.objectContaining({ type: 'error', message: expect.stringContaining(reason) })
        );
      });

      it('links to the surviving ticket when the ticket was merged', async () => {
        navigateToMock.mockClear();
        const err = new ActionError('merged', 409, 'TICKET_MERGED', { details: { mergedIntoTicketId: 'tk-surv' } });
        render(<TicketComposer requesterName="Pat" onSend={onSend} onUploadAttachment={vi.fn(async () => { throw err; })} />);
        upload([png('a.png')]);
        await waitFor(() => expect(showToastMock).toHaveBeenCalled());
        const toast = showToastMock.mock.calls.at(-1)![0];
        expect(toast.action).toBeTruthy();
        toast.action.onClick();
        expect(navigateToMock).toHaveBeenCalledWith('/tickets/tk-surv');
      });

      it.each([
        ['5xx', new ActionError('storage down', 503, 'STORAGE_UNAVAILABLE')],
        ['network', new ActionError('offline', 0)],
        ['rate limit', new ActionError('slow down', 429, 'TOO_MANY_PENDING')],
      ])('keeps Retry for a transient %s failure', async (_label, err) => {
        const onUpload = vi.fn(async () => { throw err; });
        render(<TicketComposer requesterName="Pat" onSend={onSend} onUploadAttachment={onUpload} />);
        upload([png('a.png')]);
        await screen.findByTestId('ticket-composer-chip-retry-a.png');
      });
    });
  });
});
