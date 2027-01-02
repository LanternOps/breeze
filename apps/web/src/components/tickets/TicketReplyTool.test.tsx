import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { navigateTo } from '@/lib/navigation';
import { clearTicketComposerDrafts, getTicketComposerDraft } from '@/lib/ticketComposerDrafts';
import { fetchWithAuth, useAuthStore } from '@/stores/auth';
import { resetTicketSessionStoreForTests, useTicketSessionStore } from '@/stores/ticketSessionStore';
import TicketReplyTool from './TicketReplyTool';

vi.mock('@/stores/auth', async () => {
  const { create } = await import('zustand');
  return {
    fetchWithAuth: vi.fn(), registerOrgIdProvider: vi.fn(),
    useAuthStore: create(() => ({ user: { id: 'u1', permissions: [{ resource: 'devices', action: 'read' }] as Array<{ resource: string; action: string }> }, sessionGeneration: 1 })),
  };
});
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));

const request = vi.mocked(fetchWithAuth);
const state = useTicketSessionStore.getState;
const carried = {
  ticketId: 't1', orgId: 'o1', number: '123', subject: 'Printer',
  deviceId: 'd1', deviceHostname: 'Laptop', osAccount: 'Alex',
};
const ticket = {
  id: 't1', orgName: 'Example', assist: {}, description: 'Opening message',
  submitterName: 'Alex', submitterEmail: 'alex@example.com', createdAt: '2026-12-13T12:00:00Z',
  comments: [{ id: 'note', commentType: 'comment', isPublic: false, content: 'Private note' }],
};
const response = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const click = (name: string) => fireEvent.click(screen.getByRole('button', { name }));
const close = () => fireEvent.click(screen.getByTestId('ticket-reply-close'));

beforeEach(async () => {
  request.mockReset().mockImplementation(async (_, init) => {
    if (init?.method === 'PUT') return response({ claimId: 'c1', live: { name: 'Alex' }, expiresInMs: 45000 });
    if (init?.method === 'DELETE') return new Response(null, { status: 204 });
    return response({ data: ticket });
  });
  state().carry(carried);
  await state().refresh();
});

afterEach(() => {
  cleanup();
  resetTicketSessionStoreForTests();
  clearTicketComposerDrafts();
});

it('shows linked context, compact public thread and composer, and opens the ticket', async () => {
  render(<TicketReplyTool />);
  expect(screen.getByRole('link', { name: '#123 Printer' })).toHaveAttribute('href', '/tickets/t1');
  expect(screen.getByText('Example')).toBeVisible();
  expect(screen.getByRole('link', { name: 'Laptop' })).toHaveAttribute('href', '/devices/d1');
  expect(screen.getByText('OS account')).toBeVisible();
  // #14084: the device, the label and the name read as three things, not
  // "Laptop OS account Alex".
  const account = screen.getByTestId('ticket-reply-os-account');
  expect(account.previousElementSibling).toHaveAttribute('aria-hidden', 'true');
  expect(account.previousElementSibling).toHaveTextContent('·');
  expect(within(account).getByText('Alex')).toHaveClass('font-medium', 'text-foreground');
  expect(screen.getByText('Opening message')).toBeVisible();
  expect(screen.queryByText('Private note')).toBeNull();
  expect(screen.queryByTestId('ticket-workbench-description-edit-btn')).toBeNull();
  expect(screen.queryByTestId('ticket-composer-tab-internal')).toBeNull();
  expect(screen.getByTestId('ticket-composer-recipient')).toHaveTextContent('Reply to Alex · via Breeze Assist');
  expect(screen.getByText('via Breeze Assist')).toBeVisible();
  const input = screen.getByTestId('ticket-composer-input');
  input.focus();
  fireEvent.change(input, { target: { value: 'Reply' } });
  await act(() => state().refresh());
  expect(input).toHaveFocus();
  fireEvent.click(screen.getByTestId('ticket-composer-send'));
  await waitFor(() => expect(input).toHaveValue(''));
  expect(request).toHaveBeenCalledWith('/tickets/t1/comments', expect.objectContaining({
    method: 'POST', body: JSON.stringify({ content: 'Reply', isPublic: true, attachmentIds: [] }),
  }));
  fireEvent.click(screen.getByTestId('ticket-reply-open-ticket'));
  expect(navigateTo).toHaveBeenCalledWith('/tickets/t1');
});

