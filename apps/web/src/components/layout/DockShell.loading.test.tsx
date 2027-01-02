import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import '@/lib/i18n';
import { claimDock, useDockStore } from '@/stores/dockStore';
import { useAiStore } from '@/stores/aiStore';
import { useHelpStore } from '@/stores/helpStore';
import { resetTicketSessionStoreForTests, useTicketSessionStore } from '@/stores/ticketSessionStore';
import WispRailStrip from '@/components/wisp/WispRailStrip';
import DockShell from './DockShell';

// A plain list: the configuration clears the counts of a mock before each test, and with them a load at import.
const code = vi.hoisted(() => ({ loaded: [] as string[], refuse: 0, refuseReply: 0 }));
vi.mock('@/lib/permissions', () => ({ usePermissions: () => ({ can: () => true }) }));
vi.mock('@/stores/auth', () => ({ fetchWithAuth: vi.fn(), useAuthStore: { subscribe: vi.fn(), getState: () => ({}) } }));
vi.mock('@/stores/orgStore', () => ({ useOrgStore: { subscribe: vi.fn(), getState: () => ({ currentOrgId: null, organizations: [] }) } }));
vi.mock('@/components/ai/AiChatSidebar', () => {
  code.loaded.push('chat');
  if (code.refuse-- > 0) throw new Error('the file is gone');
  return { default: () => <div data-dock-field><textarea data-testid="chat" /></div> };
});
vi.mock('@/components/tickets/TicketReplyTool', () => {
  code.loaded.push('reply');
  if (code.refuseReply-- > 0) throw new Error('the file is gone');
  return { default: () => <textarea data-testid="reply" /> };
});

const carried = { ticketId: 't1', orgId: 'o1', number: '1', subject: 'Help', deviceId: null, deviceHostname: null, osAccount: null };
const shortcut = () => fireEvent.keyDown(window, { key: 'A', ctrlKey: true, shiftKey: true });
const dock = () => screen.getByTestId('right-dock');

afterEach(() => {
  cleanup();
  resetTicketSessionStoreForTests();
  vi.restoreAllMocks();
  useAiStore.setState(useAiStore.getInitialState());
  useHelpStore.setState(useHelpStore.getInitialState());
  useDockStore.setState(useDockStore.getInitialState());
});

// In this order: a module is loaded once for the whole file.
describe('the code of the tools in the dock', () => {
  it('a closed dock loads neither the chat nor the reply tool', async () => {
    render(<DockShell />);
    await act(async () => {});
    expect(code.loaded).toEqual([]);
  });

  it('a waiting approval is checked when the person comes back to the window, also before the chat is there', () => {
    const recheckPendingApproval = vi.fn();
    useAiStore.setState({ recheckPendingApproval });
    render(<DockShell />);
    fireEvent.focus(window);
    expect(recheckPendingApproval).toHaveBeenCalledTimes(1);
    expect(code.loaded).toEqual([]);
  });

  it('the reply tool comes with the ticket that is carried, or with its first look when it did not arrive', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    code.refuseReply = 1;
    render(<DockShell />);
    act(() => useTicketSessionStore.setState({ carried }));
    await waitFor(() => expect(console.error).toHaveBeenCalled());
    expect(screen.queryByTestId('reply')).toBeNull();
    act(() => claimDock('ticketReply'));
    expect(await screen.findByTestId('reply')).toBeVisible();
    expect(code.loaded).toEqual(['reply', 'reply']);
  });

  it('the reply tool is there before its first look', async () => {
    render(<DockShell />);
    act(() => useTicketSessionStore.setState({ carried }));
    expect(await screen.findByTestId('reply')).not.toBeVisible();
    act(() => claimDock('ticketReply'));
    expect(screen.getByTestId('reply')).toBeVisible();
    expect(code.loaded).toEqual(['reply', 'reply']);
  });

  it('a question that the page takes itself leaves the focus where it is, also with another tool in the dock', () => {
    render(<DockShell />);
    render(<textarea data-testid="on the page" />);
    act(() => useHelpStore.getState().open());
    screen.getByTestId('on the page').focus();
    // As "Discuss" on a Wisp page: the store asks for the field, and the page holds the chat, so it stays closed.
    act(() => useAiStore.setState((state) => ({ composerFocusRequest: state.composerFocusRequest + 1 })));
    expect(useAiStore.getState().isOpen).toBe(false);
    expect(screen.getByTestId('on the page')).toHaveFocus();
    expect(code.loaded.filter((name) => name === 'chat')).toEqual([]);
  });

  it('a question from the page waits at the dock for the field, and is not kept for a later look', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    code.refuse = 1;
    render(<DockShell />);
    act(() => useAiStore.setState((state) => ({ isOpen: true, composerFocusRequest: state.composerFocusRequest + 1 })));
    expect(dock()).toHaveFocus();
    // The chat would take the focus with its first drawing for a number that is still there.
    expect(useAiStore.getState().composerFocusRequest).toBe(0);
    await screen.findByRole('alert');
  });

  it('says that the chat could not be loaded, can be closed, and loads it on Retry with the focus in its field', async () => {
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => {});
    code.refuse = 1;
    render(<><button type="button">on the page</button><DockShell /></>);
    const user = userEvent.setup();
    screen.getByText('on the page').focus();
    shortcut();
    expect(useAiStore.getState().isOpen).toBe(true);
    expect(dock()).toHaveFocus();

    expect(await screen.findByRole('alert')).toHaveTextContent('Breeze AI could not be loaded');
    expect(dock()).toHaveFocus();
    expect(quiet).toHaveBeenCalled();

    await user.click(screen.getByRole('button', { name: 'Close' }));
    expect(useAiStore.getState().isOpen).toBe(false);
    expect(screen.getByText('on the page')).toHaveFocus();

    code.refuse = 1;
    shortcut();
    await user.click(await screen.findByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(screen.getByTestId('chat')).toHaveFocus());
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('is one tool for the whole page: it stays when the dock is closed', async () => {
    render(<DockShell />);
    act(() => useAiStore.getState().open());
    const chat = await screen.findByTestId('chat');
    fireEvent.change(chat, { target: { value: 'a draft' } });
    act(() => useAiStore.getState().close());
    act(() => useAiStore.getState().open());
    expect(screen.getByTestId('chat')).toBe(chat);
    expect(chat).toHaveValue('a draft');
  });
});
