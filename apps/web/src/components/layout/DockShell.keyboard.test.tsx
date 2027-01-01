import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import '@/lib/i18n';

// The chat and its stores are real; only the network and the session are not.
const fetchWithAuth = vi.hoisted(() => vi.fn());
vi.mock('@/lib/permissions', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/permissions')>()),
  usePermissions: () => ({ can: () => true }),
}));
vi.mock('@/stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/stores/auth')>()),
  fetchWithAuth,
}));

import { useAiStore } from '@/stores/aiStore';
import { useHelpStore } from '@/stores/helpStore';
import { useDockStore } from '@/stores/dockStore';
import { useAuthStore } from '@/stores/auth';
import { useUiStore } from '@/stores/uiStore';
import CommandPalette from './CommandPalette';
import DockShell from './DockShell';

function HeaderButtons() {
  const ai = useAiStore();
  const help = useHelpStore();
  return (
    <header>
      <button type="button" aria-pressed={ai.isOpen} onClick={ai.toggle}>AI</button>
      <button type="button" aria-pressed={help.isOpen} onClick={help.toggle}>Help</button>
    </header>
  );
}

const json = (body: unknown) => ({ ok: true, status: 200, json: async () => body });

beforeEach(() => {
  fetchWithAuth.mockReset();
  fetchWithAuth.mockResolvedValue({ ok: false, status: 404, json: async () => ({}) });
});
afterEach(() => {
  cleanup();
  useAiStore.setState(useAiStore.getInitialState());
  useHelpStore.setState(useHelpStore.getInitialState());
  useDockStore.setState(useDockStore.getInitialState());
  useUiStore.setState({ isCommandPaletteOpen: false });
});

// Islands, as on a page: the header and the dock are two React roots.
function open() {
  const user = userEvent.setup();
  render(<HeaderButtons />);
  render(<button type="button">on the page</button>);
  render(<DockShell />);
  return user;
}
const button = (name: string) => screen.getByRole('button', { name });
const composer = () => screen.getByTestId('ai-chat-input');
const dock = () => screen.getByTestId('right-dock');

describe('the dock and the keyboard', () => {
  it('is a named part of the page, by the tool that it shows', async () => {
    const user = open();
    await user.click(button('AI'));
    expect(screen.getByRole('complementary', { name: 'Breeze AI' })).toBe(dock());
    await user.click(button('Help'));
    expect(screen.getByRole('complementary', { name: 'Help and docs' })).toBe(dock());
  });

  it('opened from the header, the chat has the focus in its field; Close gives it back', async () => {
    const user = open();
    button('AI').focus();
    await user.keyboard('{Enter}');
    expect(composer()).toHaveFocus();
    await user.keyboard('hello');
    expect(composer()).toHaveValue('hello');
    screen.getByTestId('ai-chat-close').focus();
    await user.keyboard('{Enter}');
    expect(useAiStore.getState().isOpen).toBe(false);
    expect(button('AI')).toHaveFocus();
  });

  it('the shortcut opens it with the focus in the field, and gives the focus back', async () => {
    const user = open();
    button('on the page').focus();
    await user.keyboard('{Control>}{Shift>}a{/Shift}{/Control}');
    expect(composer()).toHaveFocus();
    await user.keyboard('{Control>}{Shift>}a{/Shift}{/Control}');
    expect(useAiStore.getState().isOpen).toBe(false);
    expect(button('on the page')).toHaveFocus();
  });

  it('opened from the search box, the chat has the focus; Close gives it back to where the search was opened', async () => {
    const user = open();
    useAuthStore.setState({
      user: { id: 'u1', email: 'a@example.com', name: 'A', isPlatformAdmin: false, permissions: [{ resource: '*', action: '*' }] },
    } as never);
    render(<CommandPalette />);
    button('on the page').focus();
    await user.keyboard('{Control>}k{/Control}');
    await waitFor(() => expect(screen.getByRole('searchbox')).toHaveFocus());
    await user.keyboard('ask breeze ai{Enter}');
    await waitFor(() => expect(composer()).toHaveFocus());
    screen.getByTestId('ai-chat-close').focus();
    await user.keyboard('{Enter}');
    expect(button('on the page')).toHaveFocus();
  });

  it('Help takes the focus and gives it back', async () => {
    const user = open();
    button('Help').focus();
    await user.keyboard('{Enter}');
    expect(dock()).toHaveFocus();
    await user.tab();
    await user.tab();
    expect(screen.getByRole('button', { name: /^Close/ })).toHaveFocus();
    await user.keyboard('{Enter}');
    expect(button('Help')).toHaveFocus();
  });

  it('the chat that opens by itself leaves the focus where it is', () => {
    open();
    button('on the page').focus();
    act(() => useAiStore.getState().open());
    expect(dock()).not.toHaveAttribute('inert');
    expect(button('on the page')).toHaveFocus();
  });

  it('a question from a page leaves the focus where it is', async () => {
    open();
    button('on the page').focus();
    await act(() => useAiStore.getState().askOnPickedTab('why?'));
    expect(useAiStore.getState().isOpen).toBe(true);
    expect(button('on the page')).toHaveFocus();
  });

  it('opened with nothing focused, Close does not leave the focus in the closed panel', async () => {
    const user = open();
    act(() => useAiStore.getState().open());
    screen.getByTestId('ai-chat-close').focus();
    await user.keyboard('{Enter}');
    expect(button('AI')).toHaveFocus();
  });

  describe('a conversation that is read first', () => {
    let answer!: (value: unknown) => void;
    beforeEach(() => {
      fetchWithAuth.mockImplementation((url: string) => url === '/ai/sessions/s1'
        ? new Promise((resolve) => { answer = resolve; })
        : Promise.resolve({ ok: false, status: 404, json: async () => ({}) }));
      useAiStore.setState({ sessionId: 's1' });
    });
    const arrive = () => act(async () => {
      answer(json({ session: { id: 's1', type: 'general', status: 'active' }, messages: [] }));
    });

    it('keeps the focus in the panel until the field can take it', async () => {
      const user = open();
      button('AI').focus();
      await user.keyboard('{Enter}');
      expect(composer()).toBeDisabled();
      expect(dock()).toHaveFocus();
      await arrive();
      await waitFor(() => expect(composer()).toHaveFocus());
    });

    it('does not fetch the focus back from a person who went on', async () => {
      const user = open();
      button('AI').focus();
      await user.keyboard('{Enter}');
      button('on the page').focus();
      await arrive();
      await waitFor(() => expect(composer()).toBeEnabled());
      expect(button('on the page')).toHaveFocus();
    });
  });

  it('History and back keep the focus in the panel, and the back button has a name', async () => {
    const user = open();
    await user.click(button('AI'));
    screen.getByTestId('ai-chat-history-toggle').focus();
    await user.keyboard('{Enter}');
    expect(dock()).toContainElement(document.activeElement as HTMLElement);
    expect(document.activeElement?.tagName).toBe('INPUT');
    button('Back to the conversation').focus();
    await user.keyboard('{Enter}');
    expect(composer()).toHaveFocus();
  });

  it('Dismiss on an error leaves the focus in the field of the chat', async () => {
    const user = open();
    await user.click(button('AI'));
    act(() => useAiStore.setState({ error: 'It did not work' }));
    expect(screen.getByRole('alert')).toHaveTextContent('It did not work');
    button('Dismiss').focus();
    await user.keyboard('{Enter}');
    expect(composer()).toHaveFocus();
  });
});
