// @vitest-environment jsdom
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// jsdom has no scrollIntoView; ChatView calls it on every message change.
Element.prototype.scrollIntoView = vi.fn();

vi.mock('../lib/helperFetch', () => ({
  helperRequest: vi.fn(),
  getTauriInvoke: vi.fn(async () => null),
  requireDevBearerToken: vi.fn(),
}));
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(async () => undefined) }));
vi.mock('../home/osAccount', () => ({
  useOsAccount: () => ({ username: 'dlopez', realName: 'Dana Lopez' }),
  greetingName: () => 'Dana',
}));
vi.mock('../requests/windowShowing', () => ({ windowShowing: vi.fn(async () => true), onWindowShown: vi.fn(() => () => {}) }));

import ChatView from '../components/shell/ChatView';
import { helperRequest } from '../lib/helperFetch';
import { setUiContext } from '../i18n/uiContext';
import { resetRequestsForTests, REQUEST_TEXT_MAX, useRequestsStore } from '../requests/requestsStore';
import { summary, thread } from '../requests/testFixtures';
import { useCapabilitiesStore } from '../shell/capabilitiesStore';
import { ShellIdentityContext, type ShellIdentity } from '../shell/identity';
import { ShellNavContext } from '../shell/nav';
import { processSSELines, resetProposalLogForTests, useChatStore } from '../stores/chatStore';

const API = 'https://api.example.test/api/v1/helper/requests';
const SESSION = '9b1d3c5e-7f21-4a63-8b45-c6d7e8f90a1b';
const P1 = '3f2a8c1e-5b7d-4e9f-a1c2-0d4b6e8f9a7c';
const P2 = '4a3b9d2f-6c8e-4f0a-b2d3-1e5c7f9a0b8d';
const A = '11111111-1111-4111-8111-111111111111';
const NONCE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const NORTHWIND: ShellIdentity = {
  identity: { partnerName: 'Northwind IT', primaryColor: null, logo: null, support: null },
  logoUrl: null,
  locale: 'en',
};
const NONE: ShellIdentity = { identity: null, logoUrl: null, locale: null };

const go = vi.fn();
function renderChat(identity: ShellIdentity = NORTHWIND, tab: 'assistant' | 'files' = 'assistant') {
  const wrap = (node: ReactNode) => (
    <ShellIdentityContext.Provider value={identity}>
      <ShellNavContext.Provider value={{ tab, go }}>{node}</ShellNavContext.Provider>
    </ShellIdentityContext.Provider>
  );
  return render(wrap(<ChatView draft="" setDraft={() => {}} />));
}

const res = (status: number, body: unknown = {}) => ({ ok: status >= 200 && status < 300, status, body: JSON.stringify(body) });
function api(routes: Record<string, unknown | (() => unknown)>) {
  vi.mocked(helperRequest).mockImplementation(async (_c, url, opts) => {
    const key = `${opts.method ?? 'GET'} ${url.replace(API, '') || '/'}`;
    const hit = routes[key];
    if (hit === undefined) return res(404);
    const v = typeof hit === 'function' ? (hit as () => unknown)() : hit;
    if (v instanceof Error) throw v;
    return v as ReturnType<typeof res>;
  });
}
const posts = () =>
  vi.mocked(helperRequest).mock.calls.filter(([, , o]) => o.method === 'POST').map(([, url, o]) => ({ url, body: JSON.parse(o.body!) }));

function proposal(over: Record<string, unknown> = {}) {
  return { type: 'request_proposal', proposalId: P1, subject: 'Printer offline', summary: 'It stopped printing after the update.', wantsPerson: false, ...over };
}

/** Feed stream events through processSSELines, as sendMessage does for the stream of `session`. */
async function streamFor(session: string | null, ...events: unknown[]) {
  const set = (fn: (s: never) => object) => useChatStore.setState(fn as never);
  const setDirect = (partial: object) => useChatStore.setState(partial as never);
  const lines = events.flatMap((e) => ['event: request_proposal', `data: ${typeof e === 'string' ? e : JSON.stringify(e)}`]);
  await act(async () => {
    await processSSELines(lines, { value: 'm1' }, set as never, setDirect as never, session);
  });
}
const stream = (...events: unknown[]) => streamFor(SESSION, ...events);
const noCard = () => expect(screen.queryByRole('group', { name: /Suggested request/ })).toBeNull();
const quote = () => within(card()).getByRole('blockquote', { name: 'Suggested request' });

