// @vitest-environment jsdom
import { act, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../components/shell/ChatView', () => ({ default: () => <div data-testid="chat-view" /> }));

import { setUiContext } from '../i18n/uiContext';
import { ShellNavContext } from '../shell/nav';
import { ChatDraftContext } from './draft';
import { useChatStore } from '../stores/chatStore';
import { AssistantTab } from './AssistantTab';

function renderTab() {
  return render(
    <ShellNavContext.Provider value={{ tab: 'assistant', go: () => {} }}>
      <ChatDraftContext.Provider value={{ draft: '', setDraft: () => {} }}>
        <AssistantTab />
      </ChatDraftContext.Provider>
    </ShellNavContext.Provider>,
  );
}

beforeEach(() => {
  act(() => setUiContext({ locale: 'en' }));
  useChatStore.setState({ assistantOff: false, error: null, sessionId: null });
});
afterEach(() => {
  act(() => setUiContext(null));
  useChatStore.setState({ assistantOff: false });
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
});
