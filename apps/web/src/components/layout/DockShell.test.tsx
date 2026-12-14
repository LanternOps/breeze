import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useAiStore } from '@/stores/aiStore';
import { useDockStore } from '@/stores/dockStore';
import { useHelpStore } from '@/stores/helpStore';
import DockShell from './DockShell';

const permState = vi.hoisted(() => ({ canUseAi: true }));
vi.mock('@/lib/permissions', () => ({
  usePermissions: () => ({
    can: (resource: string, action: string) =>
      resource === 'ai_sessions' && action === 'use' && permState.canUseAi,
  }),
}));
vi.mock('@/stores/auth', () => ({ fetchWithAuth: vi.fn() }));
vi.mock('@/stores/orgStore', () => ({ useOrgStore: { getState: () => ({ currentOrgId: null }) } }));
vi.mock('@/components/ai/AiChatSidebar', () => ({ default: () => <button data-testid="ai-stub" /> }));
vi.mock('@/components/help/HelpPanel', () => ({ default: () => <button data-testid="help-stub" /> }));

afterEach(() => {
  cleanup();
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

  it('switches tools without remounting either slot or its contents', () => {
    render(<DockShell />);
    const ai = screen.getByTestId('right-dock-slot-ai');
    const help = screen.getByTestId('right-dock-slot-help');
    const aiContent = screen.getByTestId('ai-stub');
    const helpContent = screen.getByTestId('help-stub');
    act(() => useAiStore.getState().open());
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

  it('falls back only to a single open tool when the claim is stale', () => {
    render(<DockShell />);
    act(() => useHelpStore.getState().open());
    act(() => useDockStore.setState({ active: 'ai' }));
    expect(screen.getByTestId('help-stub')).toBeVisible();
    act(() => useAiStore.setState({ isOpen: true }));
    expect(screen.getByTestId('ai-stub')).toBeVisible();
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

  it('returns focus on narrow Escape unless another control handled it', () => {
    vi.stubGlobal('matchMedia', () => ({ matches: false }));
    render(<><button data-testid="opener" /><DockShell /></>);
    const opener = screen.getByTestId('opener');
    opener.focus();
    act(() => useAiStore.getState().open());
    expect(opener).toHaveFocus();
    const inside = screen.getByTestId('ai-stub');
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
