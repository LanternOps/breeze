// #14905: Send at a draft of the assistant, and no answer. The conversation says whether it was sent.
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../stores/auth', async (original) => ({ ...(await original<typeof import('../../stores/auth')>()), fetchWithAuth: vi.fn() }));
vi.mock('../../lib/permissions', () => ({ usePermissions: () => ({ can: () => true }) }));
vi.mock('../../lib/ticketConfigApi', async (original) => ({
  ...(await original<typeof import('../../lib/ticketConfigApi')>()), fetchTicketConfig: vi.fn().mockResolvedValue(null),
}));
vi.mock('./TicketPartsCard', () => ({ default: () => null }));
vi.mock('./TicketLinksCard', () => ({ default: () => null }));
vi.mock('./TicketChecklistCard', () => ({ default: () => null }));
vi.mock('./TicketTimeBilling', () => ({ default: () => null }));
const showToast = vi.fn();
vi.mock('../shared/Toast', () => ({ showToast: (a: unknown) => showToast(a) }));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));

import TicketWorkbench from './TicketWorkbench';
import { fetchWithAuth, useAuthStore } from '../../stores/auth';
import { resetTicketSessionStoreForTests, useTicketSessionStore } from '../../stores/ticketSessionStore';
import { clearTicketComposerDrafts } from '../../lib/ticketComposerDrafts';
import { makeTicketDetail } from './ticketRecordTestHelpers';
import { secondLook } from '../../lib/outcomeCheck';

secondLook.afterMs = 0;

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const lost = (): Promise<Response> => Promise.reject(new TypeError('Failed to fetch'));
const review = { mode: 'review', offeredIntentId: 'i', viewerApprovalRequestId: 'a', canSendAsAi: true, recipient: null, disclosureLine: null, lastHold: null };
const draft = { id: 'd-1', kind: 'reply', content: 'Please restart it', createdAt: '2026-08-01T12:00:00.000Z', runId: null };
const reply = (over = {}) => ({
  id: 'c-9', userId: 'u-1', authorName: 'Alex', authorType: 'internal', authorRole: 'technician', commentType: 'comment',
  content: 'Please restart it', isPublic: true, oldValue: null, newValue: null, createdAt: new Date().toISOString(), ...over,
});
let post: () => Promise<Response>;
let drafts: unknown[];
let comments: () => unknown[];
let broken: boolean;

const posts = (path: string) => vi.mocked(fetchWithAuth).mock.calls.filter(([url, init]) => String(url).endsWith(path) && init?.method === 'POST').length;
const send = () => screen.getByTestId('ticket-ai-draft-reply-send');
const messages = () => showToast.mock.calls.map(([m]) => `${(m as { type: string }).type}: ${(m as { message: string }).message}`);

beforeEach(() => {
  vi.clearAllMocks();
  resetTicketSessionStoreForTests();
  clearTicketComposerDrafts();
  useAuthStore.setState({ user: { id: 'u-1' } as never });
  post = lost;
  drafts = [draft];
  comments = () => [];
  broken = false;
  vi.mocked(fetchWithAuth).mockImplementation(async (url, init) => {
    const path = String(url);
    if (init?.method === 'POST') return /\/(send|send-as-ai|comments)$/.test(path) ? post() : json({ success: true });
    if (path.endsWith('/ai-drafts')) return json({ data: path.includes('tk-1') ? drafts : [] });
    const id = /^\/tickets\/(tk-\d)$/.exec(path)?.[1];
    if (id === 'tk-1' && broken) return lost();
    return id ? json({ data: makeTicketDetail({ id, internalNumber: `N-${id}`, status: 'open', comments: id === 'tk-1' ? comments() : [] } as never) }) : json({ success: true });
  });
});

async function press() {
  const view = render(<TicketWorkbench ticketId="tk-1" />);
  await screen.findByTestId('ticket-ai-draft-reply');
  send().focus();
  fireEvent.click(send());
  return view;
}

