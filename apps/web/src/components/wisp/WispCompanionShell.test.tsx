import { render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  wide: false,
  /** What the right dock shows. */
  shown: null as 'ai' | 'help' | 'ticketReply' | null,
  /** The page's composer claims the store's thread (`wispPageThreadId`, th-1 = this thread). */
  pageThreadId: null as string | null,
  showHistory: false,
}));
vi.mock('@/hooks/useMediaQuery', () => ({ useMediaQuery: () => h.wide }));
vi.mock('@/stores/aiStore', () => ({
  useAiStore: (sel: (s: Record<string, unknown>) => unknown) =>
    sel({ isOpen: h.shown === 'ai', wisp: { threadId: 'th-1' }, wispPageThreadId: h.pageThreadId, showHistory: h.showHistory }),
}));
vi.mock('@/stores/dockStore', () => ({
  useDockStore: (sel: (s: Record<string, unknown>) => unknown) => sel({ shown: h.shown }),
}));
vi.mock('./WispRailStrip', () => ({
  default: (p: { needsYouCount: number; rail: React.ReactNode; visibleWhenWide?: boolean }) => (
    <div data-testid="strip-stub" data-count={p.needsYouCount} data-visible-when-wide={String(!!p.visibleWhenWide)}>{p.rail}</div>
  ),
}));

import WispCompanionShell from './WispCompanionShell';

const wisp = { grantId: 'g-1', threadId: 'th-1', scopeOrgId: null, focusOrgId: null, focusOrgName: null, status: 'active' as const, expiresAt: '2026-12-01T00:00:00Z', summary: '', budgetCentsPerDay: 200, floorTickMinutes: 30, wideningAvailable: false };

/** `<main>` of the frame holds the page and, above it, the notices (the line about MFA): both make room. */
const room = () => screen.getByRole('main').className.split(/\s+/).filter((name) => name.includes('pr-'));
const ROOM = ['lg:pr-[424px]'];

const renderShell = () =>
  render(
    <main className="p-4 md:p-6"><p>A notice</p><WispCompanionShell
      testId="wisp-home"
      wisp={wisp}
      current={null}
      needsYouCount={3}
      banners={<div data-testid="banner" />}
      column={<section data-testid="column" />}
      rail={<div data-testid="rail" />}
    /></main>,
  );

describe('WispCompanionShell', () => {
  beforeEach(() => { h.wide = false; h.shown = null; h.pageThreadId = null; h.showHistory = false; });
  afterEach(() => vi.clearAllMocks());

  it('wide: the rail sits in the aside and no strip renders', () => {
    h.wide = true;
    renderShell();
    expect(screen.getByTestId('wisp-rail-aside')).toContainElement(screen.getByTestId('rail'));
    expect(screen.queryByTestId('strip-stub')).toBeNull();
    expect(screen.getByTestId('wisp-home')).toContainElement(screen.getByTestId('column'));
  });

  it('narrow: the strip carries the rail and the needs-you count; no aside, so the rail mounts once', () => {
    renderShell();
    expect(screen.queryByTestId('wisp-rail-aside')).toBeNull();
    expect(screen.getByTestId('strip-stub')).toHaveAttribute('data-count', '3');
    expect(screen.getAllByTestId('rail')).toHaveLength(1);
  });

  it('banners render above the column', () => {
    renderShell();
    const banner = screen.getByTestId('banner');
    expect(banner.compareDocumentPosition(screen.getByTestId('column')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('keeps the content clear of the docked panel while it is open, and only then', () => {
    h.wide = true;
    h.shown = 'ai';
    const { unmount } = renderShell();
    expect(room()).toEqual(ROOM);
    // Not twice.
    expect(screen.getByTestId('wisp-home').className).not.toContain('pr-[');
    unmount();
    h.shown = null;
    renderShell();
    expect(room()).toEqual([]);
  });

  it('gives the room back when the page goes, and its frame stays', () => {
    h.shown = 'help';
    const { rerender } = renderShell();
    rerender(<main className="p-4 md:p-6"><p>A notice</p></main>);
    // The class was put on by hand: React leaves it unless the page takes it off.
    expect(screen.getByRole('main').className).toBe('p-4 md:p-6');
  });

  // The open pane already carries the grant, spend and pause controls: a third
  // column would repeat the identity card and crush the conversation.
  it('wide with the pane open: the strip stands in for the rail (shown at lg too) and no aside renders', () => {
    h.wide = true;
    h.shown = 'ai';
    renderShell();
    expect(screen.queryByTestId('wisp-rail-aside')).toBeNull();
    expect(screen.getByTestId('strip-stub')).toHaveAttribute('data-visible-when-wide', 'true');
    expect(screen.getAllByTestId('rail')).toHaveLength(1);
  });

  // Handed off, the pane shows one line and the page's composer is the
  // conversation: collapsing the rail there would leave no grant controls on screen.
  it('wide with the pane open but handed off to the page composer: the aside stays and the content is not padded', () => {
    h.wide = true;
    h.shown = 'ai';
    h.pageThreadId = 'th-1';
    renderShell();
    expect(screen.getByTestId('wisp-rail-aside')).toContainElement(screen.getByTestId('rail'));
    expect(screen.queryByTestId('strip-stub')).toBeNull();
    expect(room()).toEqual([]);
  });

  it('a pane showing History beside the page is a real pane: the strip stands in and the content keeps clear', () => {
    h.wide = true;
    h.shown = 'ai';
    h.pageThreadId = 'th-1';
    h.showHistory = true;
    renderShell();
    expect(screen.queryByTestId('wisp-rail-aside')).toBeNull();
    expect(screen.getByTestId('strip-stub')).toBeInTheDocument();
    expect(room()).toEqual(ROOM);
  });

  it('narrow: the strip keeps its lg:hidden fallback (visibleWhenWide off)', () => {
    renderShell();
    expect(screen.getByTestId('strip-stub')).toHaveAttribute('data-visible-when-wide', 'false');
  });

  // Help and Ticket reply lie in the same place as the pane.
  it.each(['help', 'ticketReply'] as const)('wide with %s in the dock: the content keeps clear and the strip stands in for the rail', (tool) => {
    h.wide = true;
    h.shown = tool;
    // The page's own conversation says nothing about these two.
    h.pageThreadId = 'th-1';
    renderShell();
    expect(room()).toEqual(ROOM);
    expect(screen.queryByTestId('wisp-rail-aside')).toBeNull();
    expect(screen.getByTestId('strip-stub')).toHaveAttribute('data-visible-when-wide', 'true');
  });
});
