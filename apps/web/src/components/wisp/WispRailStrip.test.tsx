/**
 * W01 (#10211) Task 10: the strip that stands in for the rail below `lg`.
 * State line (or the live line), the needs-you count, and Details opening the
 * rail in the shared Drawer.
 */
import { fireEvent, render, screen, within } from '@testing-library/react';
import { renderToString } from 'react-dom/server';
import { act, useEffect, useRef } from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import { useAiStore, type WispState } from '@/stores/aiStore';
import WispRailStrip from './WispRailStrip';

type FocusField = 'wispPageComposerFocusRequest' | 'composerFocusRequest';

/** Focuses the way AiChatInput does: in an effect, once per new request. */
function ComposerStandIn({ field }: { field: FocusField }) {
  const request = useAiStore((s) => s[field]);
  const ref = useRef<HTMLTextAreaElement>(null);
  const focused = useRef(request);
  useEffect(() => {
    if (focused.current === request) return;
    ref.current?.focus();
    focused.current = request;
  }, [request]);
  return <textarea data-testid="composer" ref={ref} />;
}

const mkWisp = (extra: Partial<NonNullable<WispState>> = {}): NonNullable<WispState> => ({
  grantId: 'g1', threadId: 't1', scopeOrgId: 'o1', focusOrgId: null, focusOrgName: null,
  status: 'active', expiresAt: new Date(Date.now() + 86400_000).toISOString(), summary: '',
  budgetCentsPerDay: 500, floorTickMinutes: 15, wideningAvailable: false, ...extra,
});

const rail = <div data-testid="rail-node">rail body</div>;

