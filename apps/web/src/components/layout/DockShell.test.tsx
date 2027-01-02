import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useAiStore } from '@/stores/aiStore';
import { resetTicketSessionStoreForTests, useTicketSessionStore } from '@/stores/ticketSessionStore';
import { claimDock, useDockStore } from '@/stores/dockStore';
import { useHelpStore } from '@/stores/helpStore';
import DockShell from './DockShell';

const permState = vi.hoisted(() => ({ canUseAi: true }));
vi.mock('@/lib/permissions', () => ({
  usePermissions: () => ({
    can: (resource: string, action: string) =>
      resource === 'ai_sessions' && action === 'use' && permState.canUseAi,
  }),
}));
vi.mock('@/stores/auth', () => ({ fetchWithAuth: vi.fn(), useAuthStore: { subscribe: vi.fn(), getState: () => ({}) } }));
vi.mock('@/stores/orgStore', () => ({ useOrgStore: { subscribe: vi.fn(), getState: () => ({ currentOrgId: null, organizations: [] }) } }));
vi.mock('@/components/ai/AiChatSidebar', () => ({ default: () => <button data-testid="ai-stub" /> }));
vi.mock('@/components/help/HelpPanel', () => ({ default: () => <button data-testid="help-stub" /> }));

vi.mock('@/components/tickets/TicketReplyTool', () => ({ default: () => <textarea data-testid="reply-stub" /> }));
const carried = { ticketId: 't1', orgId: 'o1', number: '1', subject: 'Help', deviceId: null, deviceHostname: null, osAccount: null };

afterEach(() => {
  cleanup();
  resetTicketSessionStoreForTests();
  vi.unstubAllGlobals();
  permState.canUseAi = true;
  useAiStore.setState(useAiStore.getInitialState());
  useHelpStore.setState(useHelpStore.getInitialState());
  useDockStore.setState(useDockStore.getInitialState());
});

