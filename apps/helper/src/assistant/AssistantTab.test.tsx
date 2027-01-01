// @vitest-environment jsdom
import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../components/shell/ChatView', () => ({ default: () => <div data-testid="chat-view" /> }));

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
});
