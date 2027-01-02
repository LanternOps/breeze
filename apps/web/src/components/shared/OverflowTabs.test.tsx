import '@/lib/i18n';

import { act, render, screen, fireEvent } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { expectReadable, PANE_BASES } from '../../testUtils/themeContrast';
import { OverflowTabs, overflowTabId, overflowPanelId, type OverflowTab } from './OverflowTabs';

const tabs: OverflowTab[] = [
  { id: 'a', label: 'Alpha', icon: <span data-testid="icon-a" /> },
  { id: 'b', label: 'Beta', icon: <span data-testid="icon-b" /> },
  { id: 'c', label: 'Gamma', icon: <span data-testid="icon-c" /> },
  { id: 'd', label: 'Delta', icon: <span data-testid="icon-d" /> },
];

// jsdom always reports 0 for offsetWidth/clientWidth, which the component's
// own measurement collapses to "only the first tab fits" (see
// NetworkDeviceDetailPage.test.tsx's identical comment). The roving-focus
// tests need every tab visible at once, so these two suites stub a roomy
// layout for the duration of the describe block that needs it, and restore
// jsdom's own descriptors afterward so it can't leak into later tests.
const originalOffsetWidth = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetWidth');
const originalClientWidth = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientWidth');

function stubWideLayout() {
  Object.defineProperty(HTMLElement.prototype, 'offsetWidth', {
    configurable: true,
    value: 60,
  });
  Object.defineProperty(HTMLElement.prototype, 'clientWidth', {
    configurable: true,
    value: 2000,
  });
}

function restoreLayout() {
  // `clientWidth` lives on Element.prototype, so there is no HTMLElement-level
  // descriptor to put back — delete the stub or it leaks into later suites.
  if (originalOffsetWidth) Object.defineProperty(HTMLElement.prototype, 'offsetWidth', originalOffsetWidth);
  else delete (HTMLElement.prototype as any).offsetWidth;
  if (originalClientWidth) Object.defineProperty(HTMLElement.prototype, 'clientWidth', originalClientWidth);
  else delete (HTMLElement.prototype as any).clientWidth;
}

/** A host that accepts every change at once. */
function Host({ start, onTabChange }: { start: string; onTabChange: (id: string) => void }) {
  const [active, setActive] = useState(start);
  return <OverflowTabs tabs={tabs} activeTab={active} onTabChange={(id) => { onTabChange(id); setActive(id); }} testIdPrefix="t-" />;
}

