// @vitest-environment jsdom
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// jsdom has no scrollIntoView; ChatView and the card call it.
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
vi.mock('../computer/useThisComputer', () => ({
  useThisComputer: () => ({ local: null, name: 'DANA-LT-042', system: 'Windows 11', serial: null, model: null, lastCheckIn: null, online: true, loading: false, failed: false }),
}));
vi.mock('../requests/windowShowing', () => ({ windowShowing: vi.fn(async () => true), onWindowShown: vi.fn(() => () => {}) }));

import { helperRequest } from '../lib/helperFetch';
import { setUiContext } from '../i18n/uiContext';
import { resetRequestsForTests, useRequestsStore } from '../requests/requestsStore';
import { RequestsTab } from '../requests/RequestsTab';
import { summary } from '../requests/testFixtures';
import { CapabilitiesContext } from '../shell/capabilities';
import { composeCapabilities, useCapabilitiesStore, type ServerCapabilities } from '../shell/capabilitiesStore';
import { ShellIdentityContext, type ShellIdentity } from '../shell/identity';
import { ShellNavContext } from '../shell/nav';
import { processSSELines, resetProposalLogForTests, useChatStore } from '../stores/chatStore';
import { AssistantTab } from './AssistantTab';
import { ChatDraftContext } from './draft';

const API = 'https://api.example.test/api/v1/helper/requests';
const SESSION = '9b1d3c5e-7f21-4a63-8b45-c6d7e8f90a1b';
const A = '11111111-1111-4111-8111-111111111111';

const NORTHWIND: ShellIdentity = {
  identity: { partnerName: 'Northwind IT', primaryColor: null, logo: null, support: null },
  logoUrl: null,
  locale: 'en',
};

const go = vi.fn();
const sendMessage = vi.fn(async () => {});

function server(over: Partial<ServerCapabilities> = {}): ServerCapabilities {
  return { assistant: 'on', requests: 'on', firstTab: 'home', ...over };
}

function renderTab(caps: ServerCapabilities = server()) {
  useCapabilitiesStore.setState({ server: caps });
  return render(tabTree(caps));
}

function tabTree(caps: ServerCapabilities) {
  return (
    <ShellIdentityContext.Provider value={NORTHWIND}>
      <CapabilitiesContext.Provider value={composeCapabilities(caps, null, false)}>
        <ShellNavContext.Provider value={{ tab: 'assistant', go }}>
          <ChatDraftContext.Provider value={{ draft: '', setDraft: () => {} }}>
            <AssistantTab />
          </ChatDraftContext.Provider>
        </ShellNavContext.Provider>
      </CapabilitiesContext.Provider>
    </ShellIdentityContext.Provider>
  );
}

/** The Requests tab, as the shell shows it after `go('requests')`. */
function renderRequests() {
  return render(
    <ShellIdentityContext.Provider value={NORTHWIND}>
      <RequestsTab />
    </ShellIdentityContext.Provider>,
  );
}
const formText = () => document.querySelector<HTMLTextAreaElement>('[data-testid="request-form"] textarea');
const created = (id: string) =>
  ({ ok: true, status: 201, body: JSON.stringify(summary({ id })) });
/** Answer POSTs to the create route with `answer`; anything else is a 404. */
function onCreate(answer: () => unknown) {
  vi.mocked(helperRequest).mockImplementation(async (_c, url, opts) => {
    if (opts.method === 'POST' && url === API) {
      const v = answer();
      if (v instanceof Error) throw v;
      return v as never;
    }
    return { ok: false, status: 404, body: '{}' };
  });
}
const cardStates = () => Object.values(useChatStore.getState().proposals);
/** scrollIntoView calls made on something inside `el`. */
const scrolledWithin = (el: Element) =>
  vi.mocked(Element.prototype.scrollIntoView).mock.contexts.filter((c) => el.contains(c as Node)).length;

const at = (n: number) => new Date(Date.UTC(2026, 11, 7, 9, n));
const CHAT = [
  { id: 'u1', role: 'user', content: 'My printer stopped working', createdAt: at(1) },
  { id: 'a1', role: 'assistant', content: 'Have you restarted it?', createdAt: at(2) },
  { id: 'u2', role: 'user', content: 'Yes, twice.', createdAt: at(3) },
  { id: 'u3', role: 'user', content: 'It shows offline.', createdAt: at(4) },
  { id: 'u4', role: 'user', content: 'Still nothing.', createdAt: at(5) },
];

function chat(over: Record<string, unknown> = {}) {
  useChatStore.setState({
    agentConfig: { api_url: 'https://api.example.test', agent_id: 'a1' },
    connectionState: 'connected',
    sessionId: SESSION,
    messages: CHAT,
    isStreaming: false,
    assistantOff: false,
    principalBlocked: false,
    error: null,
    proposals: {},
    sendMessage,
    ...over,
  } as never);
}