describe('WispRailStrip', () => {
  it('opens the drawer with the rail inside', () => {
    render(<WispRailStrip wisp={mkWisp()} current={null} needsYouCount={0} rail={rail} />);
    const strip = screen.getByTestId('wisp-rail-strip');
    expect(strip.className).toContain('lg:hidden');
    expect(screen.queryByTestId('wisp-rail-drawer')).toBeNull();
    expect(screen.queryByTestId('rail-node')).toBeNull();

    const details = screen.getByTestId('wisp-rail-details');
    expect(details.getAttribute('type')).toBe('button');
    expect(details.textContent).toContain('Details');
    fireEvent.click(details);

    const drawer = screen.getByTestId('wisp-rail-drawer');
    expect(within(drawer).getByRole('heading', { level: 2 }).textContent).toBe('Wisp');
    expect(within(drawer).getByTestId('rail-node')).toBeTruthy();

    fireEvent.click(screen.getByTestId('wisp-rail-drawer-close'));
    expect(screen.queryByTestId('wisp-rail-drawer')).toBeNull();
  });

  it('visibleWhenWide drops the lg:hidden fallback: the shell shows the strip at lg while the docked pane is open', () => {
    render(<WispRailStrip wisp={mkWisp()} current={null} needsYouCount={0} rail={rail} visibleWhenWide />);
    expect(screen.getByTestId('wisp-rail-strip').className).not.toContain('lg:hidden');
  });

  it('shows the needs-you count only when > 0', () => {
    const { rerender } = render(<WispRailStrip wisp={mkWisp()} current={null} needsYouCount={0} rail={rail} />);
    expect(screen.queryByTestId('wisp-rail-strip-needs-you')).toBeNull();
    rerender(<WispRailStrip wisp={mkWisp()} current={null} needsYouCount={3} rail={rail} />);
    expect(screen.getByTestId('wisp-rail-strip-needs-you').textContent).toBe('3 items');
    rerender(<WispRailStrip wisp={mkWisp()} current={null} needsYouCount={1} rail={rail} />);
    expect(screen.getByTestId('wisp-rail-strip-needs-you').textContent).toBe('1 item');
  });

  it('shows the live line when checking', () => {
    const { rerender } = render(<WispRailStrip wisp={mkWisp({ status: 'paused' })} current={null} needsYouCount={0} rail={rail} />);
    let line = screen.getByTestId('wisp-rail-strip-state');
    expect(line.textContent).toContain('Paused');
    expect(line.querySelector('.bg-warning-strong')).not.toBeNull();

    rerender(
      <WispRailStrip
        wisp={mkWisp()}
        current={{ orgId: 'o1', orgName: 'Greenwood', startedAt: new Date().toISOString() }}
        needsYouCount={0}
        rail={rail}
      />,
    );
    line = screen.getByTestId('wisp-rail-strip-state');
    expect(line.getAttribute('aria-live')).toBe('polite');
    expect(line.textContent).toContain('Checking Greenwood');
    expect(line.textContent).not.toContain('Active');
    expect(line.querySelector('.animate-pulse')).not.toBeNull();

    rerender(
      <WispRailStrip wisp={mkWisp()} current={{ orgId: 'o1', orgName: '', startedAt: new Date().toISOString() }} needsYouCount={0} rail={rail} />,
    );
    expect(screen.getByTestId('wisp-rail-strip-state').textContent).toContain('Checking a customer');
  });

  // Below `lg` the concern cards live only in the drawer, which covers a phone
  // edge to edge. Discuss fills the composer and asks it for focus: the drawer
  // must get out of the way, and its close must not pull focus back to Details.
  describe('a request for the composer closes the drawer over it', () => {
    const cases: Array<[string, FocusField, 'before' | 'after']> = [
      ["the page's composer, mounted before the strip", 'wispPageComposerFocusRequest', 'before'],
      ["the page's composer, mounted after the strip", 'wispPageComposerFocusRequest', 'after'],
      ["the docked pane's composer", 'composerFocusRequest', 'after'],
    ];
    it.each(cases)('%s', (_name, field, order) => {
      const strip = <WispRailStrip wisp={mkWisp()} current={null} needsYouCount={0} rail={rail} />;
      render(order === 'before' ? <><ComposerStandIn field={field} />{strip}</> : <>{strip}<ComposerStandIn field={field} /></>);
      const details = screen.getByTestId('wisp-rail-details');
      details.focus();
      fireEvent.click(details);
      expect(screen.getByTestId('wisp-rail-drawer')).toBeInTheDocument();

      act(() => { useAiStore.setState((s) => ({ [field]: s[field] + 1 })); });

      expect(screen.queryByTestId('wisp-rail-drawer')).toBeNull();
      expect(document.activeElement).toBe(screen.getByTestId('composer'));

      // The request is spent: Details opens the drawer again.
      fireEvent.click(details);
      expect(screen.getByTestId('wisp-rail-drawer')).toBeInTheDocument();
    });

    it('a request made while the drawer was closed does not shut the next open', () => {
      render(<WispRailStrip wisp={mkWisp()} current={null} needsYouCount={0} rail={rail} />);
      act(() => { useAiStore.setState((s) => ({ wispPageComposerFocusRequest: s.wispPageComposerFocusRequest + 1 })); });
      fireEvent.click(screen.getByTestId('wisp-rail-details'));
      expect(screen.getByTestId('wisp-rail-drawer')).toBeInTheDocument();
    });
  });

  describe('a deep link into the rail opens the drawer (the rail lives only in it below lg)', () => {
    afterEach(() => { window.history.replaceState(null, '', '/'); });

    it.each(['#concern=c-1', '#needs-you', '#links', '#activity', '#review=c-1,c-2'])('%s opens it on load', (hash) => {
      window.history.replaceState(null, '', `/ai/wisp/thread/t1${hash}`);
      render(<WispRailStrip wisp={mkWisp()} current={null} needsYouCount={0} rail={rail} />);
      expect(screen.getByTestId('wisp-rail-drawer')).toBeInTheDocument();
      expect(screen.getByTestId('rail-node')).toBeInTheDocument();
    });

    it('server markup is closed even with a rail hash (the fragment never reaches the server, #2421)', () => {
      window.history.replaceState(null, '', '/wisp#concern=c-1');
      const html = renderToString(<WispRailStrip wisp={mkWisp()} current={null} needsYouCount={0} rail={rail} />);
      expect(html).not.toContain('rail body');
      expect(html).toContain('wisp-rail-details');
    });

    // Mounted because the docked pane opened at a wide width, the strip takes
    // over from the aside, which already showed the rail for that hash.
    it('mounted at a wide width (visibleWhenWide) it does not adopt the hash on mount, but a later hash change opens it', () => {
      window.history.replaceState(null, '', '/wisp#links');
      render(<WispRailStrip wisp={mkWisp()} current={null} needsYouCount={0} rail={rail} visibleWhenWide />);
      expect(screen.queryByTestId('wisp-rail-drawer')).toBeNull();
      act(() => {
        window.history.replaceState(null, '', '/wisp#concern=c-3');
        window.dispatchEvent(new HashChangeEvent('hashchange'));
      });
      expect(screen.getByTestId('wisp-rail-drawer')).toBeInTheDocument();
    });

    it('#thread does not, and a later hash change to a rail section does', () => {
      window.history.replaceState(null, '', '/wisp#thread');
      render(<WispRailStrip wisp={mkWisp()} current={null} needsYouCount={0} rail={rail} />);
      expect(screen.queryByTestId('wisp-rail-drawer')).toBeNull();
      act(() => {
        window.history.replaceState(null, '', '/wisp#concern=c-2');
        window.dispatchEvent(new HashChangeEvent('hashchange'));
      });
      expect(screen.getByTestId('wisp-rail-drawer')).toBeInTheDocument();
    });
  });
});
