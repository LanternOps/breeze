// @vitest-environment jsdom
import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../components/shell/ChatView', () => ({ default: () => <div data-testid="chat-view"><textarea /></div> }));

import { setUiContext } from '../i18n/uiContext';
import { ShellIdentityContext, type ShellIdentity } from '../shell/identity';
import { CapabilitiesContext } from '../shell/capabilities';
import { composeCapabilities } from '../shell/capabilitiesStore';
import { ShellNavContext } from '../shell/nav';
import { ChatDraftContext } from './draft';
import { useChatStore } from '../stores/chatStore';
import { AssistantTab } from './AssistantTab';

const NO_IDENTITY: ShellIdentity = { identity: null, logoUrl: null, locale: 'en' };

function renderTab(identity: ShellIdentity = NO_IDENTITY) {
  return render(
    <ShellIdentityContext.Provider value={identity}>
      <ShellNavContext.Provider value={{ tab: 'assistant', go: () => {} }}>
        <ChatDraftContext.Provider value={{ draft: '', setDraft: () => {} }}>
          <AssistantTab />
        </ChatDraftContext.Provider>
      </ShellNavContext.Provider>
    </ShellIdentityContext.Provider>,
  );
}

beforeEach(() => {
  act(() => setUiContext({ locale: 'en' }));
  useChatStore.setState({ assistantOff: false, error: null, sessionId: null, principalBlocked: false });
  localStorage.clear();
});
afterEach(() => {
  act(() => setUiContext(null));
  useChatStore.setState({ assistantOff: false, principalBlocked: false });
});

describe('AssistantTab', () => {
  it('shows the chat while the assistant is on', () => {
    renderTab();
    expect(screen.getByTestId('chat-view')).toBeInTheDocument();
  });

  it('a 403 assistant_off shows "the assistant isn\'t available", not a chat error', () => {
    useChatStore.setState({ assistantOff: true });
    renderTab();
    expect(screen.queryByTestId('chat-view')).toBeNull();
    expect(screen.getByRole('status')).toHaveTextContent("The assistant isn't available right now.");
  });

  it('while reconnecting, offers the partner\'s support phone when there is one', () => {
    useChatStore.setState({ principalBlocked: true });
    renderTab({
      identity: {
        partnerName: 'Northwind IT',
        primaryColor: '#1D4ED8',
        logo: null,
        support: { phone: '+1 555 0100', email: null, hours: null },
      },
      logoUrl: null,
      locale: 'en',
    });
    expect(screen.queryByTestId('chat-view')).toBeNull();
    expect(screen.getByText(/\+1 555 0100/)).toBeInTheDocument();
  });

  it('while reconnecting with no support phone, shows no phone line', () => {
    useChatStore.setState({ principalBlocked: true });
    renderTab({
      identity: { partnerName: 'Northwind IT', primaryColor: '#1D4ED8', logo: null, support: null },
      logoUrl: null,
      locale: 'en',
    });
    expect(screen.queryByTestId('chat-view')).toBeNull();
    expect(screen.queryByText(/555/)).toBeNull();
  });

  it.each([true, false])('no AI model on the server is a sentence, with a request button only while requests are on (%s) (#14420)', (requests) => {
    useChatStore.setState({ error: 'ai_unavailable' });
    const go = vi.fn();
    render(
      <CapabilitiesContext.Provider
        value={composeCapabilities({ assistant: 'on', requests: requests ? 'on' : 'off', firstTab: 'home' }, null, false)}
      >
        <ShellNavContext.Provider value={{ tab: 'assistant', go }}>
          <ChatDraftContext.Provider value={{ draft: '', setDraft: () => {} }}>
            <AssistantTab />
          </ChatDraftContext.Provider>
        </ShellNavContext.Provider>
      </CapabilitiesContext.Provider>,
    );
    expect(screen.getByText("The assistant isn't available right now.")).toBeInTheDocument();
    expect(screen.queryByText(/ai_unavailable/)).toBeNull();
    // The chat stays: the next message may be answered.
    expect(screen.getByTestId('chat-view')).toBeInTheDocument();
    const send = screen.queryByRole('button', { name: 'Send a request' });
    if (!requests) {
      expect(send).toBeNull();
      return;
    }
    fireEvent.click(send!);
    expect(go).toHaveBeenCalledWith('requests');
  });

  it('any other error is shown as the server wrote it', () => {
    useChatStore.setState({ error: 'Another response is still in progress.' });
    renderTab();
    expect(screen.getByText('Another response is still in progress.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Send a request' })).toBeNull();
  });

  it.each([
    ['en', "The assistant can't be reached. Check your internet connection, then try again."],
    ['fr-FR', 'L’assistant est injoignable. Vérifiez votre connexion Internet, puis réessayez.'],
  ])('a kind of error has its words in %s, is announced, and can be closed', (locale, words) => {
    act(() => setUiContext({ locale }));
    useChatStore.setState({ error: 'network' });
    renderTab();
    expect(screen.getByRole('alert')).toHaveTextContent(words);
    fireEvent.click(screen.getByRole('button', { name: locale === 'en' ? 'Close' : 'Fermer' }));
    expect(screen.queryByRole('alert')).toBeNull();
  });
});