describe('DockShell', () => {
  it('keeps the collapsed frame inert and shadowless (#1419, #7150)', () => {
    render(<DockShell />);
    const frame = screen.getByTestId('right-dock');
    expect(frame).toHaveAttribute('inert');
    expect(frame).toHaveClass('translate-x-full', 'pointer-events-none');
    expect(frame).not.toHaveClass('shadow-2xl');
    expect(screen.queryByTestId('right-dock-backdrop')).toBeNull();

    act(() => useAiStore.getState().open());
    expect(frame).not.toHaveAttribute('inert');
    expect(frame).not.toHaveClass('pointer-events-none');
    expect(frame).toHaveClass('translate-x-0', 'shadow-2xl');
  });

  it('marks <html> while a tool is open, so toasts move clear of its composer (#14085)', () => {
    render(<DockShell />);
    const marked = () => document.documentElement.hasAttribute('data-toast-dock');
    expect(marked()).toBe(false);
    act(() => useHelpStore.getState().open());
    expect(marked()).toBe(true);
    act(() => useHelpStore.getState().close());
    expect(marked()).toBe(false);
  });

  it('drops the mark when it unmounts open', () => {
    const view = render(<DockShell />);
    act(() => useAiStore.getState().open());
    expect(document.documentElement.hasAttribute('data-toast-dock')).toBe(true);
    view.unmount();
    expect(document.documentElement.hasAttribute('data-toast-dock')).toBe(false);
  });

  it('keeps the frame and narrow backdrop below the header (#10107)', () => {
    render(<DockShell />);
    act(() => useHelpStore.getState().open());
    const frame = screen.getByTestId('right-dock');
    expect(frame).toHaveClass('fixed', 'top-16', 'bottom-0', 'right-0', 'max-w-full');
    expect(frame).not.toHaveClass('top-0');
    expect(frame).not.toHaveClass('h-full');
    const backdrop = screen.getByTestId('right-dock-backdrop');
    expect(backdrop).toHaveClass('fixed', 'top-16', 'bottom-0', 'lg:hidden', 'bg-black/30');
    expect(backdrop).not.toHaveClass('inset-0');
  });

  it('switches tools without remounting either slot or its contents', async () => {
    render(<DockShell />);
    const ai = screen.getByTestId('right-dock-slot-ai');
    const help = screen.getByTestId('right-dock-slot-help');
    const helpContent = screen.getByTestId('help-stub');
    act(() => useAiStore.getState().open());
    const aiContent = await screen.findByTestId('ai-stub');
    expect(ai).toBeVisible();
    expect(help).not.toBeVisible();
    act(() => useHelpStore.getState().open());
    expect(ai).toHaveAttribute('hidden');
    expect(ai).toHaveClass('hidden');
    expect(help).toHaveClass('flex', 'min-h-0', 'flex-1', 'flex-col');
    expect(screen.getByTestId('ai-stub')).toBe(aiContent);
    expect(screen.getByTestId('help-stub')).toBe(helpContent);
    expect(aiContent).not.toBeVisible();
    expect(helpContent).toBeVisible();
  });

  // On main the closing panel kept its content during the 300ms slide-out;
  // hiding the slot on close slid away an empty card.
  it('keeps the last shown tool visible while the closed frame slides out', () => {
    render(<DockShell />);
    act(() => useHelpStore.getState().open());
    act(() => useHelpStore.getState().close());
    expect(screen.getByTestId('right-dock')).toHaveAttribute('inert');
    expect(screen.getByTestId('right-dock-slot-help')).not.toHaveAttribute('hidden');
    expect(screen.getByTestId('right-dock-slot-ai')).toHaveAttribute('hidden');
    act(() => useAiStore.getState().open());
    expect(screen.getByTestId('right-dock-slot-help')).toHaveAttribute('hidden');
    expect(screen.getByTestId('right-dock-slot-ai')).not.toHaveAttribute('hidden');
  });

  it('omits Breeze AI without ai_sessions:use even when its store opens', () => {
    permState.canUseAi = false;
    render(<DockShell />);
    act(() => useAiStore.getState().open());
    expect(useAiStore.getState().isOpen).toBe(true);
    expect(screen.getByTestId('right-dock')).toHaveAttribute('inert');
    expect(screen.queryByTestId('right-dock-slot-ai')).toBeNull();
    expect(screen.queryByTestId('ai-stub')).toBeNull();
    expect(screen.getByTestId('help-stub')).toBeInTheDocument();
  });

  it('falls back only to a single open tool when the claim is stale', async () => {
    render(<DockShell />);
    act(() => useHelpStore.getState().open());
    act(() => useDockStore.setState({ active: 'ai' }));
    expect(screen.getByTestId('help-stub')).toBeVisible();
    act(() => useAiStore.setState({ isOpen: true }));
    expect(await screen.findByTestId('ai-stub')).toBeVisible();
    expect(screen.getByTestId('help-stub')).not.toBeVisible();
    act(() => useDockStore.setState({ active: null }));
    expect(screen.getByTestId('right-dock')).toHaveAttribute('inert');
  });

  it('returns focus to the latest opener when the backdrop dismisses Help', () => {
    render(<><button data-testid="opener" /><DockShell /></>);
    act(() => useAiStore.getState().open());
    const opener = screen.getByTestId('opener');
    opener.focus();
    act(() => useHelpStore.getState().open());
    screen.getByTestId('help-stub').focus();
    fireEvent.click(screen.getByTestId('right-dock-backdrop'));
    expect(useHelpStore.getState().isOpen).toBe(false);
    expect(opener).toHaveFocus();
  });

  it('returns focus on narrow Escape unless another control handled it', async () => {
    vi.stubGlobal('matchMedia', () => ({ matches: false }));
    render(<><button data-testid="opener" /><DockShell /></>);
    const opener = screen.getByTestId('opener');
    opener.focus();
    act(() => useAiStore.getState().open());
    expect(opener).toHaveFocus();
    const inside = await screen.findByTestId('ai-stub');
    inside.focus();
    inside.addEventListener('keydown', (event) => event.preventDefault(), { once: true });
    fireEvent.keyDown(inside, { key: 'Escape' });
    expect(useAiStore.getState().isOpen).toBe(true);
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(useAiStore.getState().isOpen).toBe(false);
    expect(opener).toHaveFocus();
  });

  it('leaves the dock open on wide Escape', () => {
    vi.stubGlobal('matchMedia', (query: string) => ({ matches: query === '(min-width: 1024px)' }));
    render(<DockShell />);
    act(() => useHelpStore.getState().open());
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(useHelpStore.getState().isOpen).toBe(true);
    expect(screen.getByTestId('help-stub')).toBeVisible();
  });

  it('treats missing matchMedia as narrow', () => {
    vi.stubGlobal('matchMedia', undefined);
    render(<DockShell />);
    act(() => useHelpStore.getState().open());
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(useHelpStore.getState().isOpen).toBe(false);
  });
});