it('names the device without a link for a person who may not view devices', () => {
  const before = useAuthStore.getState().user;
  useAuthStore.setState({ user: { ...before, permissions: [] } as never });
  render(<TicketReplyTool />);
  expect(screen.getByText('Laptop')).toBeVisible();
  expect(screen.queryByRole('link', { name: 'Laptop' })).toBeNull();
  cleanup();
  useAuthStore.setState({ user: before });
});

it('joins, disables while joining, leaves and puts away immediately when idle', async () => {
  render(<TicketReplyTool />);
  click('Join live');
  expect(screen.getByRole('button', { name: 'Joining…' })).toBeDisabled();
  await screen.findByText('Leave live');
  expect(screen.getByTestId('ticket-reply-live')).toHaveTextContent('● Live');
  await act(async () => { click('Leave live'); });
  expect(state().claimed).toBeNull();
  close();
  expect(state().carried).toBeNull();
});

it('requires confirmation to close a live reply and supports cancel', async () => {
  await state().join('t1');
  render(<TicketReplyTool />);
  close();
  expect(screen.getByText('Leave live and close Ticket reply?')).toBeVisible();
  click('Cancel');
  expect(state().claimed).toBe('t1');
  close();
  fireEvent.click(within(screen.getByRole('dialog')).getByText('Leave live'));
  await waitFor(() => expect(state().carried).toBeNull());
  expect(state().claimed).toBeNull();
});

it('confirms a takeover before sending it', async () => {
  request.mockResolvedValueOnce(response({ code: 'presence_held', live: { name: 'Sam' } }, 409));
  await state().join('t1');
  render(<TicketReplyTool />);
  expect(screen.getByText('Sam is live')).toBeVisible();
  click('Take over live');
  expect(screen.getByText('Take over live from Sam? They will be told.')).toBeVisible();
  expect(request).toHaveBeenCalledTimes(2);
  fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Take over live' }));
  await screen.findByText('Leave live');
  expect(request).toHaveBeenCalledWith('/tickets/t1/assist-presence?client=web&takeover=1', { method: 'PUT' });
});

it.each([null, { id: 't2', number: '456' }])('offers to switch from elsewhere (%j)', async other => {
  request.mockResolvedValueOnce(response({ code: 'live_elsewhere', ticket: other }, 409));
  await state().join('t1');
  render(<TicketReplyTool />);
  if (other) expect(screen.getByRole('link', { name: /456/ })).toHaveAttribute('href', '/tickets/t2');
  else expect(screen.getByText('You are live on another ticket.')).toBeVisible();
  click('Leave it and join here');
  await screen.findByText('Leave live');
  expect(request).toHaveBeenCalledWith('/tickets/t1/assist-presence?client=web&switch=1', { method: 'PUT' });
});

it('keeps the first claim and draft when carrying a second ticket until explicitly leaving', async () => {
  await state().join('t1');
  render(<TicketReplyTool />);
  fireEvent.change(screen.getByTestId('ticket-composer-input'), { target: { value: 'Unsent' } });
  request.mockResolvedValueOnce(response({ data: { ...ticket, id: 't2' } }));
  await act(async () => {
    state().carry({ ...carried, ticketId: 't2', number: '456' });
    await state().refresh();
  });
  expect(state().claimed).toBe('t1');
  const row = screen.getByTestId('ticket-reply-still-live');
  expect(within(row).getByRole('link')).toHaveAttribute('href', '/tickets/t1');
  expect(screen.getByTestId('ticket-composer-input')).toHaveValue('');
  await act(async () => { click('Leave live there'); });
  expect(state().claimed).toBeNull();
  expect(getTicketComposerDraft('t1')?.content).toBe('Unsent');
});