const talk = () => screen.getByRole('button', { name: 'Talk to a person' });
const cards = () => screen.queryAllByRole('group', { name: /Suggested request/ });
const posts = () =>
  vi.mocked(helperRequest).mock.calls.filter(([, , o]) => o.method === 'POST').map(([, url, o]) => ({ url, body: JSON.parse(o.body!) }));

beforeEach(() => {
  sessionStorage.clear();
  localStorage.clear();
  resetRequestsForTests();
  resetProposalLogForTests();
  vi.mocked(helperRequest).mockReset();
  go.mockReset();
  sendMessage.mockClear();
  act(() => setUiContext({ locale: 'en' }));
  chat();
});
afterEach(() => {
  act(() => setUiContext(null));
});

describe('Talk to a person', () => {
  it('is a labelled button in the assistant header when requests are on', () => {
    renderTab();
    const button = talk();
    expect(button).toHaveTextContent('Talk to a person');
    expect(button.tagName).toBe('BUTTON');
  });

  it('is absent when requests are off', () => {
    renderTab(server({ requests: 'off' }));
    expect(screen.queryByRole('button', { name: 'Talk to a person' })).toBeNull();
  });

  it('is absent when requests are off and the assistant is paused', () => {
    renderTab(server({ requests: 'off', assistant: 'paused' }));
    expect(screen.queryByRole('button', { name: 'Talk to a person' })).toBeNull();
  });

  it('with messages, adds a card drafted from the chat, open for editing with the subject focused', () => {
    renderTab();
    fireEvent.click(talk());
    expect(cards()).toHaveLength(1);
    const subject = within(cards()[0]).getByLabelText('Subject');
    expect(subject).toHaveValue('My printer stopped working');
    expect(within(cards()[0]).getByLabelText('Summary')).toHaveValue('Yes, twice.\n\nIt shows offline.\n\nStill nothing.');
    expect(subject).toHaveFocus();
    // The card's disclosure lines and buttons are the stream card's.
    expect(within(cards()[0]).getByText("Included: this computer's name, your account name and this summary.")).toBeInTheDocument();
    expect(within(cards()[0]).getAllByRole('button').map((b) => b.textContent)).toEqual(['Send', 'Not now']);
    // Bound to the chat on screen, wanting a person; nothing sent and no model call.
    const [card] = Object.values(useChatStore.getState().proposals);
    expect(card).toMatchObject({ sessionId: SESSION, status: 'shown', editing: true, proposal: { wantsPerson: true } });
    expect(sendMessage).not.toHaveBeenCalled();
    expect(helperRequest).not.toHaveBeenCalled();
    expect(useRequestsStore.getState().view).toEqual({ kind: 'list' });
  });

  it('a second press focuses the card that is open and adds no second one', () => {
    renderTab();
    fireEvent.click(talk());
    const subject = within(cards()[0]).getByLabelText('Subject');
    talk().focus();
    expect(subject).not.toHaveFocus();
    fireEvent.click(talk());
    expect(cards()).toHaveLength(1);
    expect(Object.keys(useChatStore.getState().proposals)).toHaveLength(1);
    expect(subject).toHaveFocus();
  });

  it('after Not now, a press drafts a new card', () => {
    renderTab();
    fireEvent.click(talk());
    fireEvent.click(within(cards()[0]).getByRole('button', { name: /Not now/ }));
    expect(cards()).toHaveLength(0);
    fireEvent.click(talk());
    expect(cards()).toHaveLength(1);
    expect(Object.keys(useChatStore.getState().proposals)).toHaveLength(2);
  });

  it('Send posts entryPoint chat with the session id and wantsPerson, and the card is sent', async () => {
    onCreate(() => created(A));
    renderTab();
    fireEvent.click(talk());
    fireEvent.click(within(cards()[0]).getByRole('button', { name: /^Send/ }));
    await waitFor(() => expect(cardStates()[0].status).toBe('sent'));
    expect(posts()).toHaveLength(1);
    expect(posts()[0]).toEqual({
      url: API,
      body: expect.objectContaining({
        entryPoint: 'chat',
        sessionId: SESSION,
        wantsPerson: true,
        subject: 'My printer stopped working',
        text: 'Yes, twice.\n\nIt shows offline.\n\nStill nothing.',
        clientNonce: cardStates()[0].clientNonce,
      }),
    });
    expect(cardStates()[0].requestId).toBe(A);
    expect(sendMessage).not.toHaveBeenCalled();

    // A sent card is not open: a new press drafts a new card.
    const first = cardStates()[0];
    fireEvent.click(talk());
    const states = cardStates();
    expect(states).toHaveLength(2);
    const second = states.find((c) => c !== first && c.proposal.proposalId !== first.proposal.proposalId)!;
    expect(second).toMatchObject({ status: 'shown', origin: 'talk' });
    expect(second.clientNonce).not.toBe(first.clientNonce);
  });

  it('a detached card (the chat is gone) is not open: a press drafts a fresh card', async () => {
    onCreate(() => ({ ok: false, status: 404, body: '{}' }));
    renderTab();
    fireEvent.click(talk());
    fireEvent.click(within(cards()[0]).getByRole('button', { name: /^Send/ }));
    await waitFor(() => expect(cardStates()[0].detached).toBe(true));
    fireEvent.click(talk());
    expect(cardStates()).toHaveLength(2);
    expect(cardStates()[1]).toMatchObject({ status: 'shown', detached: false, sessionId: SESSION, origin: 'talk' });
  });

  it('a detached card with no session on screen: a press opens the form', async () => {
    onCreate(() => ({ ok: false, status: 404, body: '{}' }));
    renderTab();
    fireEvent.click(talk());
    fireEvent.click(within(cards()[0]).getByRole('button', { name: /^Send/ }));
    await waitFor(() => expect(cardStates()[0].detached).toBe(true));
    act(() => useChatStore.setState({ sessionId: null }));
    fireEvent.click(talk());
    expect(cardStates()).toHaveLength(1);
    expect(useRequestsStore.getState().view).toEqual({ kind: 'form' });
  });

  it('a card whose send outcome is unknown still blocks a second card, and is focused', async () => {
    onCreate(() => new Error('offline'));
    renderTab();
    fireEvent.click(talk());
    fireEvent.click(within(cards()[0]).getByRole('button', { name: /^Send/ }));
    await waitFor(() => expect(cardStates()[0].locked).toBe(true));
    talk().focus();
    fireEvent.click(talk());
    expect(cardStates()).toHaveLength(1);
    expect(within(cards()[0]).getByLabelText('Subject')).toHaveFocus();
  });

  it('takes focus once per press: returning to the tab moves no focus and does not scroll', () => {
    const view = renderTab();
    fireEvent.click(talk());
    expect(within(cards()[0]).getByLabelText('Subject')).toHaveFocus();
    expect(cardStates()[0].focusRequest).toBe(0);
    view.unmount();
    vi.mocked(Element.prototype.scrollIntoView).mockClear();
    const again = renderTab();
    expect(within(cards()[0]).getByLabelText('Subject')).not.toHaveFocus();
    expect(scrolledWithin(cards()[0])).toBe(0);
    // The paused <-> on swap remounts the card too.
    again.rerender(tabTree(server({ assistant: 'paused' })));
    expect(within(cards()[0]).getByLabelText('Subject')).not.toHaveFocus();
    expect(scrolledWithin(cards()[0])).toBe(0);
    // A second press asks again.
    fireEvent.click(talk());
    expect(within(cards()[0]).getByLabelText('Subject')).toHaveFocus();
  });

  it('a stream event carrying origin, focusRequest or editing yields a plain stream card and moves no focus', async () => {
    renderTab();
    const event = {
      type: 'request_proposal',
      proposalId: '3f2a8c1e-5b7d-4e9f-a1c2-0d4b6e8f9a7c',
      subject: 'Printer offline',
      summary: 'It stopped.',
      wantsPerson: true,
      origin: 'talk',
      focusRequest: 5,
      editing: true,
    };
    const set = (fn: (s: never) => object) => useChatStore.setState(fn as never);
    const setDirect = (partial: object) => useChatStore.setState(partial as never);
    await act(async () => {
      await processSSELines(['event: request_proposal', `data: ${JSON.stringify(event)}`], { value: 'm1' }, set as never, setDirect as never, SESSION);
    });
    expect(cardStates()).toHaveLength(1);
    expect(cardStates()[0]).toMatchObject({ origin: 'stream', focusRequest: 0, editing: false });
    expect(document.activeElement).toBe(document.body);
    // A stream card that wants a person is not a Talk card: a press drafts one.
    fireEvent.click(talk());
    expect(cardStates()).toHaveLength(2);
  });

  it('Talk to a person on an empty chat opens the form with wantsPerson', () => {
    chat({ messages: [], sessionId: null });
    renderTab();
    fireEvent.click(talk());
    expect(useRequestsStore.getState().draft.wantsPerson).toBe(true);
    expect(useRequestsStore.getState().view).toEqual({ kind: 'form' });
    expect(go).toHaveBeenCalledWith('requests');
    expect(cards()).toHaveLength(0);
    expect(useChatStore.getState().proposals).toEqual({});
    expect(sendMessage).not.toHaveBeenCalled();
    expect(helperRequest).not.toHaveBeenCalled();
  });

  it('a chat with no session yet opens the form, not a card', () => {
    chat({ sessionId: null });
    renderTab();
    fireEvent.click(talk());
    expect(useRequestsStore.getState().view).toEqual({ kind: 'form' });
    expect(useRequestsStore.getState().draft.wantsPerson).toBe(true);
    expect(useChatStore.getState().proposals).toEqual({});
  });

  it('a chat with only the assistant speaking opens the form', () => {
    chat({ messages: [{ id: 'a1', role: 'assistant', content: 'Hello!', createdAt: at(1) }] });
    renderTab();
    fireEvent.click(talk());
    expect(useRequestsStore.getState().view).toEqual({ kind: 'form' });
    expect(useChatStore.getState().proposals).toEqual({});
  });

  it('Talk to a person works with the assistant paused', () => {
    renderTab(server({ assistant: 'paused' }));
    expect(screen.getByRole('status')).toHaveTextContent("The assistant isn't available right now.");
    fireEvent.click(talk());
    expect(cards()).toHaveLength(1);
    expect(within(cards()[0]).getByLabelText('Subject')).toHaveFocus();
    expect(sendMessage).not.toHaveBeenCalled();
    expect(helperRequest).not.toHaveBeenCalled();
  });

  it('works when the server has turned the assistant off, with an empty chat', () => {
    chat({ assistantOff: true, messages: [], sessionId: null });
    renderTab();
    fireEvent.click(talk());
    expect(useRequestsStore.getState().view).toEqual({ kind: 'form' });
    expect(useRequestsStore.getState().draft.wantsPerson).toBe(true);
    expect(go).toHaveBeenCalledWith('requests');
    expect(sendMessage).not.toHaveBeenCalled();
  });

  it('works while a reply is streaming, without waiting for it', () => {
    chat({
      isStreaming: true,
      messages: [...CHAT, { id: 'a2', role: 'assistant', content: 'Checking', isStreaming: true, createdAt: at(6) }],
    });
    renderTab();
    fireEvent.click(talk());
    expect(cards()).toHaveLength(1);
    expect(useChatStore.getState().isStreaming).toBe(true);
    expect(sendMessage).not.toHaveBeenCalled();
  });

  it('the form path leaves focus in the form\'s first field', () => {
    chat({ messages: [], sessionId: null });
    const tab = renderTab();
    fireEvent.click(talk());
    tab.unmount(); // the shell swaps tabs on go('requests')
    renderRequests();
    expect(formText()).not.toBeNull();
    expect(formText()).toHaveFocus();
    // The request is used once.
    expect(useRequestsStore.getState().formFocus).toBe(false);
  });

  it('opening Requests with a remembered form view takes no focus', () => {
    act(() => useRequestsStore.getState().show({ kind: 'form' }));
    renderRequests();
    expect(formText()).not.toBeNull();
    expect(formText()).not.toHaveFocus();
  });

  it('Send a request in the paused view also leaves focus in the form', () => {
    const tab = renderTab(server({ assistant: 'paused' }));
    fireEvent.click(screen.getByRole('button', { name: 'Send a request' }));
    expect(go).toHaveBeenCalledWith('requests');
    tab.unmount();
    renderRequests();
    expect(formText()).toHaveFocus();
  });

  it('Not now in the paused view returns focus to Talk to a person', () => {
    renderTab(server({ assistant: 'paused' }));
    fireEvent.click(talk());
    fireEvent.click(within(cards()[0]).getByRole('button', { name: /Not now/ }));
    expect(cards()).toHaveLength(0);
    expect(talk()).toHaveFocus();
  });

  it('works while the chat shows a rate-limit error', () => {
    chat({ error: 'Too many messages. Try again in a minute.' });
    renderTab();
    fireEvent.click(talk());
    expect(cards()).toHaveLength(1);
    expect(sendMessage).not.toHaveBeenCalled();
    expect(helperRequest).not.toHaveBeenCalled();
  });
});

const catalogs = import.meta.glob('../locales/*.json', { import: 'default', eager: true }) as Record<string, Record<string, string>>;

describe('Talk to a person in the catalogs', () => {
  it('all eight locales carry the label, translated outside English', () => {
    const entries = Object.entries(catalogs).map(([path, cat]) => [path.replace(/^.*\/|\.json$/g, ''), cat['assistant.talkToPerson']] as const);
    expect(entries.map(([locale]) => locale).sort()).toEqual(['de-DE', 'en', 'es-419', 'fr-CA', 'fr-FR', 'it-IT', 'pt-BR', 'tr-TR']);
    for (const [locale, label] of entries) {
      expect(label, locale).toBeTruthy();
      if (locale !== 'en') expect(label, locale).not.toBe('Talk to a person');
    }
  });
});
