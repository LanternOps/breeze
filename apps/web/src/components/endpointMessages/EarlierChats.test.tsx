import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const access = vi.hoisted(() => ({ enabled: true, read: true, send: true }));
vi.mock('@/lib/featureFlags', () => ({ get ENABLE_ENDPOINT_MESSAGING() { return access.enabled; } }));
vi.mock('@/lib/permissions', () => ({
  usePermissions: () => ({ can: (r: string, a: string) => r === 'endpoint_messages' &&
    ((a === 'read' && access.read) || (a === 'send' && access.send)) }),
}));
const api = vi.hoisted(() => ({
  listConversations: vi.fn(),
  getConversation: vi.fn(),
  sendChatMessage: vi.fn(),
  closeConversation: vi.fn(),
}));
const pollers = vi.hoisted(() => [] as Array<{ opts: any; start: any; stop: any }>);
vi.mock('@/lib/endpointChat', async (orig) => ({
  ...(await orig<typeof import('@/lib/endpointChat')>()),
  ...api,
  createConversationPoller: (opts: any) => {
    const p = { opts, start: vi.fn(), stop: vi.fn() };
    pollers.push(p);
    return { start: p.start, stop: p.stop };
  },
}));
const toast = vi.hoisted(() => vi.fn());
vi.mock('@/components/shared/Toast', () => ({ showToast: toast }));

import { ActionError } from '@/lib/runAction';
import EarlierChats from './EarlierChats';

const CID = '11111111-1111-4111-8111-111111111111';
const DEVICE = '22222222-2222-4222-8222-222222222222';

const conv = (over: Record<string, unknown> = {}) => ({
  hasText: true, id: CID, orgId: 'o', deviceId: DEVICE, status: 'open', allowUserReply: true, targetUsername: 'alice',
  errorCode: null, closeReason: null, openedBy: { id: 'u', name: 'Tess Tech' },
  createdAt: '2026-10-17T10:00:00.000Z', lastActivityAt: '2026-10-17T10:00:00.000Z', closedAt: null, ...over,
});
const m = (id: string, direction: 'to_user' | 'from_user', body: string, over: Record<string, unknown> = {}) => ({
  id, conversationId: CID, direction, body, senderName: direction === 'to_user' ? 'Tess Tech' : null,
  senderUsername: direction === 'from_user' ? 'CORP\\alice' : null,
  createdAt: '2026-10-17T10:00:01.000Z', deliveredAt: null, errorCode: null, ...over,
});

const props = { deviceId: DEVICE, orgId: 'o' };