it.each([
  [{ status: 'closed' }, /closed/, null],
  [{ mergedIntoTicketId: 't2' }, /merged/, 'the new ticket'],
  [{ continuedAs: { ticketId: 't2', ticketNumber: '456' } }, /moved|continued/, '#456'],
] as const)('ends live and explains %j', async (fields, line, link) => {
  await state().join('t1');
  render(<TicketReplyTool />);
  request.mockResolvedValueOnce(response({ data: { ...ticket, ...fields } }));
  await act(() => state().refresh());
  expect(state().claimed).toBeNull();
  const ended = screen.getByTestId('ticket-reply-ended');
  expect(ended).toHaveTextContent(line);
  if (link) expect(within(ended).getByRole('link', { name: link })).toHaveAttribute('href', '/tickets/t2');
  expect(screen.queryByText('Join live')).toBeNull();
});

it('names the new holder after a takeover', () => {
  useTicketSessionStore.setState({ live: { ...state().live, ticketId: 't1', phase: 'ended', end: 'presence_taken', holderName: 'Sam' } });
  render(<TicketReplyTool />);
  expect(screen.getByText('Sam joined live. You are no longer live.')).toBeVisible();
});

it('yields to its page and loads an empty thread on return', async () => {
  useTicketSessionStore.setState({ pageTicketId: 't1', thread: { ...state().thread, ticket: null } });
  const { container } = render(<TicketReplyTool />);
  expect(container).toBeEmptyDOMElement();
  act(() => useTicketSessionStore.setState({ pageTicketId: null }));
  expect(screen.getByTestId('ticket-reply-loading')).toBeVisible();
  expect(await screen.findByText('Opening message')).toBeVisible();
});

it('retries a failed read and offers put away after access is lost', async () => {
  request.mockResolvedValueOnce(response({}, 500));
  await state().refresh();
  render(<TicketReplyTool />);
  request.mockResolvedValueOnce(response({}, 403));
  fireEvent.click(screen.getByTestId('ticket-reply-retry'));
  expect(await screen.findByTestId('ticket-reply-no-permission')).toHaveTextContent('You no longer have access to this ticket.');
  expect(screen.queryByTestId('ticket-composer')).toBeNull();
  click('Put away');
  expect(state().carried).toBeNull();
});

it('refreshes cached messages when the page hands back a non-live reply', async () => {
  render(<TicketReplyTool />);
  let unregister!: () => void;
  act(() => { unregister = state().registerPage('t1', vi.fn()); });
  request.mockResolvedValueOnce(response({ data: { ...ticket, status: 'closed' } }));
  act(() => unregister());
  expect(await screen.findByTestId('ticket-reply-ended')).toHaveTextContent('closed');
});

it('discards a close confirmation when the claim ends', async () => {
  await state().join('t1');
  render(<TicketReplyTool />);
  close();
  act(() => state().endLive('t1', 'presence_taken'));
  expect(screen.queryByRole('dialog')).toBeNull();
  await act(() => state().join('t1'));
  expect(screen.queryByRole('dialog')).toBeNull();
});

it('renders the hostname as text and omits Join live without Assist', async () => {
  useTicketSessionStore.setState({ carried: { ...carried, deviceId: null } });
  request.mockResolvedValueOnce(response({ data: { ...ticket, assist: null } }));
  await state().refresh();
  render(<TicketReplyTool />);
  expect(screen.getByText('Laptop')).toBeVisible();
  expect(screen.queryByRole('link', { name: 'Laptop' })).toBeNull();
  expect(screen.queryByText('Join live')).toBeNull();
});

