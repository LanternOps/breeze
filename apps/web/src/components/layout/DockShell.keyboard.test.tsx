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
import { useAiModelPickerStore } from '@/stores/aiModelPickerStore';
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
      <button type="button" data-dock-toggle aria-pressed={ai.isOpen} onClick={ai.toggle}>AI</button>
      <button type="button" data-dock-toggle aria-pressed={help.isOpen} onClick={help.toggle}>Help</button>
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
/** The code of the chat is loaded when it is first shown. */
const chatIsThere = () => screen.findByTestId('ai-chat-input');
const dock = () => screen.getByTestId('right-dock');

describe('the dock and the keyboard', () => {
  it('is a named part of the page, by the tool that it shows', async () => {
    const user = open();
    await user.click(button('AI'));
    expect(screen.getByRole('complementary', { name: 'Breeze AI' })).toBe(dock());
    await user.click(button('Help'));
    expect(screen.getByRole('complementary', { name: 'Help and docs' })).toBe(dock());
  });

  it('a page that loads with nothing open leaves the focus where the browser starts', () => {
    open();
    expect(document.body).toHaveFocus();
  });

  it('opened from the header, the chat has the focus in its field; Close gives it back', async () => {
    const user = open();
    button('AI').focus();
    await user.keyboard('{Enter}');
    await waitFor(() => expect(composer()).toHaveFocus());
    await user.keyboard('hello');
    expect(composer()).toHaveValue('hello');
    (await screen.findByTestId('ai-chat-close')).focus();
    await user.keyboard('{Enter}');
    expect(useAiStore.getState().isOpen).toBe(false);
    expect(button('AI')).toHaveFocus();
  });

  it('the shortcut opens it with the focus in the field, and gives the focus back', async () => {
    const user = open();
    button('on the page').focus();
    await user.keyboard('{Control>}{Shift>}a{/Shift}{/Control}');
    await waitFor(() => expect(composer()).toHaveFocus());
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
    (await screen.findByTestId('ai-chat-close')).focus();
    await user.keyboard('{Enter}');
    expect(button('on the page')).toHaveFocus();
  });

  it('knows the button that was pressed where a click does not focus it (Safari)', async () => {
    open();
    // There a press takes the focus from where it was and gives it to nothing.
    const press = (name: string) => act(() => {
      (document.activeElement as HTMLElement).blur();
      button(name).dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    press('AI');
    await waitFor(() => expect(composer()).toHaveFocus());
    press('Help');
    expect(dock()).toHaveFocus();
    act(() => useHelpStore.getState().close());
    expect(button('Help')).toHaveFocus();
  });

  it('asking for the chat does not focus Help where a page holds the chat itself', async () => {
    const user = open();
    await user.click(button('Help'));
    act(() => useAiStore.setState({ toggle: () => {} }));
    button('on the page').focus();
    await user.keyboard('{Control>}{Shift>}a{/Shift}{/Control}');
    expect(button('on the page')).toHaveFocus();
  });

  it('a field that is disabled while the chat loads gets its focus back', async () => {
    const user = open();
    await user.click(button('AI'));
    await waitFor(() => expect(composer()).toHaveFocus());
    act(() => useAiStore.setState({ isLoading: true }));
    expect(dock()).toHaveFocus();
    act(() => useAiStore.setState({ isLoading: false }));
    expect(composer()).toHaveFocus();
  });

  it('the list of models goes with the chat, and the focus to where it was', async () => {
    useAiModelPickerStore.setState({
      choices: {
        surface: 'chat', allowUserChoice: true, defaultOfferingId: 'm', current: { offeringId: 'm', options: null },
        choices: [{
          offeringId: 'm', displayName: 'Model M', contextTokens: 1000, funding: 'platform',
          priceHint: { inputCentsPerM: 1, outputCentsPerM: 1, fast: null }, thinkingMode: 'adaptive',
          options: { effort: [], speed: ['standard'], budgetThinking: false }, defaults: {}, disabled: null,
        }],
      },
    });
    const user = open();
    button('AI').focus();
    await user.keyboard('{Enter}');
    (await screen.findByTestId('ai-model-picker-button')).focus();
    await user.keyboard('{Enter}');
    expect(screen.getByRole('menu')).toBeInTheDocument();
    await user.keyboard('{Control>}{Shift>}a{/Shift}{/Control}');
    expect(screen.queryByRole('menu')).toBeNull();
    expect(button('AI')).toHaveFocus();
    act(() => useAiModelPickerStore.getState().reset());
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

  describe('beside another button in the header that is pressed or not, such as the sound of the notifications', () => {
    const Sound = () => <header><button type="button" aria-pressed={false}>Sound</button></header>;

    it('the chat that opens by itself leaves the focus on it', async () => {
      render(<Sound />);
      open();
      button('Sound').focus();
      act(() => useAiStore.getState().open());
      await chatIsThere();
      expect(dock()).not.toHaveAttribute('inert');
      expect(button('Sound')).toHaveFocus();
    });

    it('Close does not give the focus to it', async () => {
      render(<Sound />);
      const user = open();
      act(() => useAiStore.getState().open());
      (await screen.findByTestId('ai-chat-close')).focus();
      await user.keyboard('{Enter}');
      expect(button('AI')).toHaveFocus();
    });
  });

  it('the chat that opens by itself leaves the focus where it is', async () => {
    open();
    button('on the page').focus();
    act(() => useAiStore.getState().open());
    await chatIsThere();
    expect(dock()).not.toHaveAttribute('inert');
    expect(button('on the page')).toHaveFocus();
  });

  it('does not take the focus back from a person who went on before the chat was there', async () => {
    const user = open();
    button('AI').focus();
    await user.keyboard('{Enter}');
    button('on the page').focus();
    await chatIsThere();
    expect(button('on the page')).toHaveFocus();
  });

  it('a question from a page leaves the focus where it is', async () => {
    open();
    button('on the page').focus();
    await act(() => useAiStore.getState().askOnPickedTab('why?'));
    await chatIsThere();
    expect(useAiStore.getState().isOpen).toBe(true);
    expect(button('on the page')).toHaveFocus();
  });

  it('opened with nothing focused, Close does not leave the focus in the closed panel', async () => {
    const user = open();
    act(() => useAiStore.getState().open());
    (await screen.findByTestId('ai-chat-close')).focus();
    await user.keyboard('{Enter}');
    expect(button('AI')).toHaveFocus();
  });

  describe('on a phone, where the header has no button of a tool', () => {
    function phone() {
      render(<header><button type="button" data-testid="account-menu-button">Account</button></header>);
      render(<main tabIndex={-1}><button type="button">on the page</button></main>);
      render(<DockShell />);
      return userEvent.setup();
    }

    it('gives the focus to the account menu when the button that opened the tool is gone', async () => {
      const user = phone();
      const { unmount } = render(<button type="button" onClick={() => useHelpStore.getState().open()}>opener</button>);
      button('opener').focus();
      await user.keyboard('{Enter}');
      expect(dock()).toHaveFocus();
      unmount();
      screen.getByRole('button', { name: /^Close/ }).focus();
      await user.keyboard('{Enter}');
      expect(button('Account')).toHaveFocus();
    });

    it('never gives it back to the whole page part, which holds it only for a moment', () => {
      phone();
      screen.getByRole('main').focus();
      act(() => useHelpStore.getState().open());
      expect(dock()).toHaveFocus();
      act(() => useHelpStore.getState().close());
      expect(button('Account')).toHaveFocus();
    });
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
      await waitFor(() => expect(composer()).toBeDisabled());
      expect(dock()).toHaveFocus();
      await arrive();
      await waitFor(() => expect(composer()).toHaveFocus());
    });

    it('does not fetch the focus back from a person who went on', async () => {
      const user = open();
      button('AI').focus();
      await user.keyboard('{Enter}');
      await chatIsThere();
      button('on the page').focus();
      await arrive();
      await waitFor(() => expect(composer()).toBeEnabled());
      expect(button('on the page')).toHaveFocus();
    });
  });

  it('History and back keep the focus in the panel, and the back button has a name', async () => {
    const user = open();
    await user.click(button('AI'));
    (await screen.findByTestId('ai-chat-history-toggle')).focus();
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
    await chatIsThere();
    act(() => useAiStore.setState({ error: 'It did not work' }));
    expect(screen.getByRole('alert')).toHaveTextContent('It did not work');
    button('Dismiss').focus();
    await user.keyboard('{Enter}');
    expect(composer()).toHaveFocus();
  });
});
