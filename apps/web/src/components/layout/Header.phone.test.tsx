import '@/lib/i18n';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const session = vi.hoisted(() => ({ permissions: [] as Array<{ resource: string; action: string }> }));
vi.mock('../../stores/auth', () => {
  const state = () => ({ user: { id: 'u1', name: 'Sam Example', email: 'sam@example.com', permissions: session.permissions }, isAuthenticated: true, tokens: null });
  const useAuthStore = Object.assign(
    (selector?: (s: ReturnType<typeof state>) => unknown) => (selector ? selector(state()) : state()),
    { getState: state, subscribe: () => () => undefined },
  );
  return { useAuthStore, fetchWithAuth: vi.fn(), registerOrgIdProvider: vi.fn(), apiLogout: vi.fn(), apiPrepareCfTerminalLogout: vi.fn() };
});
const tools = vi.hoisted(() => ({ ai: { isOpen: false, toggle: vi.fn() }, help: { isOpen: false, toggle: vi.fn() } }));
vi.mock('../../stores/aiStore', () => ({ useAiStore: Object.assign(() => tools.ai, { getState: () => tools.ai }) }));
vi.mock('../../stores/helpStore', () => ({ useHelpStore: () => tools.help }));
const reply = vi.hoisted(() => ({ carried: null as { ticketId: string } | null, claimed: null, pageTicketId: null, unread: 0 }));
vi.mock('../../stores/ticketSessionStore', () => ({ useTicketSessionStore: (select: (s: typeof reply) => unknown) => select(reply) }));
vi.mock('./OrgSwitcher', () => ({ default: () => null }));
vi.mock('./NotificationCenter', () => ({ default: () => null }));
vi.mock('../time/TimerWidget', () => ({ default: () => null }));
vi.mock('./CommandPalette', () => ({ default: () => null }));
vi.mock('../support/SupportModal', () => ({ default: () => null }));
vi.mock('../../lib/avatarBlobCache', () => ({ useAvatarBlobUrl: () => null }));

import { DOCK_FOCUS_EVENT } from './dockFocus';
import Header from './Header';

const original = window.matchMedia;
const windowIs = (phone: boolean) => {
  window.matchMedia = ((query: string) => ({
    matches: query.includes('max-width') && phone, addEventListener: vi.fn(), removeEventListener: vi.fn(),
  })) as unknown as typeof window.matchMedia;
};
const openMenu = () => fireEvent.click(screen.getByTestId('account-menu-button'));