it('shows the restored upload notice and sends the replacement attachment through the session', async () => {
  useTicketSessionStore.setState({ thread: { ...state().thread, notice: 'tickets:ticketReply.attachAgain' } });
  render(<TicketReplyTool />);
  expect(screen.getByText(/Attach them again before sending/)).toBeVisible();
  request.mockResolvedValueOnce(response({ data: { id: 'file1' } }));
  fireEvent.change(screen.getByTestId('ticket-composer-file-input'), {
    target: { files: [new File(['test'], 'example.png', { type: 'image/png' })] },
  });
  await waitFor(() => expect(state().attachments.t1?.[0]?.id).toBe('file1'));
  fireEvent.change(screen.getByTestId('ticket-composer-input'), { target: { value: 'Attached' } });
  fireEvent.click(screen.getByTestId('ticket-composer-send'));
  await waitFor(() => expect(screen.getByTestId('ticket-composer-input')).toHaveValue(''));
  expect(request).toHaveBeenCalledWith('/tickets/t1/comments', expect.objectContaining({
    method: 'POST', body: JSON.stringify({ content: 'Attached', isPublic: true, attachmentIds: ['file1'] }),
  }));
});

it('opens on the newest message and follows new ones only while at the bottom', async () => {
  const at = (scroller: HTMLElement, top: number) => {
    Object.defineProperty(scroller, 'scrollHeight', { configurable: true, value: 1000 });
    Object.defineProperty(scroller, 'clientHeight', { configurable: true, value: 200 });
    scroller.scrollTop = top;
  };
  const message = (id: string) => ({ id, commentType: 'comment', isPublic: true, content: id, createdAt: '2026-12-13T12:00:00Z' });
  act(() => useTicketSessionStore.setState({ thread: { ...state().thread, ticket: { ...state().thread.ticket!, comments: [message('m1')] } } as never }));
  render(<TicketReplyTool />);
  const scroller = screen.getByTestId('ticket-reply-thread');
  expect(scroller.scrollTop).toBe(scroller.scrollHeight);
  at(scroller, 800);
  act(() => useTicketSessionStore.setState({ thread: { ...state().thread, ticket: { ...state().thread.ticket!, comments: [message('m1'), message('m2')] } } as never }));
  expect(scroller.scrollTop).toBe(1000);
  // Reading earlier messages: a new one does not pull the view down.
  at(scroller, 100);
  fireEvent.scroll(scroller);
  act(() => useTicketSessionStore.setState({ thread: { ...state().thread, ticket: { ...state().thread.ticket!, comments: [message('m1'), message('m2'), message('m3')] } } as never }));
  expect(scroller.scrollTop).toBe(100);
});

it.each([
  ['presence_moved', 'Sam', /another device|another client|another browser|continued/i],
  ['presence_taken', 'Sam', /Sam/],
  ['presence_taken', null, /another technician/i],
  ['away', null, null],
  ['connection', null, null],
  ['scope_changed', null, null],
] as const)('shows the ended line for %s (holder %s)', async (end, holderName, pattern) => {
  const en = (await import('../../locales/en/tickets.json')).default as { ticketWorkbench: { assistLive: { ended: Record<string, string> } } };
  act(() => useTicketSessionStore.setState({ live: { ...state().live, ticketId: 't1', phase: 'ended', end, holderName } }));
  render(<TicketReplyTool />);
  const line = screen.getByTestId('ticket-reply-live');
  const template = en.ticketWorkbench.assistLive.ended[end];
  expect(template).toBeTruthy();
  if (pattern) expect(line).toHaveTextContent(pattern);
  else expect(line).toHaveTextContent(template.replace(/\{\{\w+\}\}/g, '').trim().slice(0, 20));
});

it('offers Retry join on the carried ticket after a connection failure', async () => {
  useTicketSessionStore.setState({ live: { ...state().live, ticketId: 't1', phase: 'ended', end: 'connection' } });
  render(<TicketReplyTool />);
  click('Retry join');
  await waitFor(() => expect(state().claimed).toBe('t1'));
});