describe('OverflowTabs', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('overflowTabId', () => {
    it('matches the data-testid scheme (prefix + id, no separator) when a prefix is given', () => {
      expect(overflowTabId('overview', 'network-detail-tab-')).toBe('network-detail-tab-overview');
    });

    it('falls back to "tab-<id>" with no prefix', () => {
      expect(overflowTabId('overview')).toBe('tab-overview');
    });
  });

  describe('overflowPanelId', () => {
    it('matches the data-testid/tab-id scheme with a "-panel" suffix when a prefix is given', () => {
      expect(overflowPanelId('overview', 'network-detail-tab-')).toBe('network-detail-tab-overview-panel');
    });

    it('falls back to "tab-<id>-panel" with no prefix', () => {
      expect(overflowPanelId('overview')).toBe('tab-overview-panel');
    });
  });

  // Default (unstubbed) jsdom layout: everything past the first tab collapses
  // into the "More" menu — exercised deliberately here, not worked around.
  describe('with the default jsdom (zero-width) layout — collapsed into "More"', () => {
    it('gives the nav role="tablist" and the visible tab role="tab" with aria-selected/tabIndex', () => {
      render(<OverflowTabs tabs={tabs} activeTab="a" onTabChange={() => {}} testIdPrefix="t-" />);

      expect(screen.getByRole('tablist')).toBeTruthy();
      const tab = screen.getByTestId('t-a');
      expect(tab.getAttribute('role')).toBe('tab');
      expect(tab.getAttribute('aria-selected')).toBe('true');
      expect(tab.tabIndex).toBe(0);
      expect(tab.id).toBe('t-a');
    });

    it('gives the More trigger aria-haspopup/aria-expanded, and overflow items role="menuitem"', () => {
      render(<OverflowTabs tabs={tabs} activeTab="a" onTabChange={() => {}} testIdPrefix="t-" />);

      const more = screen.getByText('More');
      expect(more.getAttribute('aria-haspopup')).toBe('menu');
      expect(more.getAttribute('aria-expanded')).toBe('false');

      fireEvent.click(more);
      expect(more.getAttribute('aria-expanded')).toBe('true');

      const beta = screen.getByTestId('t-b');
      expect(beta.getAttribute('role')).toBe('menuitem');
      // Overflow items are not part of the roving tablist sequence.
      expect(beta.getAttribute('role')).not.toBe('tab');
    });

    it('activating an overflow item calls onTabChange with its id', () => {
      const onTabChange = vi.fn();
      render(<OverflowTabs tabs={tabs} activeTab="a" onTabChange={onTabChange} testIdPrefix="t-" />);

      fireEvent.click(screen.getByText('More'));
      fireEvent.click(screen.getByTestId('t-c'));

      expect(onTabChange).toHaveBeenCalledWith('c');
    });

    it('blocks both visible and overflow selections while a switch is pending', () => {
      const onTabChange = vi.fn();
      render(<OverflowTabs tabs={tabs} activeTab="a" onTabChange={onTabChange} testIdPrefix="t-" disabled />);
      fireEvent.click(screen.getByTestId('t-a'));
      fireEvent.click(screen.getByText('More'));
      expect(screen.getByTestId('t-c')).toHaveAttribute('aria-disabled', 'true');
      fireEvent.click(screen.getByTestId('t-c'));
      expect(onTabChange).not.toHaveBeenCalled();
    });

    // #reviewFix10a: with the active tab collapsed into "More", none of the
    // visible tabs used to get tabIndex 0 — a keyboard user tabbing to the
    // tablist landed nowhere reachable at all.
    it('keeps the first visible tab at tabIndex 0 when the active tab is in the "More" overflow', () => {
      render(<OverflowTabs tabs={tabs} activeTab="c" onTabChange={() => {}} testIdPrefix="t-" />);

      // Only 'a' fits as a visible tab under jsdom's zero-width layout.
      const visibleTab = screen.getByTestId('t-a');
      expect(visibleTab.tabIndex).toBe(0);
      expect(visibleTab.getAttribute('aria-selected')).toBe('false');
    });

    // #reviewFix10b
    it('gives each visible tab aria-controls pointing at its panel id', () => {
      render(<OverflowTabs tabs={tabs} activeTab="a" onTabChange={() => {}} testIdPrefix="t-" />);

      expect(screen.getByTestId('t-a').getAttribute('aria-controls')).toBe(overflowPanelId('a', 't-'));
    });

    // axe (aria-required-children): role="tablist" must contain only
    // role="tab" children. The "More" trigger is a menu-disclosure button,
    // not a tab, so it must sit outside the tablist rather than as a child
    // of it.
    it('keeps the "More" trigger outside the tablist', () => {
      render(<OverflowTabs tabs={tabs} activeTab="a" onTabChange={() => {}} testIdPrefix="t-" />);

      const tablist = screen.getByRole('tablist');
      const more = screen.getByText('More');
      expect(tablist.contains(more)).toBe(false);
    });
  });

  describe('with a wide (all-tabs-visible) layout — roving focus', () => {
    beforeEach(() => {
      stubWideLayout();
    });
    afterEach(() => {
      restoreLayout();
    });

    it('gives only the active tab tabIndex 0; the rest get -1', () => {
      render(<OverflowTabs tabs={tabs} activeTab="b" onTabChange={() => {}} testIdPrefix="t-" />);

      expect(screen.getByTestId('t-a').tabIndex).toBe(-1);
      expect(screen.getByTestId('t-b').tabIndex).toBe(0);
      expect(screen.getByTestId('t-b').getAttribute('aria-selected')).toBe('true');
      expect(screen.getByTestId('t-c').tabIndex).toBe(-1);
    });

    // axe (aria-valid-attr-value, #7179): consumers mount only the ACTIVE
    // tab's panel, so an inactive (but simultaneously VISIBLE, i.e. not
    // collapsed into "More") tab's aria-controls would dangle at an id with
    // no matching element if every tab declared it unconditionally.
    it('omits aria-controls on visible tabs other than the active one', () => {
      render(<OverflowTabs tabs={tabs} activeTab="b" onTabChange={() => {}} testIdPrefix="t-" />);

      expect(screen.getByTestId('t-a')).not.toHaveAttribute('aria-controls');
      expect(screen.getByTestId('t-b')).toHaveAttribute('aria-controls', overflowPanelId('b', 't-'));
      expect(screen.getByTestId('t-c')).not.toHaveAttribute('aria-controls');
      expect(screen.getByTestId('t-d')).not.toHaveAttribute('aria-controls');
    });

    it.each(['altKey', 'ctrlKey', 'metaKey'])('leaves an arrow with %s to the browser: Alt+Left is Back', (modifier) => {
      const onTabChange = vi.fn();
      render(<OverflowTabs tabs={tabs} activeTab="b" onTabChange={onTabChange} testIdPrefix="t-" />);
      // `fireEvent` answers false when the default was prevented.
      expect(fireEvent.keyDown(screen.getByTestId('t-b'), { key: 'ArrowLeft', [modifier]: true })).toBe(true);
      expect(onTabChange).not.toHaveBeenCalled();
    });

    it('ArrowRight moves focus to the next tab and selects it, wrapping past the last', () => {
      const onTabChange = vi.fn();
      render(<Host start="a" onTabChange={onTabChange} />);

      const first = screen.getByTestId('t-a');
      const second = screen.getByTestId('t-b');
      first.focus();

      fireEvent.keyDown(first, { key: 'ArrowRight' });
      expect(onTabChange).toHaveBeenCalledWith('b');
      expect(document.activeElement).toBe(second);

      // Wrap: ArrowRight from the last tab goes back to the first.
      const last = screen.getByTestId('t-d');
      last.focus();
      fireEvent.keyDown(last, { key: 'ArrowRight' });
      expect(onTabChange).toHaveBeenCalledWith('a');
      expect(document.activeElement).toBe(first);
    });

    it('ArrowLeft moves focus to the previous tab, wrapping past the first', () => {
      const onTabChange = vi.fn();
      render(<Host start="b" onTabChange={onTabChange} />);

      const second = screen.getByTestId('t-b');
      const first = screen.getByTestId('t-a');
      second.focus();

      fireEvent.keyDown(second, { key: 'ArrowLeft' });
      expect(onTabChange).toHaveBeenCalledWith('a');
      expect(document.activeElement).toBe(first);

      // Wrap: ArrowLeft from the first tab goes to the last.
      first.focus();
      fireEvent.keyDown(first, { key: 'ArrowLeft' });
      expect(onTabChange).toHaveBeenCalledWith('d');
      expect(document.activeElement).toBe(screen.getByTestId('t-d'));
    });

    it('Home moves focus/selection to the first tab; End to the last', () => {
      const onTabChange = vi.fn();
      render(<Host start="b" onTabChange={onTabChange} />);

      const second = screen.getByTestId('t-b');
      second.focus();

      fireEvent.keyDown(second, { key: 'End' });
      expect(onTabChange).toHaveBeenCalledWith('d');
      expect(document.activeElement).toBe(screen.getByTestId('t-d'));

      fireEvent.keyDown(screen.getByTestId('t-d'), { key: 'Home' });
      expect(onTabChange).toHaveBeenCalledWith('a');
      expect(document.activeElement).toBe(screen.getByTestId('t-a'));
    });

    it('a host that refuses the change keeps the focus on the open tab, by arrow and by click', () => {
      const onTabChange = vi.fn();
      render(<OverflowTabs tabs={tabs} activeTab="b" onTabChange={onTabChange} testIdPrefix="t-" />);
      const open = screen.getByTestId('t-b');
      open.focus();
      fireEvent.keyDown(open, { key: 'ArrowRight' });
      expect(onTabChange).toHaveBeenLastCalledWith('c');
      expect(open).toHaveFocus();

      // A browser moves the focus to a pressed button before its click.
      screen.getByTestId('t-d').focus();
      fireEvent.click(screen.getByTestId('t-d'));
      expect(onTabChange).toHaveBeenLastCalledWith('d');
      expect(open).toHaveFocus();
    });

    it('a host that accepts the change later moves the focus then, unless the person left the strip', () => {
      const strip = (activeTab: string) => (
        <><OverflowTabs tabs={tabs} activeTab={activeTab} onTabChange={vi.fn()} testIdPrefix="t-" /><input data-testid="elsewhere" /></>
      );
      const { rerender } = render(strip('a'));
      screen.getByTestId('t-a').focus();
      fireEvent.keyDown(screen.getByTestId('t-a'), { key: 'ArrowRight' });
      expect(screen.getByTestId('t-a')).toHaveFocus();
      rerender(strip('b'));
      expect(screen.getByTestId('t-b')).toHaveFocus();

      fireEvent.keyDown(screen.getByTestId('t-b'), { key: 'ArrowRight' });
      screen.getByTestId('elsewhere').focus();
      rerender(strip('c'));
      expect(screen.getByTestId('elsewhere')).toHaveFocus();
    });

    it('does not react to other keys (e.g. Enter is left to the button default)', () => {
      const onTabChange = vi.fn();
      render(<OverflowTabs tabs={tabs} activeTab="a" onTabChange={onTabChange} testIdPrefix="t-" />);

      fireEvent.keyDown(screen.getByTestId('t-a'), { key: 'Enter' });
      expect(onTabChange).not.toHaveBeenCalled();
    });
  });

  it('still calls onTabChange on click, unaffected by the keyboard changes', () => {
    const onTabChange = vi.fn();
    render(<OverflowTabs tabs={tabs} activeTab="a" onTabChange={onTabChange} testIdPrefix="t-" />);
    fireEvent.click(screen.getByTestId('t-a'));
    expect(onTabChange).toHaveBeenCalledWith('a');
  });

  describe('secondary tabs, counts and groups', () => {
    beforeEach(() => {
      stubWideLayout();
    });
    afterEach(() => {
      restoreLayout();
    });

    const mixed: OverflowTab[] = [
      { id: 'a', label: 'Alpha', icon: <span /> },
      { id: 'b', label: 'Beta', icon: <span />, count: 3 },
      { id: 'c', label: 'Gamma', icon: <span />, secondary: true, group: 'Signals', count: 2 },
      { id: 'd', label: 'Delta', icon: <span />, secondary: true, group: 'Signals' },
      { id: 'e', label: 'Epsilon', icon: <span />, secondary: true, group: 'Inventory' },
    ];

    it('keeps secondary tabs inside "More" even when the row has room for everything', () => {
      render(<OverflowTabs tabs={mixed} activeTab="a" onTabChange={() => {}} testIdPrefix="t-" />);
      expect(screen.getAllByRole('tab').map(t => t.id)).toEqual(['t-a', 't-b']);
      expect(screen.queryByTestId('t-c')).toBeNull();
      fireEvent.click(screen.getByRole('button', { name: /more/i }));
      expect(screen.getAllByRole('menuitem').map(m => m.textContent)).toEqual(['Gamma2', 'Delta', 'Epsilon']);
    });

    it('renders group headers between groups inside "More"', () => {
      render(<OverflowTabs tabs={mixed} activeTab="a" onTabChange={() => {}} />);
      fireEvent.click(screen.getByRole('button', { name: /more/i }));
      const menu = screen.getByRole('menu');
      const headers = Array.from(menu.querySelectorAll('[data-overflow-group]')).map(h => h.textContent);
      expect(headers).toEqual(['Signals', 'Inventory']);
    });

    it('shows a count badge on a visible tab, in the attention token, and a dot (not a sum) on the "More" trigger', () => {
      render(<OverflowTabs tabs={mixed} activeTab="a" onTabChange={() => {}} testIdPrefix="t-" />);
      const badge = screen.getByTestId('t-b-count');
      expect(badge).toHaveTextContent('3');
      expect(badge.className).toContain('text-warning-ink');
      expect(badge.className).not.toContain('text-primary');
      const more = screen.getByRole('button', { name: /more/i });
      expect(more).not.toHaveTextContent('2');
      expect(screen.getByTestId('t-overflow-tabs-hidden-dot')).toBeInTheDocument();
    });

    it('keeps the dot on the trigger while the active tab lives inside "More"', () => {
      render(<OverflowTabs tabs={mixed} activeTab="e" onTabChange={() => {}} testIdPrefix="t-" />);
      expect(screen.getByTestId('t-overflow-tabs-hidden-dot')).toBeInTheDocument();
    });

    it('renders no dot when nothing hidden needs attention', () => {
      const quiet = mixed.map(t => ({ ...t, count: undefined }));
      render(<OverflowTabs tabs={quiet} activeTab="a" onTabChange={() => {}} testIdPrefix="t-" />);
      expect(screen.queryByTestId('t-overflow-tabs-hidden-dot')).toBeNull();
    });

    it('the number can be read in both themes, on the page and on a card', () => {
      render(<OverflowTabs tabs={mixed} activeTab="a" onTabChange={() => {}} testIdPrefix="t-" />);
      expectReadable('the number on a tab', screen.getByTestId('t-b-count').className, [], PANE_BASES);
    });

    it('omits a zero count badge', () => {
      render(<OverflowTabs tabs={[{ id: 'z', label: 'Zed', icon: <span />, count: 0 }]} activeTab="z" onTabChange={() => {}} testIdPrefix="t-" />);
      expect(screen.getByTestId('t-z')).toHaveTextContent(/^Zed$/);
    });

    it('selects a secondary tab from the menu and reflects it on the trigger', () => {
      const onTabChange = vi.fn();
      render(<OverflowTabs tabs={mixed} activeTab="a" onTabChange={onTabChange} />);
      fireEvent.click(screen.getByRole('button', { name: /more/i }));
      fireEvent.click(screen.getByRole('menuitem', { name: /epsilon/i }));
      expect(onTabChange).toHaveBeenCalledWith('e');
    });
  });

  describe('group-first overflow ordering', () => {
    // Default jsdom zero-width layout: only the first primary stays visible,
    // every other primary spills. Spilled primaries must slot into their own
    // group inside "More" rather than being prepended as a run of their own.
    it('interleaves spilled primaries into their groups so no header repeats', () => {
      const tabs: OverflowTab[] = [
        { id: 'a', label: 'Alpha', icon: <span />, group: 'Monitoring' },
        { id: 'b', label: 'Beta', icon: <span />, group: 'Inventory' },
        { id: 'c', label: 'Gamma', icon: <span />, secondary: true, group: 'Monitoring' },
        { id: 'd', label: 'Delta', icon: <span />, secondary: true, group: 'Inventory' },
      ];
      render(<OverflowTabs tabs={tabs} activeTab="a" onTabChange={() => {}} />);
      expect(screen.getAllByRole('tab').map(t => t.textContent)).toEqual(['Alpha']);
      fireEvent.click(screen.getByRole('button', { name: /more/i }));
      const menu = screen.getByRole('menu');
      const headers = Array.from(menu.querySelectorAll('[data-overflow-group]')).map(h => h.textContent);
      expect(headers).toEqual(['Monitoring', 'Inventory']);
      expect(screen.getAllByRole('menuitem').map(m => m.textContent)).toEqual(['Gamma', 'Beta', 'Delta']);
    });
  });

  describe('"More" menu keyboard behaviour', () => {
    beforeEach(() => {
      stubWideLayout();
    });
    afterEach(() => {
      restoreLayout();
    });
    const tabs: OverflowTab[] = [
      { id: 'a', label: 'Alpha', icon: <span /> },
      { id: 'c', label: 'Gamma', icon: <span />, secondary: true },
      { id: 'd', label: 'Delta', icon: <span />, secondary: true },
      { id: 'e', label: 'Epsilon', icon: <span />, secondary: true },
    ];

    it('moves focus into the menu on open, arrows through items with wrap, Home/End jump', () => {
      render(<OverflowTabs tabs={tabs} activeTab="a" onTabChange={() => {}} />);
      const more = screen.getByRole('button', { name: /more/i });
      fireEvent.click(more);
      const items = screen.getAllByRole('menuitem');
      expect(document.activeElement).toBe(items[0]);
      fireEvent.keyDown(items[0], { key: 'ArrowDown' });
      expect(document.activeElement).toBe(items[1]);
      fireEvent.keyDown(items[1], { key: 'End' });
      expect(document.activeElement).toBe(items[2]);
      fireEvent.keyDown(items[2], { key: 'ArrowDown' });
      expect(document.activeElement).toBe(items[0]);
      fireEvent.keyDown(items[0], { key: 'ArrowUp' });
      expect(document.activeElement).toBe(items[2]);
      fireEvent.keyDown(items[2], { key: 'Home' });
      expect(document.activeElement).toBe(items[0]);
    });

    it('focuses the active item when the active tab is inside the menu', () => {
      render(<OverflowTabs tabs={tabs} activeTab="d" onTabChange={() => {}} />);
      fireEvent.click(screen.getByRole('button', { name: /delta/i }));
      expect(document.activeElement).toBe(screen.getByRole('menuitem', { name: /delta/i }));
    });

    it('marks the open tab among the items of the menu, and only that one (#14905)', async () => {
      const user = userEvent.setup();
      const Strip = () => {
        const [open, setOpen] = useState('a');
        return <OverflowTabs tabs={tabs} activeTab={open} onTabChange={setOpen} />;
      };
      render(<Strip />);
      const marked = () => screen.getAllByRole('menuitem').filter((item) => item.hasAttribute('aria-current'));
      await user.tab();
      await user.tab();
      await user.keyboard('{Enter}');
      expect(marked()).toEqual([]);
      await user.keyboard('{ArrowDown}{Enter}');
      const trigger = screen.getByRole('button', { name: /delta/i });
      expect(document.activeElement).toBe(trigger);
      await user.keyboard('{Enter}');
      expect(marked()).toEqual([screen.getByRole('menuitem', { name: /delta/i })]);
      expect(marked()[0]).toHaveAttribute('aria-current', 'true');
    });

    it('Escape closes the menu and returns focus to the trigger', () => {
      render(<OverflowTabs tabs={tabs} activeTab="a" onTabChange={() => {}} />);
      const more = screen.getByRole('button', { name: /more/i });
      fireEvent.click(more);
      fireEvent.keyDown(screen.getAllByRole('menuitem')[0], { key: 'Escape' });
      expect(screen.queryByRole('menu')).toBeNull();
      expect(document.activeElement).toBe(more);
    });

    it('Escape in the open menu does not reach what is around the strip; with the menu closed it does', () => {
      const onKeyDown = vi.fn();
      render(<div onKeyDown={onKeyDown}><OverflowTabs tabs={tabs} activeTab="a" onTabChange={() => {}} /></div>);
      const more = screen.getByRole('button', { name: /more/i });
      fireEvent.click(more);
      fireEvent.keyDown(screen.getAllByRole('menuitem')[0], { key: 'Escape' });
      fireEvent.click(more);
      fireEvent.keyDown(more, { key: 'Escape' });
      expect(screen.queryByRole('menu')).toBeNull();
      expect(onKeyDown).not.toHaveBeenCalled();
      fireEvent.keyDown(more, { key: 'Escape' });
      expect(onKeyDown).toHaveBeenCalledTimes(1);
    });

    it('constrains the menu height to the space below the trigger, not the viewport', () => {
      render(<OverflowTabs tabs={tabs} activeTab="a" onTabChange={() => {}} />);
      fireEvent.click(screen.getByRole('button', { name: /more/i }));
      const menu = screen.getByRole('menu') as HTMLElement;
      // jsdom: trigger rect bottom is 0, innerHeight 768 → 768 - 0 - 16
      expect(menu.style.maxHeight).toBe('752px');
    });
  });

  describe('re-measuring after webfonts settle (sweep paper cut #7)', () => {
    const manyTabs: OverflowTab[] = Array.from({ length: 6 }, (_, i) => ({
      id: `t${i}`,
      label: `Tab ${i}`,
      icon: <span data-testid={`icon-${i}`} />,
    }));

    afterEach(() => {
      restoreLayout();
      delete (document as unknown as { fonts?: unknown }).fonts;
    });

    it('re-measures once document.fonts.ready resolves, collapsing further if labels grew wider', async () => {
      // Fallback-font pass: narrow labels, several fit at this container width.
      let width = 50;
      Object.defineProperty(HTMLElement.prototype, 'offsetWidth', {
        configurable: true,
        get: () => width,
      });
      Object.defineProperty(HTMLElement.prototype, 'clientWidth', {
        configurable: true,
        value: 340,
      });

      let resolveReady: () => void = () => {};
      const ready = new Promise<void>((resolve) => {
        resolveReady = resolve;
      });
      (document as unknown as { fonts: { ready: Promise<void> } }).fonts = { ready };

      render(<OverflowTabs tabs={manyTabs} activeTab="t0" onTabChange={() => {}} testIdPrefix="x-" />);

      const beforeCount = screen.getAllByRole('tab').length;
      expect(beforeCount).toBeGreaterThan(1);
      expect(beforeCount).toBeLessThan(manyTabs.length);

      // The webfont swaps in: every label is now meaningfully wider.
      width = 140;
      await act(async () => {
        resolveReady();
        await ready;
      });

      const afterCount = screen.getAllByRole('tab').length;
      expect(afterCount).toBeLessThan(beforeCount);
    });
  });

  describe('what the row has room for', () => {
    afterEach(restoreLayout);

    // The server draws the English words, and those of the person come after the first measuring.
    it('measures again when the words of its tabs change', () => {
      Object.defineProperty(HTMLElement.prototype, 'offsetWidth', {
        configurable: true,
        get(this: HTMLElement) { return (this.textContent ?? '').length * 10; },
      });
      Object.defineProperty(HTMLElement.prototype, 'clientWidth', { configurable: true, value: 340 });
      const view = (labels: string[]) => (
        <OverflowTabs tabs={labels.map((label, i) => ({ id: `t${i}`, label, icon: null }))} activeTab="t0" onTabChange={() => {}} />
      );
      const { rerender } = render(view(['Time', 'Email', 'Forms', 'Routes', 'Notes']));
      expect(screen.getAllByRole('tab')).toHaveLength(5);
      rerender(view(['Zeiterfassung', 'E-Mail', 'Formulare', 'Routen', 'Notizen']));
      expect(screen.getAllByRole('tab')).toHaveLength(2);
    });

    // Widths are read in whole pixels, so each tab can be half a pixel wider than it says.
    it('keeps what rounding can hide free at the end of the row', () => {
      const four = tabs.map((tab) => ({ ...tab }));
      Object.defineProperty(HTMLElement.prototype, 'offsetWidth', { configurable: true, value: 60 });
      let room = 4 * 60 + 3 * 12;
      Object.defineProperty(HTMLElement.prototype, 'clientWidth', { configurable: true, get: () => room });
      const first = render(<OverflowTabs tabs={four} activeTab="a" onTabChange={() => {}} />);
      expect(screen.getAllByRole('tab').length).toBeLessThan(4);
      first.unmount();
      room += 3;
      render(<OverflowTabs tabs={four} activeTab="a" onTabChange={() => {}} />);
      expect(screen.getAllByRole('tab')).toHaveLength(4);
    });
  });

  // #9028: below md, mobileMode="scroll" keeps every primary tab in a
  // horizontally scrolling strip instead of collapsing all but one into More.
  describe('mobileMode="scroll"', () => {
    const originalMatchMedia = window.matchMedia;
    const stubViewport = (narrow: boolean) => {
      window.matchMedia = ((query: string) => ({
        matches: narrow && query.includes('max-width'),
        media: query,
        addEventListener: () => {},
        removeEventListener: () => {},
      })) as unknown as typeof window.matchMedia;
    };
    afterEach(() => {
      window.matchMedia = originalMatchMedia;
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
    });

    const mixed: OverflowTab[] = [
      { id: 'a', label: 'Alpha', icon: <span /> },
      { id: 'b', label: 'Beta', icon: <span />, count: 3 },
      { id: 'c', label: 'Gamma', icon: <span /> },
      { id: 'd', label: 'Delta', icon: <span />, secondary: true },
    ];

    it('below md: every primary tab stays in a scroll-snapping strip with its count; secondaries stay in More', () => {
      stubViewport(true);
      // jsdom's zero widths would collapse everything into More in width mode.
      render(<OverflowTabs tabs={mixed} activeTab="a" onTabChange={() => {}} testIdPrefix="t-" mobileMode="scroll" />);
      expect(screen.getAllByRole('tab').map((t) => t.id)).toEqual(['t-a', 't-b', 't-c']);
      const tablist = screen.getByRole('tablist');
      expect(tablist.className).toContain('overflow-x-auto');
      expect(tablist.className).toContain('snap-x');
      expect(tablist.className).not.toContain('flex-wrap');
      expect(screen.getByTestId('t-b-count')).toHaveTextContent('3');
      fireEvent.click(screen.getByRole('button', { name: /more/i }));
      expect(screen.getAllByRole('menuitem').map((m) => m.textContent)).toEqual(['Delta']);
    });

    /** A strip whose four tabs stand at 0, 108, 198 and 360, and which snaps to the start of a tab, less the 24 px of the shade. */
    function strip(width: number) {
      const starts: Record<string, [number, number]> = { a: [0, 96], b: [108, 186], c: [198, 328], d: [360, 479] };
      const state = { width, scrollLeft: 0, resize: () => {} };
      vi.stubGlobal('ResizeObserver', class {
        constructor(private run: () => void) {}
        observe(el: Element) { if (el.getAttribute('role') === 'tablist') state.resize = this.run; }
        disconnect() {}
      });
      const isStrip = (el: Element) => el.getAttribute('role') === 'tablist';
      vi.spyOn(Element.prototype, 'clientWidth', 'get').mockImplementation(function (this: Element) { return isStrip(this) ? state.width : 1000; });
      vi.spyOn(Element.prototype, 'scrollWidth', 'get').mockImplementation(function (this: Element) { return isStrip(this) ? 479 : 1000; });
      vi.spyOn(Element.prototype, 'scrollLeft', 'get').mockImplementation(() => state.scrollLeft);
      vi.spyOn(Element.prototype, 'scrollLeft', 'set').mockImplementation(function (this: Element, to: number) {
        const snaps = Object.values(starts).map(([start]) => Math.max(0, start - 24));
        if (isStrip(this)) state.scrollLeft = snaps.reduce((best, start) => (Math.abs(start - to) < Math.abs(best - to) ? start : best));
      });
      vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
        const [from, to] = starts[this.getAttribute('data-testid')?.replace('t-', '') ?? ''] ?? [state.scrollLeft, state.scrollLeft + state.width];
        return { left: 16 + from - state.scrollLeft, right: 16 + to - state.scrollLeft } as DOMRect;
      });
      const whole = (id: string) => starts[id]![0] >= state.scrollLeft && starts[id]![1] <= state.scrollLeft + state.width;
      return { state, whole };
    }
    const four: OverflowTab[] = ['a', 'b', 'c', 'd'].map((id) => ({ id, label: id.toUpperCase(), icon: null }));

    it('the open tab stands in the strip as a whole, also after the strip has snapped', () => {
      stubViewport(true);
      const { state, whole } = strip(281);
      const { rerender } = render(<OverflowTabs tabs={four} activeTab="c" onTabChange={() => {}} testIdPrefix="t-" mobileMode="scroll" />);
      expect(whole('c')).toBe(true);
      // Tab "b" is under the shade of the left edge, and the whole of "c" is beside it.
      expect(state.scrollLeft).toBe(84);
      rerender(<OverflowTabs tabs={four} activeTab="a" onTabChange={() => {}} testIdPrefix="t-" mobileMode="scroll" />);
      expect(state.scrollLeft).toBe(0);
    });

    it('it is brought back when the strip gets narrower, or the counts of other tabs move it', () => {
      stubViewport(true);
      const { state, whole } = strip(358);
      const props = { activeTab: 'c', onTabChange: () => {}, testIdPrefix: 't-', mobileMode: 'scroll' as const };
      const { rerender } = render(<OverflowTabs tabs={four} {...props} />);
      expect(state.scrollLeft).toBe(0);
      state.width = 281; // the "More" button has come
      act(() => state.resize());
      expect(whole('c')).toBe(true);
      state.scrollLeft = 0;
      rerender(<OverflowTabs tabs={four.map((tab) => (tab.id === 'a' ? { ...tab, count: 3 } : tab))} {...props} />);
      expect(whole('c')).toBe(true);
    });

    it('a strip that a person scrolled by hand stays where it is while nothing changes', () => {
      stubViewport(true);
      const { state } = strip(281);
      const props = { activeTab: 'a', onTabChange: () => {}, testIdPrefix: 't-', mobileMode: 'scroll' as const };
      const { rerender } = render(<OverflowTabs tabs={four} {...props} />);
      state.scrollLeft = 198;
      rerender(<OverflowTabs tabs={four.map((tab) => ({ ...tab }))} {...props} />);
      expect(state.scrollLeft).toBe(198);
    });

    describe('the shade at an edge that has more behind it', () => {
      const LEFT = 'to_right,hsl(var(--foreground)', RIGHT = 'to_left,hsl(var(--foreground)', BOTH = 'transparent_calc(100%-1.5rem)';
      const shade = () => {
        const { className } = screen.getByRole('tablist');
        if (className.includes(BOTH)) return 'both';
        return className.includes(LEFT) ? 'left' : className.includes(RIGHT) ? 'right' : 'none';
      };
      const scrollTo = (state: { scrollLeft: number }, to: number) => {
        state.scrollLeft = to;
        fireEvent.scroll(screen.getByRole('tablist'));
      };
      const props = { activeTab: 'a', onTabChange: () => {}, testIdPrefix: 't-', mobileMode: 'scroll' as const };

      it('stands where the strip goes on, and leaves an edge that is reached', () => {
        stubViewport(true);
        const { state } = strip(281);
        render(<OverflowTabs tabs={four} {...props} />);
        expect(shade()).toBe('right');
        scrollTo(state, 84);
        expect(shade()).toBe('both');
        scrollTo(state, 479 - 281);
        expect(shade()).toBe('left');
      });

      it('is not there when every tab fits, and comes when the strip gets narrower', () => {
        stubViewport(true);
        const { state } = strip(479);
        render(<OverflowTabs tabs={four} {...props} />);
        expect(shade()).toBe('none');
        state.width = 281;
        fireEvent(window, new Event('resize'));
        expect(shade()).toBe('right');
      });

      it('is not there in the strip with "More"', () => {
        stubViewport(false);
        strip(281);
        render(<OverflowTabs tabs={four} {...props} />);
        expect(shade()).toBe('none');
      });

      it('leaves the open tab free, also one that just fits at the right edge', () => {
        stubViewport(true);
        const { state } = strip(340);
        render(<OverflowTabs tabs={four} {...props} activeTab="c" />);
        expect(198 - state.scrollLeft).toBeGreaterThanOrEqual(24);
        expect(328 - state.scrollLeft).toBeLessThanOrEqual(340 - 24);
        expect(screen.getByRole('tablist')).toHaveClass('scroll-px-6');
      });
    });

    it('at md and up: behaves exactly like the width-collapsing default', () => {
      stubViewport(false);
      render(<OverflowTabs tabs={mixed} activeTab="a" onTabChange={() => {}} testIdPrefix="t-" mobileMode="scroll" />);
      expect(screen.getAllByRole('tab').map((t) => t.id)).toEqual(['t-a']);
      expect(screen.getByRole('tablist').className).not.toContain('overflow-x-auto');
    });
  });

  // #9024: the org record's strip visibly flipped 9 → 7 → 9 across measure
  // passes. A re-measure must never put a different tab set on screen, and a
  // burst of container resizes must settle into ONE computation.
  describe('stable visible count across re-measures and resize bursts (#9024)', () => {
    const manyTabs: OverflowTab[] = Array.from({ length: 6 }, (_, i) => ({
      id: `t${i}`,
      label: `Tab ${i}`,
      icon: <span />,
    }));
    let containerWidth = 340;

    beforeEach(() => {
      containerWidth = 340;
      Object.defineProperty(HTMLElement.prototype, 'offsetWidth', { configurable: true, value: 50 });
      Object.defineProperty(HTMLElement.prototype, 'clientWidth', { configurable: true, get: () => containerWidth });
    });

    afterEach(() => {
      restoreLayout();
      delete (document as unknown as { fonts?: unknown }).fonts;
      vi.useRealTimers();
      vi.unstubAllGlobals();
    });

    it('a re-measure with identical widths never renders a different tab set, or hides the strip', async () => {
      let resolveReady: () => void = () => {};
      const ready = new Promise<void>((resolve) => {
        resolveReady = resolve;
      });
      (document as unknown as { fonts: { ready: Promise<void> } }).fonts = { ready };

      render(<OverflowTabs tabs={manyTabs} activeTab="t0" onTabChange={() => {}} testIdPrefix="x-" />);
      const before = screen.getAllByRole('tab').map((tab) => tab.id);
      expect(before.length).toBeGreaterThan(1);
      expect(before.length).toBeLessThan(manyTabs.length);

      const tablist = screen.getByRole('tablist');
      const strip = tablist.parentElement!;
      const records: MutationRecord[] = [];
      const observer = new MutationObserver((batch) => records.push(...batch));
      observer.observe(strip, { childList: true, subtree: true, attributes: true, attributeFilter: ['class'] });

      await act(async () => {
        resolveReady();
        await ready;
      });
      records.push(...observer.takeRecords());
      observer.disconnect();

      expect(screen.getAllByRole('tab').map((tab) => tab.id)).toEqual(before);
      // Nothing that a user (or AT) could perceive as a tab was added mid-pass…
      const addedTabs = records
        .flatMap((r) => Array.from(r.addedNodes))
        .flatMap((n) => (n instanceof HTMLElement ? [n, ...Array.from(n.querySelectorAll('*'))] : []))
        .filter((el) => el.getAttribute('role') === 'tab');
      expect(addedTabs).toEqual([]);
      // …and the strip itself never went invisible for the pass.
      expect(records.filter((r) => r.type === 'attributes' && r.target === strip)).toEqual([]);
    });

    it('debounces a burst of container resizes into one computation on the settled width', () => {
      vi.useFakeTimers();
      let roCallback: () => void = () => {};
      vi.stubGlobal(
        'ResizeObserver',
        class {
          constructor(cb: () => void) {
            roCallback = cb;
          }
          observe() {}
          disconnect() {}
          unobserve() {}
        },
      );

      render(<OverflowTabs tabs={manyTabs} activeTab="t0" onTabChange={() => {}} />);
      const before = screen.getAllByRole('tab').length;

      // A transient widening (e.g. a scrollbar disappearing mid-load) and back.
      act(() => {
        containerWidth = 2000;
        roCallback();
      });
      expect(screen.getAllByRole('tab').length).toBe(before);
      act(() => {
        containerWidth = 340;
        roCallback();
      });
      act(() => {
        vi.runAllTimers();
      });
      expect(screen.getAllByRole('tab').length).toBe(before);

      // A real, lasting resize still lands once it settles.
      act(() => {
        containerWidth = 2000;
        roCallback();
      });
      act(() => {
        vi.runAllTimers();
      });
      expect(screen.getAllByRole('tab').length).toBe(manyTabs.length);
    });
  });

  describe('feature maturity tag', () => {
    it('shows the Beta tag in the strip and, once overflowed, in the More menu', () => {
      // jsdom measures 0 widths, so only the first tab fits and the rest overflow.
      const featureTabs: OverflowTab[] = [
        { id: 'a', label: 'Playbooks', icon: <span />, feature: 'playbooks' },
        { id: 'b', label: 'Analytics', icon: <span />, feature: 'analytics' },
        { id: 'c', label: 'Plain', icon: <span /> },
      ];
      render(<OverflowTabs tabs={featureTabs} activeTab="a" onTabChange={() => {}} testIdPrefix="t-" />);
      const strip = screen.getByTestId('t-a');
      expect(strip.querySelector('[data-testid="maturity-badge-playbooks"]')).not.toBeNull();
      fireEvent.click(screen.getByTestId('t-more'));
      const menuItem = screen.getByTestId('t-b');
      expect(menuItem.getAttribute('role')).toBe('menuitem');
      expect(menuItem.querySelector('[data-testid="maturity-badge-analytics"]')).not.toBeNull();
      expect(screen.getByTestId('t-c').querySelector('[data-testid^="maturity-badge-"]')).toBeNull();
    });

    it('shows no tag for a hidden feature that is not previewed (visibility stays the caller\'s job)', () => {
      const featureTabs: OverflowTab[] = [{ id: 'a', label: 'Circuits', icon: <span />, feature: 'asset_circuits' }];
      render(<OverflowTabs tabs={featureTabs} activeTab="a" onTabChange={() => {}} testIdPrefix="t-" />);
      expect(screen.getByTestId('t-a').querySelector('[data-testid^="maturity-badge-"]')).toBeNull();
    });
  });
});