describe('Ticket reply slot', () => {
  it('retains the mounted editor and draft when Breeze AI or Help takes the dock', async () => {
    render(<DockShell />);
    expect(screen.queryByTestId('reply-stub')).toBeNull();
    act(() => useTicketSessionStore.setState({ carried }));
    const editor = await screen.findByTestId('reply-stub');
    expect(editor).not.toBeVisible();
    act(() => claimDock('ticketReply'));
    fireEvent.change(editor, { target: { value: 'draft' } });
    for (const tool of [useAiStore, useHelpStore]) {
      act(() => tool.getState().open());
      expect(editor).not.toBeVisible();
      act(() => claimDock('ticketReply'));
      expect(screen.getByTestId('reply-stub')).toBe(editor);
      expect(editor).toBeVisible();
      expect(editor).toHaveValue('draft');
    }
  });

  it.each(['t1', 't2'])('collapses when ticket %s is on screen', pageTicketId => {
    useTicketSessionStore.setState({ carried });
    claimDock('ticketReply');
    render(<DockShell />);
    act(() => useTicketSessionStore.setState({ pageTicketId }));
    expect(screen.getByTestId('right-dock')).toHaveAttribute('inert');
    expect(screen.queryByTestId('right-dock-backdrop')).toBeNull();
    expect(useTicketSessionStore.getState().carried).toBe(carried);
  });

  it.each(['Escape', 'backdrop'])('returns focus and keeps carrying on %s', async method => {
    vi.stubGlobal('matchMedia', () => ({ matches: false }));
    useTicketSessionStore.setState({ carried });
    render(<><button data-testid="opener" /><DockShell /></>);
    const opener = screen.getByTestId('opener');
    opener.focus();
    act(() => claimDock('ticketReply'));
    (await screen.findByTestId('reply-stub')).focus();
    if (method === 'Escape') fireEvent.keyDown(document, { key: 'Escape' });
    else fireEvent.click(screen.getByTestId('right-dock-backdrop'));
    expect(useDockStore.getState().active).toBeNull();
    expect(useTicketSessionStore.getState().carried).toBe(carried);
    expect(opener).toHaveFocus();
  });

  it.each([
    ['ai', () => useAiStore.getState().open()],
    ['help', () => useHelpStore.getState().open()],
    ['ticketReply', () => { useTicketSessionStore.setState({ carried }); claimDock('ticketReply'); }],
  ] as const)('tells the pages that the dock is open while it shows %s, and only then', (tool, open) => {
    const view = render(<DockShell />);
    expect(useDockStore.getState().shown).toBeNull();
    act(open);
    expect(screen.getByTestId('right-dock')).not.toHaveAttribute('inert');
    expect(useDockStore.getState().shown).toBe(tool);
    view.unmount();
    expect(useDockStore.getState().shown).toBeNull();
  });

  it('does not count a tool that the dock does not show', () => {
    permState.canUseAi = false;
    render(<DockShell />);
    act(() => useAiStore.getState().open());
    expect(useDockStore.getState().shown).toBeNull();

    act(() => {
      useTicketSessionStore.setState({ carried, pageTicketId: 't2' });
      claimDock('ticketReply');
    });
    expect(screen.getByTestId('right-dock')).toHaveAttribute('inert');
    expect(useDockStore.getState().shown).toBeNull();
  });
});
