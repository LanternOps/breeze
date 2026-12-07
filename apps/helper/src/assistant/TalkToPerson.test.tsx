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
vi.mock('../requests/windowShowing', () => ({ windowShowing: vi.fn(async () => true), onWindowShown: vi.fn(() => () => {}) }));

import { helperRequest } from '../lib/helperFetch';
import { setUiContext } from '../i18n/uiContext';
import { resetRequestsForTests, useRequestsStore } from '../requests/requestsStore';
import { summary } from '../requests/testFixtures';
import { CapabilitiesContext } from '../shell/capabilities';
import { composeCapabilities, useCapabilitiesStore, type ServerCapabilities } from '../shell/capabilitiesStore';
import { ShellIdentityContext, type ShellIdentity } from '../shell/identity';
import { ShellNavContext } from '../shell/nav';
import { resetProposalLogForTests, useChatStore } from '../stores/chatStore';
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
  return render(
    <ShellIdentityContext.Provider value={NORTHWIND}>
      <CapabilitiesContext.Provider value={composeCapabilities(caps, null, false)}>
        <ShellNavContext.Provider value={{ tab: 'assistant', go }}>
          <ChatDraftContext.Provider value={{ draft: '', setDraft: () => {} }}>
            <AssistantTab />
          </ChatDraftContext.Provider>
        </ShellNavContext.Provider>
      </CapabilitiesContext.Provider>
    </ShellIdentityContext.Provider>,
  );
}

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

  it('Send posts entryPoint chat with the session id and wantsPerson', async () => {
    vi.mocked(helperRequest).mockImplementation(async (_c, url, opts) => {
      if (opts.method === 'POST' && url === API) return { ok: true, status: 201, body: JSON.stringify({ request: summary({ id: A }) }) };
      return { ok: false, status: 404, body: '{}' };
    });
    renderTab();
    fireEvent.click(talk());
    fireEvent.click(within(cards()[0]).getByRole('button', { name: /^Send/ }));
    await waitFor(() => expect(posts()).toHaveLength(1));
    expect(posts()[0]).toEqual({
      url: API,
      body: expect.objectContaining({
        entryPoint: 'chat',
        sessionId: SESSION,
        wantsPerson: true,
        subject: 'My printer stopped working',
        text: 'Yes, twice.\n\nIt shows offline.\n\nStill nothing.',
        clientNonce: expect.any(String),
      }),
    });
    expect(sendMessage).not.toHaveBeenCalled();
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