describe('Send at a draft without an answer', () => {
  it('the reply is in the conversation: sent, and the card goes', async () => {
    render(<TicketWorkbench ticketId="tk-1" />);
    await screen.findByTestId('ticket-ai-draft-reply');
    comments = () => [reply()];
    drafts = [];
    fireEvent.click(send());
    await waitFor(() => expect(screen.queryByTestId('ticket-ai-draft-reply')).toBeNull());
    expect(messages()).toEqual(['success: The reply was sent.']);
    expect(posts('/send')).toBe(1);
  });

  it('it is not there: said so once, the text stays and can be sent', async () => {
    const view = await press();
    await waitFor(() => expect(showToast).toHaveBeenCalled());
    expect(messages()).toEqual(['error: Not sent: The message is not in the conversation.']);
    expect(screen.getByTestId('ticket-ai-draft-reply-content')).toHaveValue('Please restart it');
    expect(send()).toHaveAttribute('aria-disabled', 'false');
    view.unmount();
  });

  it('the server stored it later, and the person types the same words: they do not go out again', async () => {
    await press();
    await waitFor(() => expect(showToast).toHaveBeenCalled());
    showToast.mockClear();
    comments = () => [reply()];
    post = async () => json({ success: true });
    await act(() => useTicketSessionStore.getState().send('tk-1', 'Please restart it', true));
    expect(posts('/comments')).toBe(0);
    expect(messages()).toEqual(['success: The reply was sent.']);
  });

  it('the conversation cannot be read: the card says so, its buttons wait with the reason, and Retry decides', async () => {
    const view = render(<TicketWorkbench ticketId="tk-1" />);
    await screen.findByTestId('ticket-ai-draft-reply');
    broken = true;
    fireEvent.click(send());
    const again = await screen.findByTestId('ticket-ai-draft-check-again');
    const notice = screen.getByTestId('ticket-ai-draft-not-known');
    expect(notice).toHaveTextContent('it is not known whether this was sent');
    for (const id of ['send', 'discard']) {
      const button = screen.getByTestId(`ticket-ai-draft-reply-${id}`);
      expect(button).toHaveAttribute('aria-disabled', 'true');
      expect(button).toHaveAttribute('aria-describedby', notice.id);
      fireEvent.click(button);
    }
    expect(posts('/send') + posts('/discard')).toBe(1);
    expect(screen.getByTestId('ticket-ai-draft-reply-content')).toHaveAttribute('readonly');
    expect(showToast).not.toHaveBeenCalled();
    broken = false;
    comments = () => [reply()];
    drafts = [];
    again.focus();
    fireEvent.click(again);
    await waitFor(() => expect(messages()).toEqual(['success: The reply was sent.']));
    await waitFor(() => expect(screen.queryByTestId('ticket-ai-draft-reply')).toBeNull());
    expect(document.body).not.toHaveFocus();
    view.unmount();
  });

  it('on another ticket meanwhile: the message names the ticket', async () => {
    const view = render(<TicketWorkbench ticketId="tk-1" />);
    await screen.findByTestId('ticket-ai-draft-reply');
    broken = true;
    fireEvent.click(send());
    await screen.findByTestId('ticket-ai-draft-check-again');
    view.rerender(<TicketWorkbench ticketId="tk-2" />);
    await screen.findByText('N-tk-2');
    broken = false;
    comments = () => [reply()];
    act(() => { window.dispatchEvent(new Event('online')); });
    await waitFor(() => expect(messages()).toEqual(['success: Ticket N-tk-1: The reply was sent.']));
  });

  it('a refusal is said as before, and nothing is looked for', async () => {
    post = async () => json({ error: 'Draft is no longer active' }, 409);
    await press();
    await waitFor(() => expect(messages()).toEqual(['error: Draft is no longer active']));
    expect(screen.queryByTestId('ticket-ai-draft-not-known')).toBeNull();
  });

  it.each([['no answer', lost], ['a gateway page', async () => new Response('<html>', { status: 504 })]])('"Send as AI assistant", %s: it is not said that it failed', async (_name, answer) => {
    drafts = [{ ...draft, replyState: review }];
    post = answer;
    render(<TicketWorkbench ticketId="tk-1" />);
    await screen.findByTestId('ticket-ai-draft-reply');
    fireEvent.click(screen.getByTestId('ticket-ai-draft-reply-send-as-ai'));
    await waitFor(() => expect(messages()).toEqual(['warning: No answer came back, so it is not known whether this was sent.']));
  });
});