beforeEach(() => {
  Object.values(api).forEach((f) => f.mockReset());
  pollers.length = 0;
  toast.mockReset();
  window.location.hash = '#tickets';
  access.enabled = access.read = access.send = true;
  api.listConversations.mockResolvedValue([conv()]);
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

describe('Earlier chats', () => {
  it.each([[false, true], [true, false]])('gates access (enabled %s, read %s)', (enabled, read) => {
    Object.assign(access, { enabled, read });
    const { container } = render(<EarlierChats {...props} />);
    expect(container).toBeEmptyDOMElement();
    expect(api.listConversations).not.toHaveBeenCalled();
  });

  it.each([[], [conv({ hasText: false })], [conv({ hasText: undefined })]].map(list => ({ list })))(
    'hides lists without text $list', async ({ list }) => {
      api.listConversations.mockResolvedValue(list);
      const { container } = render(<EarlierChats {...props} />);
      await act(async () => {});
      expect(api.listConversations).toHaveBeenCalledWith(DEVICE, 'o');
      expect(container).toBeEmptyDOMElement();
    },
  );

  it('warns without showing or toasting a list error', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    api.listConversations.mockRejectedValue(new Error('offline'));
    const { container } = render(<EarlierChats {...props} />);
    await waitFor(() => expect(warn).toHaveBeenCalled());
    expect(container).toBeEmptyDOMElement();
    expect(toast).not.toHaveBeenCalled();
  });

  it('shows newest first, filters empty chats and opens an ended transcript read-only', async () => {
    history.replaceState(null, '', '#tickets&filter=x');
    api.listConversations.mockResolvedValue([
      conv({ id: 'older', createdAt: '2025-01-01' }), conv({ id: 'empty', hasText: false }), conv({ status: 'closed' }),
    ]);
    api.getConversation.mockResolvedValue({ conversation: conv({ status: 'closed' }), messages: [m('m1', 'to_user', 'Earlier text')] });
    render(<EarlierChats {...props} />);
    await screen.findByText('Earlier chats');
    expect(screen.getAllByTestId(/^chat-conversation-/).map(el => el.dataset.testid)).toEqual([
      `chat-conversation-${CID}`, 'chat-conversation-older',
    ]);
    expect(screen.getByText('Ended')).toBeTruthy();
    expect(screen.getAllByText('Tess Tech')).toHaveLength(2);
    expect(screen.queryByRole('button', { name: /start chat/i })).toBeNull();
    expect(api.getConversation).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId(`chat-conversation-${CID}`));
    await screen.findByText('Earlier text');
    expect(location.hash).toBe(`#tickets&filter=x&chat=${CID}`);
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(screen.queryByTestId('chat-end')).toBeNull();
    expect(pollers).toHaveLength(0);
  });

  it('opens an older bookmark outside the newest page for the same device', async () => {
    history.replaceState(null, '', '#tickets&chat=older');
    api.getConversation.mockResolvedValue({
      conversation: conv({ id: 'older', status: 'closed' }), messages: [m('old', 'to_user', 'Older reply')],
    });
    render(<EarlierChats {...props} />);
    expect(await screen.findByText('Older reply')).toBeInTheDocument();
  });

  it.each([{ deviceId: 'another' }, { orgId: 'another' }])('rejects a mismatched bookmark %o', async mismatch => {
    history.replaceState(null, '', '#tickets&chat=other');
    api.getConversation.mockResolvedValue({
      conversation: conv({ id: 'other', ...mismatch }), messages: [m('other', 'to_user', 'Wrong thread')],
    });
    render(<EarlierChats {...props} />);
    await act(async () => {});
    expect(screen.queryByText('Wrong thread')).toBeNull();
    expect(pollers).toHaveLength(0);
    expect(screen.getByTestId(`chat-conversation-${CID}`)).toBeInTheDocument();
  });

  it.each([false, true])('gates live controls and read-only copy (send %s)', async send => {
    access.send = send;
    window.location.hash = `#tickets&chat=${CID}`;
    api.getConversation.mockResolvedValue({ conversation: conv(), messages: [m('m1', 'to_user', 'Live text')] });
    render(<EarlierChats {...props} />);
    expect(await screen.findByText('Live text')).toBeVisible();
    for (const id of ['chat-message-body', 'chat-message-send', 'chat-end']) {
      if (send) expect(screen.getByTestId(id)).toBeVisible();
      else expect(screen.queryByTestId(id)).toBeNull();
    }
    if (send) expect(screen.queryByText(/Use Start chat/)).toBeNull();
    else expect(screen.getByText(/Use Start chat/)).toBeVisible();
  });

  it.each(['send', 'close'])('disables the composer on chat_retired from %s', async (action) => {
    window.location.hash = `#tickets&chat=${CID}`;
    api.getConversation.mockResolvedValue({ conversation: conv(), messages: [] });
    api.sendChatMessage.mockRejectedValue(new ActionError('x', 409, 'chat_retired'));
    api.closeConversation.mockRejectedValue(new ActionError('x', 409, undefined, { error: 'chat_retired' }));
    render(<EarlierChats {...props} />);
    const input = await screen.findByRole('textbox');
    fireEvent.change(input, { target: { value: 'hello' } });
    fireEvent.click(screen.getByTestId(action === 'send' ? 'chat-message-send' : 'chat-end'));
    expect(await screen.findByTestId('chat-message-error')).toHaveTextContent(/Use Start chat/);
    expect(input).toBeDisabled();
    expect(screen.getByTestId('chat-message-send')).toBeDisabled();
    expect(screen.getByTestId('chat-end')).toBeDisabled();
    act(() => pollers.at(-1)!.opts.onUpdate({ conversation: conv({ status: 'closed' }), messages: [] }));
    expect(screen.getByText(/Use Start chat/)).toBeInTheDocument();
  });

  it('reads the selected conversation from the hash and loads it', async () => {
    window.location.hash = `#tickets&chat=${CID}`;
    api.getConversation.mockResolvedValue({
      conversation: conv(),
      messages: [m('m1', 'to_user', 'Please reboot'), m('m2', 'from_user', 'ok doing it')],
    });
    render(<EarlierChats {...props} />);
    await screen.findByText('Please reboot');
    expect(api.getConversation).toHaveBeenCalledWith(CID, undefined, 'o');
    // technician vs user clearly distinguished, attested username shown
    expect(screen.getByTestId('chat-message-m1').getAttribute('data-direction')).toBe('to_user');
    const reply = screen.getByTestId('chat-message-m2');
    expect(reply.getAttribute('data-direction')).toBe('from_user');
    expect(reply.textContent).toContain('CORP\\alice');
    await waitFor(() => expect(pollers.at(-1)?.start).toHaveBeenCalled());
  });

  it('renders bodies as plain text, never as HTML', async () => {
    window.location.hash = `#tickets&chat=${CID}`;
    api.getConversation.mockResolvedValue({ conversation: conv(), messages: [m('m1', 'from_user', '<img src=x onerror=alert(1)>')] });
    render(<EarlierChats {...props} />);
    const node = await screen.findByTestId('chat-message-m1');
    expect(node.querySelector('img')).toBeNull();
    expect(node.textContent).toContain('<img src=x onerror=alert(1)>');
  });

  it.each([
    ['chat_requires_assist', 'needs Breeze Assist on a Windows console session'],
    ['agent_unsupported', 'does not support chat'],
    ['open_timeout', 'did not respond'],
    ['chat_window_failed', 'could not show the chat window'],
  ])('failed conversation with errorCode %s renders its localized line', async (errorCode, expected) => {
    window.location.hash = `#tickets&chat=${CID}`;
    api.getConversation.mockResolvedValue({ conversation: conv({ status: 'failed', errorCode }), messages: [] });
    render(<EarlierChats {...props} />);
    expect((await screen.findByTestId('chat-status')).textContent).toContain(expected);
    expect(screen.queryByTestId('chat-message-body')).toBeNull();
    expect(screen.queryByTestId('chat-end')).toBeNull();
  });

  it('sends a message with a client messageId via the API client and appends it', async () => {
    window.location.hash = `#tickets&chat=${CID}`;
    api.getConversation.mockResolvedValue({ conversation: conv(), messages: [] });
    api.sendChatMessage.mockResolvedValue({ message: m('m9', 'to_user', 'next step') });
    render(<EarlierChats {...props} />);
    fireEvent.change(await screen.findByTestId('chat-message-body'), { target: { value: 'next step' } });
    fireEvent.click(screen.getByTestId('chat-message-send'));
    await waitFor(() => expect(api.sendChatMessage).toHaveBeenCalledTimes(1));
    expect(api.sendChatMessage.mock.calls[0]![0]).toBe(CID);
    expect(api.sendChatMessage.mock.calls[0]![1]).toMatchObject({ body: 'next step' });
    expect(api.sendChatMessage.mock.calls[0]![1].messageId).toMatch(/^[0-9a-f-]{36}$/);
    expect(await screen.findByTestId('chat-message-m9')).toBeTruthy();
    expect((screen.getByTestId('chat-message-body') as HTMLTextAreaElement).value).toBe('');
  });

  it('marks an undelivered technician message', async () => {
    window.location.hash = `#tickets&chat=${CID}`;
    api.getConversation.mockResolvedValue({
      conversation: conv(),
      messages: [m('m1', 'to_user', 'lost', { errorCode: 'chat_window_failed' })],
    });
    render(<EarlierChats {...props} />);
    expect((await screen.findByTestId('chat-undelivered-m1')).textContent).toContain('Not delivered');
  });

  it('End chat closes through the API client', async () => {
    window.location.hash = `#tickets&chat=${CID}`;
    api.getConversation.mockResolvedValue({ conversation: conv(), messages: [] });
    api.closeConversation.mockResolvedValue({ conversation: conv({ status: 'closed', closeReason: 'technician' }) });
    render(<EarlierChats {...props} />);
    fireEvent.click(await screen.findByTestId('chat-end'));
    await waitFor(() => expect(api.closeConversation).toHaveBeenCalledWith(CID, expect.any(Object), 'o'));
    await waitFor(() => expect(screen.queryByTestId('chat-message-body')).toBeNull());
    expect(screen.getByTestId('chat-status').textContent).toContain('ended');
  });

  it('applies poller updates (merge by id) and stops the poller on unmount', async () => {
    window.location.hash = `#tickets&chat=${CID}`;
    api.getConversation.mockResolvedValue({ conversation: conv(), messages: [m('m1', 'to_user', 'hi')] });
    const { unmount } = render(<EarlierChats {...props} />);
    await screen.findByText('hi');
    await waitFor(() => expect(pollers.length).toBeGreaterThan(0));
    const poller = pollers.at(-1)!;
    act(() => {
      poller.opts.onUpdate({ conversation: conv(), messages: [m('m1', 'to_user', 'hi'), m('m2', 'from_user', 'hello back')] });
    });
    expect(await screen.findByText('hello back')).toBeTruthy();
    expect(screen.getAllByTestId(/^chat-message-m/)).toHaveLength(2);
    unmount();
    expect(poller.stop).toHaveBeenCalled();
  });

  it('Back to the list clears the selection from the hash', async () => {
    window.location.hash = `#tickets&chat=${CID}`;
    api.getConversation.mockResolvedValue({ conversation: conv({ status: 'closed' }), messages: [] });
    render(<EarlierChats {...props} />);
    fireEvent.click(await screen.findByTestId('chat-back'));
    await waitFor(() => expect(window.location.hash).toBe('#tickets'));
  });
  it('seeds the poller cursor from updatedAt and shows the undelivered marker when a later poll flags a message (W1)', async () => {
    window.location.hash = `#tickets&chat=${CID}`;
    api.getConversation.mockResolvedValue({
      conversation: conv(),
      messages: [m('m1', 'to_user', 'hi', { updatedAt: '2026-10-17T10:00:09.000Z' })],
    });
    render(<EarlierChats {...props} />);
    await screen.findByText('hi');
    await waitFor(() => expect(pollers.length).toBeGreaterThan(0));
    const poller = pollers.at(-1)!;
    expect(poller.opts.initialSince).toBe('2026-10-17T10:00:09.000Z');
    expect(screen.queryByTestId('chat-undelivered-m1')).toBeNull();
    act(() => {
      poller.opts.onUpdate({
        conversation: conv(),
        messages: [m('m1', 'to_user', 'hi', { errorCode: 'chat_window_failed', updatedAt: '2026-10-17T10:00:12.000Z' })],
      });
    });
    expect(await screen.findByTestId('chat-undelivered-m1')).toBeTruthy();
  });

  it('shows a notice when close reports agentNotified:false, none when true (W2)', async () => {
    window.location.hash = `#tickets&chat=${CID}`;
    api.getConversation.mockResolvedValue({ conversation: conv(), messages: [] });
    api.closeConversation.mockResolvedValue({ conversation: conv({ status: 'closed' }), alreadyClosed: false, agentNotified: false });
    const { unmount } = render(<EarlierChats {...props} />);
    fireEvent.click(await screen.findByTestId('chat-end'));
    expect((await screen.findByTestId('chat-close-notice')).textContent).toBe(
      "The chat is closed here. The user's chat window may stay open until their device reconnects or they reply.",
    );
    unmount();
    api.closeConversation.mockResolvedValue({ conversation: conv({ status: 'closed' }), alreadyClosed: false, agentNotified: true });
    render(<EarlierChats {...props} />);
    fireEvent.click(await screen.findByTestId('chat-end'));
    await waitFor(() => expect(screen.getByTestId('chat-status').textContent).toContain('ended'));
    expect(screen.queryByTestId('chat-close-notice')).toBeNull();
  });

  it('shows a paused banner after a poll failure and clears it on the next success (W3)', async () => {
    window.location.hash = `#tickets&chat=${CID}`;
    api.getConversation.mockResolvedValue({ conversation: conv(), messages: [] });
    render(<EarlierChats {...props} />);
    await waitFor(() => expect(pollers.length).toBeGreaterThan(0));
    const poller = pollers.at(-1)!;
    expect(screen.queryByTestId('chat-updates-paused')).toBeNull();
    act(() => poller.opts.onError(new Error('net'), false));
    expect((await screen.findByTestId('chat-updates-paused')).textContent).toBe('Live updates paused — retrying');
    act(() => poller.opts.onUpdate({ conversation: conv(), messages: [] }));
    await waitFor(() => expect(screen.queryByTestId('chat-updates-paused')).toBeNull());
  });

  it('treats a terminal poll error as "no longer available" with no retry banner (W3)', async () => {
    window.location.hash = `#tickets&chat=${CID}`;
    api.getConversation.mockResolvedValue({ conversation: conv(), messages: [] });
    render(<EarlierChats {...props} />);
    await waitFor(() => expect(pollers.length).toBeGreaterThan(0));
    act(() => pollers.at(-1)!.opts.onError(new Error('gone'), true));
    expect((await screen.findByTestId('chat-unavailable')).textContent).toBe('This chat is no longer available');
    expect(screen.queryByTestId('chat-updates-paused')).toBeNull();
    expect(screen.queryByTestId('chat-message-body')).toBeNull();
  });

  it('suppresses the runAction toast for send errors rendered inline', async () => {
    window.location.hash = `#tickets&chat=${CID}`;
    api.getConversation.mockResolvedValue({ conversation: conv(), messages: [] });
    api.sendChatMessage.mockRejectedValue(new ActionError('x', 500, undefined, { error: 'whatever' }));
    render(<EarlierChats {...props} />);
    fireEvent.change(await screen.findByTestId('chat-message-body'), { target: { value: 'yo' } });
    fireEvent.click(screen.getByTestId('chat-message-send'));
    await screen.findByTestId('chat-message-error');
    const sendOpts = api.sendChatMessage.mock.calls[0]![2];
    expect([400, 403, 404, 409, 429, 500, 503].every((st) => sendOpts.suppressErrorToast(st, undefined))).toBe(true);
    expect(toast).not.toHaveBeenCalled();
  });
});