describe('past conversations', () => {
  const row = { id: 's1', title: 'Printer', status: 'active' as const, helperUser: null, turnCount: 3, createdAt: '2026-07-19T00:00:00Z', updatedAt: '2026-07-19T00:00:00Z' };
  const loadSessions = vi.fn(async () => {});
  const real = useChatStore.getState().loadSessions;
  beforeEach(() => {
    loadSessions.mockClear();
    useChatStore.setState({ loadSessions, sessions: [], sessionsLoading: false, sessionsFailed: false });
  });
  afterEach(() => useChatStore.setState({ loadSessions: real, sessions: [], sessionsFailed: false }));
  const open = () => {
    renderTab();
    fireEvent.click(screen.getByRole('button', { name: 'Past conversations' }));
  };

  it('a failed load is not an empty list, and can be tried again', () => {
    useChatStore.setState({ sessionsFailed: true });
    open();
    expect(screen.queryByText('No conversations yet')).toBeNull();
    expect(screen.getByRole('alert')).toHaveTextContent("Couldn't load your conversations.");
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(loadSessions).toHaveBeenCalledTimes(2);
  });

  it('a list that could not be refreshed stays and says it may be old', () => {
    useChatStore.setState({ sessionsFailed: true, sessions: [row] });
    open();
    expect(screen.getByRole('alert')).toHaveTextContent('This list may be out of date.');
    expect(screen.getByText('Printer')).toBeInTheDocument();
  });

  it('while it tries again, a second press does nothing and the button keeps the focus; then the heading has it', () => {
    useChatStore.setState({ sessionsFailed: true });
    open();
    const again = screen.getByRole('button', { name: 'Try again' });
    again.focus();
    fireEvent.click(again);
    act(() => useChatStore.setState({ sessionsLoading: true }));
    expect(again).toHaveFocus();
    fireEvent.click(again);
    expect(loadSessions).toHaveBeenCalledTimes(2);
    act(() => useChatStore.setState({ sessionsLoading: false, sessionsFailed: false, sessions: [row] }));
    expect(screen.getByRole('heading', { name: 'History' })).toHaveFocus();
  });

  it.each(['Back', /Printer/])('the focus moves with the view: to the heading, and with %s to the question box', (name) => {
    useChatStore.setState({ sessions: [row], loadSession: vi.fn(async () => {}) });
    open();
    expect(screen.getByRole('heading', { name: 'History' })).toHaveFocus();
    fireEvent.click(screen.getByRole('button', { name }));
    expect(screen.getByRole('textbox')).toHaveFocus();
  });

  it('past conversations show title and date, and no count', () => {
    useChatStore.setState({ sessions: [row] });
    open();
    expect(screen.getByRole('button', { name: /Printer/ }).textContent).not.toMatch(/3|question|turn/);
  });

  it('a lost connection leads to the answer', () => {
    const readAgain = vi.fn(async () => {});
    useChatStore.setState({ error: 'interrupted', unread: true, readAgain });
    renderTab();
    expect(screen.getByRole('alert')).toHaveTextContent(/The connection was lost\. The answer may still be/);
    fireEvent.click(screen.getByRole('button', { name: 'Read the conversation again' }));
    expect(readAgain).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('textbox')).toHaveFocus();
  });
});