// With a timer, the tools of the header lay over the menu button, the
// organization and the search of a phone.
describe('Header on a phone: Breeze AI and Help', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    session.permissions = [{ resource: 'ai_sessions', action: 'use' }];
    tools.ai.isOpen = false;
    reply.carried = null;
    tools.ai.toggle.mockImplementation(() => { tools.ai.isOpen = !tools.ai.isOpen; });
  });
  afterEach(() => { window.matchMedia = original; });

  it('are in the account menu, and each opens its tool from there', () => {
    windowIs(true);
    render(<Header />);
    expect(screen.queryByRole('button', { name: 'Breeze AI' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Help and docs' })).toBeNull();

    openMenu();
    fireEvent.click(screen.getByRole('button', { name: 'Help and docs' }));
    expect(tools.help.toggle).toHaveBeenCalledTimes(1);
    // The item went with the menu: the tool gives the focus back to the menu's button.
    expect(screen.getByTestId('account-menu-button')).toHaveAttribute('aria-expanded', 'false');
    expect(screen.getByTestId('account-menu-button')).toHaveFocus();

    const asked = vi.fn();
    window.addEventListener(DOCK_FOCUS_EVENT, asked);
    openMenu();
    fireEvent.click(screen.getByRole('button', { name: 'Breeze AI' }));
    expect(tools.ai.toggle).toHaveBeenCalledTimes(1);
    expect(asked).toHaveBeenCalledTimes(1);
    window.removeEventListener(DOCK_FOCUS_EVENT, asked);
  });

  it.each([['MacIntel', 'Cmd'], ['Win32', 'Ctrl']])('on %s their buttons on a wide window name %s', (platform, modifier) => {
    windowIs(false);
    const system = vi.spyOn(window.navigator, 'platform', 'get').mockReturnValue(platform);
    render(<Header />);
    expect(screen.getByTitle(`Breeze AI (${modifier}+Shift+A)`)).toBeInTheDocument();
    expect(screen.getByTitle(`Help & Docs (${modifier}+Shift+H)`)).toBeInTheDocument();
    system.mockRestore();
  });

  it('an open tool is marked there, and choosing it again closes it without a request for the focus', () => {
    windowIs(true);
    tools.ai.isOpen = true;
    render(<Header />);
    openMenu();
    const item = screen.getByRole('button', { name: 'Breeze AI' });
    expect(item).toHaveAttribute('aria-pressed', 'true');
    const asked = vi.fn();
    window.addEventListener(DOCK_FOCUS_EVENT, asked);
    act(() => item.click());
    expect(tools.ai.toggle).toHaveBeenCalledTimes(1);
    expect(asked).not.toHaveBeenCalled();
    window.removeEventListener(DOCK_FOCUS_EVENT, asked);
  });

  it('does not ask for the focus when the chat did not open: the page has it, and the dock may show Help', () => {
    windowIs(true);
    tools.ai.toggle.mockImplementation(() => undefined);
    render(<Header />);
    openMenu();
    const asked = vi.fn();
    window.addEventListener(DOCK_FOCUS_EVENT, asked);
    fireEvent.click(screen.getByRole('button', { name: 'Breeze AI' }));
    expect(tools.ai.toggle).toHaveBeenCalledTimes(1);
    expect(asked).not.toHaveBeenCalled();
    window.removeEventListener(DOCK_FOCUS_EVENT, asked);
  });

  it('the tour finds Breeze AI where it is', () => {
    windowIs(true);
    render(<Header />);
    expect(document.querySelectorAll('[data-tour="ai-assistant"]')).toHaveLength(1);
    expect(screen.getByTestId('account-menu-button')).toHaveAttribute('data-tour', 'ai-assistant');
  });

  it('does not offer Breeze AI to someone the server refuses it to', () => {
    windowIs(true);
    session.permissions = [];
    render(<Header />);
    openMenu();
    expect(screen.queryByRole('button', { name: 'Breeze AI' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Help and docs' })).toBeInTheDocument();
  });

  // The header is the only place with this choice, so it must not go with its button.
  it('a carried reply takes the place of the theme button: the choice is in the menu then', () => {
    windowIs(true);
    const { rerender } = render(<Header />);
    expect(screen.getByRole('button', { name: 'Theme' })).toBeInTheDocument();
    openMenu();
    expect(screen.queryByTestId('account-menu-theme')).toBeNull();
    openMenu();

    reply.carried = { ticketId: 't1' };
    rerender(<Header />);
    expect(screen.queryByRole('button', { name: 'Theme' })).toBeNull();
    openMenu();
    fireEvent.click(screen.getByTestId('account-menu-theme'));
    expect(screen.getByTestId('account-menu-button')).toHaveAttribute('aria-expanded', 'false');
    expect(screen.getByRole('button', { name: 'Light' })).toHaveFocus();
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('button', { name: 'Light' })).toBeNull();
    expect(screen.getByTestId('account-menu-button')).toHaveFocus();
  });

  it('a carried reply leaves the theme button in a wider window', () => {
    windowIs(false);
    reply.carried = { ticketId: 't1' };
    render(<Header />);
    expect(screen.getByRole('button', { name: 'Theme' })).toBeInTheDocument();
    openMenu();
    expect(screen.queryByTestId('account-menu-theme')).toBeNull();
  });

  it('stay in the header of a wider window, and are not in the menu a second time', () => {
    windowIs(false);
    render(<Header />);
    openMenu();
    expect(screen.getAllByRole('button', { name: 'Breeze AI' })).toHaveLength(1);
    expect(screen.getAllByRole('button', { name: 'Help and docs' })).toHaveLength(1);
  });
});