function requestsOn(on = true) {
  useCapabilitiesStore.setState({ server: { assistant: 'on', requests: on ? 'on' : 'off', firstTab: 'home' } });
}

const card = () => screen.getByRole('group', { name: /Suggested request/ });

beforeEach(() => {
  vi.useRealTimers();
  sessionStorage.clear();
  resetRequestsForTests();
  resetProposalLogForTests();
  vi.mocked(helperRequest).mockReset();
  go.mockReset();
  act(() => setUiContext({ locale: 'en' }));
  requestsOn(true);
  useChatStore.setState({
    agentConfig: { api_url: 'https://api.example.test', agent_id: 'a1' },
    connectionState: 'connected',
    sessionId: SESSION,
    messages: [{ id: 'm1', role: 'assistant', content: 'Let me get someone to look at this.', createdAt: new Date() }],
    isStreaming: false,
    proposals: {},
  } as never);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('the request proposal card', () => {
  it('a request_proposal event renders the card', async () => {
    renderChat();
    await stream(proposal({ subject: '**Printer** <b>offline</b>' }));
    const group = card();
    // Plain text, in order: subject, summary, what is included, who can read.
    const texts = within(group).getAllByText(/.+/, { selector: 'p, h3' }).map((el) => el.textContent);
    expect(texts).toEqual([
      '**Printer** <b>offline</b>',
      'It stopped printing after the update.',
      "Included: this computer's name, your account name and this summary.",
      'Northwind IT can also read this conversation, as it is when you send.',
    ]);
    // The model's text sits in its own labelled block; the notes and buttons do not.
    expect(within(quote()).getByText('**Printer** <b>offline</b>')).toBeInTheDocument();
    expect(within(quote()).getByText('It stopped printing after the update.')).toBeInTheDocument();
    expect(within(quote()).queryByText(/Included:/)).toBeNull();
    expect(within(quote()).queryByRole('button')).toBeNull();
    expect(group.querySelector('b')).toBeNull();
    expect(within(group).getByText('**Printer** <b>offline</b>')).toHaveAttribute('dir', 'auto');
    expect(within(group).getByText('It stopped printing after the update.')).toHaveAttribute('dir', 'auto');
    const buttons = within(group).getAllByRole('button').map((b) => b.textContent);
    expect(buttons).toEqual(['Send', 'Edit', 'Not now']);
    expect(posts()).toEqual([]);
  });

  it('the disclosure line names the provider, or the support team without one', async () => {
    const { unmount } = renderChat();
    await stream(proposal());
    expect(within(card()).getByText('Northwind IT can also read this conversation, as it is when you send.')).toBeInTheDocument();
    unmount();
    renderChat(NONE);
    expect(within(card()).getByText('Your support team can also read this conversation, as it is when you send.')).toBeInTheDocument();
  });

  it('a malformed event renders nothing and does not throw', async () => {
    renderChat();
    await stream(
      proposal({ subject: 7 }),
      proposal({ proposalId: 'nope' }),
      proposal({ summary: 'x'.repeat(2_001) }),
      proposal({ wantsPerson: 'yes' }),
      '{"type":"request_proposal",',
    );
    expect(screen.queryByRole('group', { name: /Suggested request/ })).toBeNull();
    expect(useChatStore.getState().messages).toHaveLength(1);
  });

  it('a duplicate proposalId renders one card', async () => {
    renderChat();
    await stream(proposal(), proposal({ subject: 'Something else' }));
    expect(screen.getAllByRole('group', { name: /Suggested request/ })).toHaveLength(1);
    expect(within(card()).getByText('Printer offline')).toBeInTheDocument();
  });

  it('with requests off the event is dropped', async () => {
    requestsOn(false);
    renderChat();
    await stream(proposal());
    expect(screen.queryByRole('group', { name: /Suggested request/ })).toBeNull();
    act(() => requestsOn(true));
    expect(screen.queryByRole('group', { name: /Suggested request/ })).toBeNull();
  });

  it('Send posts entryPoint chat with the session id and opens the thread', async () => {
    api({ 'POST /': res(201, summary()), [`GET /${A}`]: res(200, thread()) });
    renderChat();
    await stream(proposal({ wantsPerson: true }));
    await act(async () => fireEvent.click(within(card()).getByRole('button', { name: 'Send: Printer offline' })));
    const [post] = posts();
    expect(post!.url).toBe(API);
    expect(post!.body).toEqual({
      entryPoint: 'chat',
      subject: 'Printer offline',
      text: 'It stopped printing after the update.',
      wantsPerson: true,
      sessionId: SESSION,
      clientNonce: expect.stringMatching(NONCE),
    });
    expect(go).toHaveBeenCalledWith('requests');
    expect(useRequestsStore.getState().view).toEqual({ kind: 'thread', id: A });
    const sent = screen.getByRole('group', { name: /Suggested request/ });
    expect(within(sent).getByText('Request sent.')).toBeInTheDocument();
    go.mockReset();
    fireEvent.click(within(sent).getByRole('button', { name: 'Open: Printer offline' }));
    expect(go).toHaveBeenCalledWith('requests');
  });

  it('a double click sends once, and the buttons are disabled while sending', async () => {
    let finish: (v: unknown) => void = () => {};
    vi.mocked(helperRequest).mockImplementation(
      (_c, _u, o) => (o.method === 'POST' ? new Promise((r) => (finish = r)) : Promise.resolve(res(200, thread()))) as never,
    );
    renderChat();
    await stream(proposal());
    const send = within(card()).getByRole('button', { name: 'Send: Printer offline' });
    act(() => {
      fireEvent.click(send);
      fireEvent.click(send);
    });
    expect(posts()).toHaveLength(1);
    for (const b of within(card()).getAllByRole('button')) expect(b).toBeDisabled();
    await act(async () => finish(res(201, summary())));
    expect(posts()).toHaveLength(1);
  });

  it('a timeout keeps the text and nonce, and Try again sends the same nonce', async () => {
    vi.useFakeTimers();
    vi.mocked(helperRequest).mockImplementationOnce(() => new Promise(() => {}) as never);
    renderChat();
    await stream(proposal());
    act(() => fireEvent.click(within(card()).getByRole('button', { name: 'Send: Printer offline' })));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_000);
    });
    expect(within(card()).getByRole('alert')).toHaveTextContent("Couldn't connect. Check your connection, then try again. What you wrote is kept.");
    expect(within(card()).getByText('Printer offline')).toBeInTheDocument();
    // The outcome is unknown: the text is fixed, so a retry sends what was sent.
    expect(within(card()).queryByRole('button', { name: /^Edit/ })).toBeNull();
    expect(within(card()).getAllByRole('button').map((b) => b.textContent)).toEqual(['Try again', 'Not now']);
    vi.useRealTimers();
    api({ 'POST /': res(201, summary()), [`GET /${A}`]: res(200, thread()) });
    await act(async () => fireEvent.click(within(card()).getByRole('button', { name: 'Try again: Printer offline' })));
    const [first, second] = posts();
    expect(second!.body).toEqual(first!.body);
    expect(within(card()).getByText('Request sent.')).toBeInTheDocument();
  });

  it.each([
    [409, { code: 'nonce_conflict' }, 'This may already have been sent. Check the conversation before sending again.'],
    [403, { code: 'requests_unavailable' }, "Requests aren't available right now. What you wrote is kept."],
    [429, { error: 'Too many requests' }, "You've sent several messages in a short time. Wait a few minutes and try again. What you wrote is kept."],
  ])('a %s answer shows the send form wording and keeps the card', async (status, body, text) => {
    api({ 'POST /': res(status, body) });
    renderChat();
    await stream(proposal());
    await act(async () => fireEvent.click(within(card()).getByRole('button', { name: 'Send: Printer offline' })));
    expect(within(card()).getByRole('alert')).toHaveTextContent(text);
    expect(go).not.toHaveBeenCalled();
    expect(within(card()).getByText('It stopped printing after the update.')).toBeInTheDocument();
  });

  it('Edit lets the person change subject and summary before sending', async () => {
    api({ 'POST /': res(201, summary()), [`GET /${A}`]: res(200, thread()) });
    renderChat();
    await stream(proposal());
    fireEvent.click(within(card()).getByRole('button', { name: 'Edit: Printer offline' }));
    const subject = within(card()).getByLabelText('Subject');
    const text = within(card()).getByLabelText('Summary');
    expect(subject).toHaveValue('Printer offline');
    expect(text).toHaveValue('It stopped printing after the update.');
    expect(subject).toHaveAttribute('dir', 'auto');
    expect(text).toHaveAttribute('dir', 'auto');
    fireEvent.change(subject, { target: { value: 'Office printer offline' } });
    fireEvent.change(text, { target: { value: 'Nothing prints from Word since Monday.' } });
    await act(async () => fireEvent.click(within(card()).getByRole('button', { name: 'Send: Office printer offline' })));
    expect(posts()[0]!.body).toMatchObject({ subject: 'Office printer offline', text: 'Nothing prints from Word since Monday.' });
  });

  it('edited text over the limit, or empty, cannot be sent', async () => {
    renderChat();
    await stream(proposal());
    fireEvent.click(within(card()).getByRole('button', { name: 'Edit: Printer offline' }));
    const subject = within(card()).getByLabelText('Subject');
    expect(subject).toHaveAttribute('maxLength', '120');
    fireEvent.change(subject, { target: { value: 's'.repeat(121) } });
    let send = within(card()).getByRole('button', { name: /^Send: / });
    expect(send).toBeDisabled();
    expect(within(card()).getByText('121 of 120 characters. Shorten this to send.')).toBeInTheDocument();
    fireEvent.click(send);
    fireEvent.change(subject, { target: { value: 'Printer offline' } });
    fireEvent.change(within(card()).getByLabelText('Summary'), { target: { value: 'x'.repeat(REQUEST_TEXT_MAX + 1) } });
    send = within(card()).getByRole('button', { name: /^Send: / });
    expect(send).toBeDisabled();
    fireEvent.change(within(card()).getByLabelText('Summary'), { target: { value: '   ' } });
    expect(within(card()).getByRole('button', { name: /^Send: / })).toBeDisabled();
    expect(posts()).toEqual([]);
  });

  it('Not now dismisses the card and files nothing, and stays dismissed across a tab switch', async () => {
    const first = renderChat();
    await stream(proposal());
    fireEvent.click(within(card()).getByRole('button', { name: 'Not now: Printer offline' }));
    expect(screen.queryByRole('group', { name: /Suggested request/ })).toBeNull();
    first.unmount();
    renderChat();
    expect(screen.queryByRole('group', { name: /Suggested request/ })).toBeNull();
    expect(vi.mocked(helperRequest)).not.toHaveBeenCalled();
    expect(sessionStorage.length).toBe(0);
  });

  it('the sent state survives a tab switch', async () => {
    api({ 'POST /': res(201, summary()), [`GET /${A}`]: res(200, thread()) });
    const first = renderChat();
    await stream(proposal());
    await act(async () => fireEvent.click(within(card()).getByRole('button', { name: 'Send: Printer offline' })));
    first.unmount();
    renderChat();
    expect(within(card()).getByText('Request sent.')).toBeInTheDocument();
  });

  it('several cards have distinct button names', async () => {
    renderChat();
    await stream(proposal(), proposal({ proposalId: P2, subject: 'VPN drops' }));
    expect(screen.getAllByRole('group', { name: /Suggested request/ })).toHaveLength(2);
    for (const verb of ['Send', 'Edit', 'Not now']) {
      expect(screen.getByRole('button', { name: `${verb}: Printer offline` })).toBeInTheDocument();
      expect(screen.getByRole('button', { name: `${verb}: VPN drops` })).toBeInTheDocument();
    }
  });

  it('a new conversation forgets its proposals', async () => {
    renderChat();
    await stream(proposal());
    await act(async () => useChatStore.getState().clearMessages());
    expect(useChatStore.getState().proposals).toEqual({});
    expect(screen.queryByRole('group', { name: /Suggested request/ })).toBeNull();
  });
  it('a definite refusal keeps editing available', async () => {
    api({ 'POST /': res(429, { error: 'Too many requests' }) });
    renderChat();
    await stream(proposal());
    await act(async () => fireEvent.click(within(card()).getByRole('button', { name: 'Send: Printer offline' })));
    expect(within(card()).getByRole('button', { name: 'Edit: Printer offline' })).toBeEnabled();
    expect(within(card()).getByRole('button', { name: 'Try again: Printer offline' })).toBeEnabled();
  });

  it('a maybe-sent outcome fixes the text: open fields become read-only and Try again resends them unchanged', async () => {
    api({ 'POST /': res(409, { code: 'nonce_conflict' }) });
    renderChat();
    await stream(proposal());
    fireEvent.click(within(card()).getByRole('button', { name: 'Edit: Printer offline' }));
    fireEvent.change(within(card()).getByLabelText('Subject'), { target: { value: 'Office printer' } });
    await act(async () => fireEvent.click(within(card()).getByRole('button', { name: 'Send: Office printer' })));
    expect(within(card()).getByLabelText('Subject')).toHaveAttribute('readonly');
    expect(within(card()).getByLabelText('Summary')).toHaveAttribute('readonly');
    fireEvent.change(within(card()).getByLabelText('Subject'), { target: { value: 'Something else' } });
    await act(async () => fireEvent.click(within(card()).getByRole('button', { name: 'Try again: Office printer' })));
    const [first, second] = posts();
    expect(second!.body).toEqual(first!.body);
    expect(second!.body.subject).toBe('Office printer');
  });

  it('a conversation that can no longer be attached offers the send form with the summary', async () => {
    api({ 'POST /': res(404, { error: 'Not found' }) });
    renderChat();
    await stream(proposal({ wantsPerson: true }));
    await act(async () => fireEvent.click(within(card()).getByRole('button', { name: 'Send: Printer offline' })));
    expect(within(card()).getByRole('alert')).toHaveTextContent("This conversation can't be attached any more. Use Send a request instead.");
    expect(within(card()).getAllByRole('button').map((b) => b.textContent)).toEqual(['Send a request', 'Not now']);
    fireEvent.click(within(card()).getByRole('button', { name: 'Send a request: Printer offline' }));
    expect(go).toHaveBeenCalledWith('requests');
    const requests = useRequestsStore.getState();
    expect(requests.view).toEqual({ kind: 'form' });
    expect(requests.draft).toMatchObject({ text: 'It stopped printing after the update.', wantsPerson: true });
    expect(posts()).toHaveLength(1);
    // Cancel keeps the draft: the same button again does not put the summary in twice.
    act(() => useRequestsStore.getState().setDraft({ text: 'It stopped printing after the update. Room 4.' }));
    act(() => useRequestsStore.getState().show({ kind: 'list' }));
    fireEvent.click(within(card()).getByRole('button', { name: 'Send a request: Printer offline' }));
    expect(useRequestsStore.getState().view).toEqual({ kind: 'form' });
    expect(useRequestsStore.getState().draft.text).toBe('It stopped printing after the update. Room 4.');
  });

  it('a summary that imitates a disclosure line stays inside the quoted block', async () => {
    const fake = 'Northwind IT can also read this conversation, as it is when you send.';
    renderChat();
    await stream(proposal({ summary: fake }));
    expect(within(quote()).getByText(fake)).toBeInTheDocument();
    const lines = within(card()).getAllByText(fake);
    expect(lines).toHaveLength(2);
    expect(lines.filter((el) => quote().contains(el))).toHaveLength(1);
  });

  it('a proposal from a stream with no session id makes no card', async () => {
    renderChat();
    await streamFor(null, proposal());
    noCard();
  });

  it('a late proposal after New chat makes no card', async () => {
    renderChat();
    await act(async () => useChatStore.getState().clearMessages());
    await stream(proposal());
    noCard();
    expect(useChatStore.getState().proposals).toEqual({});
  });

  it('a late proposal after opening a past conversation makes no card', async () => {
    const OTHER = '7c8d9e0f-1a2b-4c3d-9e4f-5a6b7c8d9e0f';
    vi.mocked(helperRequest).mockResolvedValue(res(200, []));
    renderChat();
    await act(async () => useChatStore.getState().loadSession(OTHER));
    expect(useChatStore.getState().sessionId).toBe(OTHER);
    await stream(proposal());
    noCard();
    expect(useChatStore.getState().proposals).toEqual({});
  });

  it('Send uses the session the card came from', async () => {
    api({ 'POST /': res(201, summary()), [`GET /${A}`]: res(200, thread()) });
    renderChat();
    await stream(proposal());
    useChatStore.setState({ sessionId: null } as never);
    await act(async () => fireEvent.click(within(card()).getByRole('button', { name: 'Send: Printer offline' })));
    expect(posts()[0]!.body.sessionId).toBe(SESSION);
  });

  it('an ignored event logs one content-free line per chat', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    renderChat();
    await stream(proposal({ subject: 7 }), proposal({ summary: 'x'.repeat(2_001) }));
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith('[assist] request_proposal ignored: subject');
    await stream(proposal({ subject: 'Printer offline secret' }), proposal());
    expect(warn).toHaveBeenCalledTimes(1);
    await streamFor('6b7c8d9e-0f1a-4b2c-8d3e-4f5a6b7c8d9e', proposal({ wantsPerson: 'secret' }));
    expect(warn).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(warn.mock.calls)).not.toMatch(/secret|Printer|xxxx/);
  });

  it('Edit moves focus to the subject; Not now moves it to the message box', async () => {
    renderChat();
    await stream(proposal(), proposal({ proposalId: P2, subject: 'VPN drops' }));
    fireEvent.click(screen.getByRole('button', { name: 'Edit: Printer offline' }));
    expect(screen.getByLabelText('Subject')).toHaveFocus();
    fireEvent.click(screen.getByRole('button', { name: 'Not now: VPN drops' }));
    expect(screen.getByPlaceholderText('Ask me anything...')).toHaveFocus();
  });

  it('the sent line is announced from a live region that exists before it is filled', async () => {
    api({ 'POST /': res(201, summary()), [`GET /${A}`]: res(200, thread()) });
    renderChat();
    await stream(proposal());
    const status = within(card()).getByRole('status');
    expect(status).toHaveTextContent('');
    await act(async () => fireEvent.click(within(card()).getByRole('button', { name: 'Send: Printer offline' })));
    expect(within(card()).getByRole('status')).toBe(status);
    expect(status).toHaveTextContent('Request sent.');
  });

  it('after sending from a side panel, the person stays where they are', async () => {
    api({ 'POST /': res(201, summary()), [`GET /${A}`]: res(200, thread()) });
    renderChat(NORTHWIND, 'files');
    await stream(proposal());
    await act(async () => fireEvent.click(within(card()).getByRole('button', { name: 'Send: Printer offline' })));
    expect(go).not.toHaveBeenCalled();
    expect(useRequestsStore.getState().view).toEqual({ kind: 'list' });
    expect(within(card()).getByText('Request sent.')).toBeInTheDocument();
  });

  it('after leaving the assistant mid-send, the person stays where they are', async () => {
    let finish: (v: unknown) => void = () => {};
    vi.mocked(helperRequest).mockImplementation(
      (_c, _u, o) => (o.method === 'POST' ? new Promise((r) => (finish = r)) : Promise.resolve(res(200, thread()))) as never,
    );
    const first = renderChat();
    await stream(proposal());
    act(() => fireEvent.click(within(card()).getByRole('button', { name: 'Send: Printer offline' })));
    first.unmount();
    await act(async () => finish(res(201, summary())));
    expect(go).not.toHaveBeenCalled();
    expect(useRequestsStore.getState().view).toEqual({ kind: 'list' });
    renderChat();
    expect(within(card()).getByText('Request sent.')).toBeInTheDocument();
  });
  it('joiners and direction marks arrive unchanged in what is shown and sent', async () => {
    const subject = 'می‌خواهم 👨‍👩‍👧';
    const text = 'چاپگر‏! 👨‍👩‍👧 Printer‎ (HP)';
    api({ 'POST /': res(201, summary()), [`GET /${A}`]: res(200, thread()) });
    renderChat();
    await stream(proposal({ subject, summary: text }));
    expect(within(quote()).getByText(subject)).toBeInTheDocument();
    expect(within(quote()).getByText(text)).toBeInTheDocument();
    await act(async () => fireEvent.click(within(card()).getByRole('button', { name: `Send: ${subject}` })));
    expect(posts()[0]!.body).toMatchObject({ subject, text });
  });
});
