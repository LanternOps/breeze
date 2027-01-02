import { useState } from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';

import { ActionMenu } from './ActionMenu';

function renderMenu(overrides?: { second?: boolean }) {
  const onArchive = vi.fn();
  const onMerge = vi.fn();
  render(
    <div>
      <button type="button">outside</button>
      <ActionMenu
        label="More actions"
        testId="menu-trigger"
        items={[
          { id: 'archive', label: 'Archive organization', onSelect: onArchive, testId: 'item-archive' },
          ...(overrides?.second === false
            ? []
            : [{ id: 'merge', label: 'Merge organization', onSelect: onMerge, testId: 'item-merge', tone: 'destructive' as const }]),
        ]}
      />
    </div>,
  );
  return { onArchive, onMerge };
}

describe('ActionMenu', () => {
  it('is closed by default and opens a role=menu of menuitems on click', () => {
    renderMenu();
    const trigger = screen.getByRole('button', { name: 'More actions' });
    expect(trigger).toHaveAttribute('aria-haspopup', 'menu');
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();

    fireEvent.click(trigger);

    expect(trigger).toHaveAttribute('aria-expanded', 'true');
    const items = screen.getAllByRole('menuitem');
    expect(items.map((el) => el.textContent)).toEqual(['Archive organization', 'Merge organization']);
    // First item takes focus on open; items are out of the Tab order.
    expect(document.activeElement).toBe(items[0]);
    expect(items[1]).toHaveAttribute('tabindex', '-1');
  });

  it('selecting an item calls its handler and closes the menu', () => {
    const { onMerge } = renderMenu();
    fireEvent.click(screen.getByRole('button', { name: 'More actions' }));
    fireEvent.click(screen.getByTestId('item-merge'));

    expect(onMerge).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
  });

  it('hands focus back to the trigger BEFORE the handler runs, so a dialog it opens can restore to it', () => {
    let activeWhenSelected: Element | null = null;
    render(
      <ActionMenu
        label="More actions"
        items={[{ id: 'a', label: 'Archive', onSelect: () => { activeWhenSelected = document.activeElement; } }]}
      />,
    );
    const trigger = screen.getByRole('button', { name: 'More actions' });
    fireEvent.click(trigger);
    fireEvent.click(screen.getByRole('menuitem', { name: 'Archive' }));

    expect(activeWhenSelected).toBe(trigger);
    expect(document.activeElement).toBe(trigger);
  });

  it('arrow keys cycle the items; Escape closes and returns focus to the trigger', () => {
    renderMenu();
    const trigger = screen.getByRole('button', { name: 'More actions' });
    fireEvent.click(trigger);
    const [archive, merge] = screen.getAllByRole('menuitem');

    fireEvent.keyDown(archive, { key: 'ArrowDown' });
    expect(document.activeElement).toBe(merge);
    fireEvent.keyDown(merge, { key: 'ArrowDown' });
    expect(document.activeElement).toBe(archive);

    fireEvent.keyDown(archive, { key: 'Escape' });
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
    expect(document.activeElement).toBe(trigger);
  });

  it('a click outside closes the menu', () => {
    renderMenu();
    fireEvent.click(screen.getByRole('button', { name: 'More actions' }));
    expect(screen.getByRole('menu')).toBeInTheDocument();

    fireEvent.mouseDown(screen.getByRole('button', { name: 'outside' }));
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
  });

  it('renders nothing at all when there are no items', () => {
    render(<ActionMenu label="More actions" items={[]} />);
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
  });

  it('renders an item with `href` as a real link menuitem with a second line, and still closes on activation', () => {
    const onSelect = vi.fn();
    render(
      <ActionMenu
        label="Row actions"
        items={[
          { id: 'open', label: 'Open record', href: '/organizations/abc' },
          { id: 'contact', label: 'Contact Jane Doe', description: 'jane@alpha.test · +1 555', href: 'mailto:jane@alpha.test', onSelect },
        ]}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Row actions' }));
    const link = screen.getByRole('menuitem', { name: /Contact Jane Doe/ });
    expect(link.tagName).toBe('A');
    expect(link).toHaveAttribute('href', 'mailto:jane@alpha.test');
    expect(link).toHaveTextContent('jane@alpha.test · +1 555');
    expect(screen.getByRole('menuitem', { name: 'Open record' })).toHaveAttribute('href', '/organizations/abc');
    fireEvent.click(link);
    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
  });

  it('text longer than the menu may be wide wraps, also without a space to break at', () => {
    render(<ActionMenu label="Row actions" items={[{ id: 'a', label: 'Contact', description: `${'long.name.'.repeat(12)}@example.test`, href: 'mailto:x@example.test' }]} />);
    fireEvent.click(screen.getByRole('button', { name: 'Row actions' }));
    expect(screen.getByRole('menuitem').className).toContain('[overflow-wrap:anywhere]');
    expect(screen.getByRole('menuitem').className).not.toContain('whitespace-nowrap');
    expect(screen.getByRole('menu').className).toContain('w-max');
  });

  it('draws a separator above items that ask for one, and the arrow keys skip it', () => {
    render(
      <ActionMenu
        label="Row actions"
        items={[
          { id: 'a', label: 'First', onSelect: () => undefined },
          { id: 'b', label: 'Second', onSelect: () => undefined, separatorBefore: true },
        ]}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Row actions' }));
    expect(screen.getAllByRole('separator')).toHaveLength(1);
    const first = screen.getByRole('menuitem', { name: 'First' });
    expect(document.activeElement).toBe(first);
    fireEvent.keyDown(screen.getByRole('menu'), { key: 'ArrowDown' });
    expect(document.activeElement).toBe(screen.getByRole('menuitem', { name: 'Second' }));
  });

  it('puts the trigger on the tabindex the caller asks for (roving rows)', () => {
    render(<ActionMenu label="Row actions" triggerTabIndex={-1} items={[{ id: 'a', label: 'First', onSelect: () => undefined }]} />);
    expect(screen.getByRole('button', { name: 'Row actions' })).toHaveAttribute('tabindex', '-1');
  });

  it('renders the open menu outside any clipping ancestor (portal to body, fixed position)', () => {
    render(
      <div data-testid="clipper" style={{ overflow: 'auto', height: 40 }}>
        <ActionMenu label="Row actions" items={[{ id: 'a', label: 'First', onSelect: () => undefined }]} />
      </div>,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Row actions' }));
    const menu = screen.getByRole('menu');
    expect(screen.getByTestId('clipper').contains(menu)).toBe(false);
    expect(menu.parentElement).toBe(document.body);
    expect(menu.style.position).toBe('fixed');
  });

  it('a menu taller than the room on its side is capped to that room and scrolls inside (#14049)', () => {
    const innerHeight = window.innerHeight;
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 900 });
    const rect = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({
      top: 400, bottom: 430, left: 800, right: 900, width: 100, height: 30, x: 800, y: 400, toJSON: () => ({}),
    } as DOMRect);
    const scrollHeight = vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(700);
    try {
      render(
        <ActionMenu
          label="More bulk actions"
          items={Array.from({ length: 20 }, (_, i) => ({ id: `a${i}`, label: `Action ${i}`, onSelect: () => undefined }))}
        />,
      );
      fireEvent.click(screen.getByRole('button', { name: 'More bulk actions' }));
      const menu = screen.getByRole('menu');
      // Below the trigger: 900 - (430 + 4) - 4 = 462 px of room; above it: 400 - 8 = 392. Below wins.
      expect(menu.style.top).toBe('434px');
      expect(menu.style.maxHeight).toBe('462px');
      expect(menu.className).toContain('overflow-y-auto');
    } finally {
      rect.mockRestore();
      scrollHeight.mockRestore();
      Object.defineProperty(window, 'innerHeight', { configurable: true, value: innerHeight });
    }
  });

  // #14316: a trigger near the content's left edge (an organization's Devices
  // tab) opened its right-aligned menu leftward over the sidebar.
  describe('horizontal placement inside the content area', () => {
    const rectOf = (left: number, right: number, top = 400, bottom = 430) =>
      ({ top, bottom, left, right, width: right - left, height: bottom - top, x: left, y: top, toJSON: () => ({}) }) as DOMRect;

    function openIn(triggerLeft: number, triggerRight: number, menuWidth: number, inMain = true) {
      const innerWidth = window.innerWidth;
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1024 });
      const rect = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
        if (this.tagName === 'MAIN') return rectOf(256, 1024, 0, 700);
        if (this.getAttribute('role') === 'menu') return rectOf(0, menuWidth, 0, 40);
        return rectOf(triggerLeft, triggerRight);
      });
      const menu = <ActionMenu label="More actions" items={[{ id: 'a', label: 'Collapse linked inactive profiles', onSelect: () => undefined }]} />;
      render(inMain ? <main>{menu}</main> : menu);
      fireEvent.click(screen.getByRole('button', { name: 'More actions' }));
      const popup = screen.getByRole('menu');
      rect.mockRestore();
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: innerWidth });
      return popup;
    }

    it('keeps the menu aligned to the trigger’s right edge when it fits', () => {
      const menu = openIn(900, 932, 258);
      expect(menu.style.right).toBe('92px');
      expect(menu.style.left).toBe('');
    });

    it('aligns to the trigger’s left edge when the right-aligned menu would cross the content’s left edge', () => {
      const menu = openIn(410, 442, 258);
      expect(menu.style.left).toBe('410px');
      expect(menu.style.right).toBe('');
    });

    it('opened rightward, a menu wider than the room to the window edge is pulled back inside it', () => {
      const menu = openIn(300, 332, 800);
      expect(menu.style.left).toBe('224px');
    });

    it('outside <main> (a dialog), a menu that fits the window stays right-aligned', () => {
      expect(openIn(300, 332, 258, false).style.right).toBe('692px');
    });

    it('outside <main>, only the window edge turns it rightward', () => {
      expect(openIn(10, 42, 258, false).style.left).toBe('10px');
    });
  });

  it('puts an item’s dataAttributes on its menuitem', () => {
    render(
      <ActionMenu
        label="Row actions"
        items={[{ id: 'reboot', label: 'Reboot', onSelect: () => undefined, dataAttributes: { 'data-device-action': 'reboot' } }]}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Row actions' }));
    expect(screen.getByRole('menuitem', { name: 'Reboot' })).toHaveAttribute('data-device-action', 'reboot');
  });

  it('a mousedown inside the portalled menu is not an outside click', () => {
    const { onArchive } = renderMenu();
    fireEvent.click(screen.getByRole('button', { name: 'More actions' }));
    const item = screen.getByTestId('item-archive');
    fireEvent.mouseDown(item);
    expect(screen.getByRole('menu')).toBeInTheDocument();
    fireEvent.click(item);
    expect(onArchive).toHaveBeenCalledTimes(1);
  });

  it('Tab closes the menu and leaves focus on the trigger, so tabbing continues from the row', () => {
    renderMenu();
    const trigger = screen.getByRole('button', { name: 'More actions' });
    fireEvent.click(trigger);
    fireEvent.keyDown(screen.getByRole('menu'), { key: 'Tab' });
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
    expect(document.activeElement).toBe(trigger);
  });

  // #9840 W4 (additive): a disabled item is still announced and reachable, but does nothing.
  it('a disabled item renders aria-disabled, stays in the arrow-key order, and neither click nor Enter/Space activates it', async () => {
    const user = userEvent.setup();
    const onOff = vi.fn();
    const onOn = vi.fn();
    render(
      <ActionMenu
        label="Add"
        testId="menu-trigger"
        items={[
          { id: 'off', label: 'Off item', description: 'Why it is off', onSelect: onOff, testId: 'item-off', disabled: true },
          { id: 'on', label: 'On item', onSelect: onOn, testId: 'item-on' },
        ]}
      />,
    );
    await user.click(screen.getByTestId('menu-trigger'));
    const off = screen.getByTestId('item-off');
    expect(off).toHaveAttribute('aria-disabled', 'true');
    expect(off).toHaveTextContent('Why it is off');
    expect(screen.getByTestId('item-on')).not.toHaveAttribute('aria-disabled');
    // First item takes focus even when disabled, so it is announced.
    expect(document.activeElement).toBe(off);

    await user.click(off);
    await user.keyboard('{Enter}');
    await user.keyboard(' ');
    expect(onOff).not.toHaveBeenCalled();
    // The menu stays open: nothing happened.
    expect(screen.getByRole('menu')).toBeInTheDocument();

    fireEvent.keyDown(screen.getByRole('menu'), { key: 'ArrowDown' });
    expect(document.activeElement).toBe(screen.getByTestId('item-on'));
    await user.keyboard('{Enter}');
    expect(onOn).toHaveBeenCalledTimes(1);
  });

  it('a disabled link item does not navigate', async () => {
    const user = userEvent.setup();
    const onSelect = vi.fn();
    render(<ActionMenu label="Add" testId="menu-trigger" items={[{ id: 'l', label: 'Link', href: '#x', onSelect, testId: 'item-l', disabled: true }]} />);
    await user.click(screen.getByTestId('menu-trigger'));
    const link = screen.getByTestId('item-l');
    const click = new MouseEvent('click', { bubbles: true, cancelable: true });
    link.dispatchEvent(click);
    expect(click.defaultPrevented).toBe(true);
    expect(onSelect).not.toHaveBeenCalled();
  });

  it('a trigger override replaces the icon; without one the trigger is unchanged', () => {
    const { unmount } = render(
      <ActionMenu label="New tab" testId="custom" trigger={<span data-testid="custom-content">New</span>} items={[{ id: 'a', label: 'A', onSelect: vi.fn() }]} />,
    );
    const custom = screen.getByTestId('custom');
    expect(custom).toContainElement(screen.getByTestId('custom-content'));
    expect(custom.querySelector('svg')).toBeNull();
    expect(custom).toHaveAttribute('aria-label', 'New tab');
    unmount();

    render(<ActionMenu label="More" testId="default" items={[{ id: 'a', label: 'A', onSelect: vi.fn() }]} />);
    const def = screen.getByTestId('default');
    expect(def.children).toHaveLength(1);
    expect(def.firstElementChild?.tagName.toLowerCase()).toBe('svg');
    expect(def.firstElementChild).toHaveAttribute('aria-hidden', 'true');
  });
  it('an item with `checked` is a menuitemcheckbox that says its state, in the arrow-key order with the others', () => {
    const onToggle = vi.fn();
    render(
      <ActionMenu
        label="More"
        testId="menu"
        items={[
          { id: 'a', label: 'A', onSelect: vi.fn(), testId: 'item-a' },
          { id: 'collapse', label: 'Collapse', checked: true, onSelect: onToggle, testId: 'item-collapse' },
          { id: 'b', label: 'B', checked: false, onSelect: vi.fn(), testId: 'item-b' },
        ]}
      />,
    );
    fireEvent.click(screen.getByTestId('menu'));
    const [on, off] = screen.getAllByRole('menuitemcheckbox');
    expect(on).toBe(screen.getByTestId('item-collapse'));
    expect(on).toHaveAttribute('aria-checked', 'true');
    expect(off).toHaveAttribute('aria-checked', 'false');
    expect(screen.getAllByRole('menuitem')).toHaveLength(1);

    const a = screen.getByTestId('item-a');
    fireEvent.keyDown(a, { key: 'ArrowDown' });
    expect(document.activeElement).toBe(on);
    fireEvent.keyDown(on, { key: 'End' });
    expect(document.activeElement).toBe(off);

    fireEvent.click(on);
    expect(onToggle).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
  });
});

// A question opened by a menu item can draw its confirm button where the item was: the rest of a double
// click or double tap must not press it. `detail` is the platform's count of presses in a row.
describe('ActionMenu: noTitle', () => {
  const items = [{ id: 'open', label: 'Open', onSelect: () => {} }];
  it('draws its label as a tooltip, unless the name must not appear in one', () => {
    const { rerender } = render(<ActionMenu label="Actions for Kim" items={items} testId="menu" />);
    expect(screen.getByTestId('menu')).toHaveAttribute('title', 'Actions for Kim');
    rerender(<ActionMenu label="Actions for Kim" items={items} testId="menu" noTitle />);
    expect(screen.getByTestId('menu')).not.toHaveAttribute('title');
    expect(screen.getByTestId('menu')).toHaveAccessibleName('Actions for Kim');
  });
});

describe('ActionMenu: the rest of a double press', () => {
  function QuestionMenu({ onConfirm, onCancel }: { onConfirm: () => void; onCancel?: () => void }) {
    const [asking, setAsking] = useState(false);
    return (
      <>
        <ActionMenu label="More actions" items={[{ id: 'reboot', label: 'Reboot', onSelect: () => setAsking(true) }]} />
        {asking && (
          <div role="dialog">
            <button type="button" onClick={onConfirm}>Confirm</button>
            <button type="button" onClick={onCancel}>Cancel</button>
          </div>
        )}
      </>
    );
  }
  const pressAt = (el: Element, detail: number) => {
    fireEvent.mouseDown(el, { detail });
    fireEvent.mouseUp(el, { detail });
    fireEvent.click(el, { detail });
  };
  const open = () => fireEvent.click(screen.getByRole('button', { name: 'More actions' }));

  it('does not press what the item opened, in whatever number it comes', () => {
    const onConfirm = vi.fn();
    render(<QuestionMenu onConfirm={onConfirm} />);
    open();
    pressAt(screen.getByRole('menuitem'), 1);
    pressAt(screen.getByRole('button', { name: 'Confirm' }), 2);
    pressAt(screen.getByRole('button', { name: 'Confirm' }), 3);
    expect(onConfirm).not.toHaveBeenCalled();
    expect(screen.getByRole('dialog')).toBeInTheDocument();
  });

  it('is armed before the handler runs, so what the handler draws at once is covered', () => {
    const under = vi.fn();
    render(
      <>
        <button type="button" onClick={under}>under</button>
        <ActionMenu label="More actions" items={[{ id: 'a', label: 'A', onSelect: () => pressAt(screen.getByText('under'), 2) }]} />
      </>,
    );
    open();
    fireEvent.click(screen.getByRole('menuitem'), { detail: 1 });
    expect(under).not.toHaveBeenCalled();
  });

  it('a new press right after it works, and so does its own double click: the guard is gone', () => {
    const onConfirm = vi.fn();
    render(<QuestionMenu onConfirm={onConfirm} />);
    open();
    pressAt(screen.getByRole('menuitem'), 1);
    pressAt(screen.getByRole('button', { name: 'Confirm' }), 1);
    expect(onConfirm).toHaveBeenCalledTimes(1);
    pressAt(screen.getByRole('button', { name: 'Confirm' }), 2);
    expect(onConfirm).toHaveBeenCalledTimes(2);
  });

  it('a key press on an item arms nothing', () => {
    const onConfirm = vi.fn();
    render(<QuestionMenu onConfirm={onConfirm} />);
    open();
    fireEvent.click(screen.getByRole('menuitem'), { detail: 0 });
    pressAt(screen.getByRole('button', { name: 'Confirm' }), 2);
    expect(onConfirm).toHaveBeenCalledTimes(1);
  });

  it('a key press on the question works after an item chosen by touch', () => {
    const onConfirm = vi.fn();
    render(<QuestionMenu onConfirm={onConfirm} />);
    open();
    pressAt(screen.getByRole('menuitem'), 1);
    fireEvent.click(screen.getByRole('button', { name: 'Confirm' }), { detail: 0 });
    expect(onConfirm).toHaveBeenCalledTimes(1);
  });

  it('covers an item that is a link, and leaves its navigation alone', () => {
    const under = vi.fn();
    render(
      <>
        <button type="button" onClick={under}>under</button>
        <ActionMenu label="More actions" items={[{ id: 'a', label: 'Open', href: '#there' }]} />
      </>,
    );
    open();
    fireEvent.click(screen.getByRole('menuitem'), { detail: 1 });
    expect(window.location.hash).toBe('#there');
    pressAt(screen.getByText('under'), 2);
    expect(under).not.toHaveBeenCalled();
  });

  it('a disabled item arms nothing', () => {
    const under = vi.fn();
    render(
      <>
        <button type="button" onClick={under}>under</button>
        <ActionMenu label="More actions" items={[{ id: 'a', label: 'A', disabled: true }]} />
      </>,
    );
    open();
    fireEvent.click(screen.getByRole('menuitem'), { detail: 1 });
    pressAt(screen.getByText('under'), 2);
    expect(under).toHaveBeenCalledTimes(1);
  });
});

it('ActionMenu: items are at least 44 px high for a finger and unchanged for a mouse', () => {
  render(<ActionMenu label="More actions" items={[{ id: 'a', label: 'A', onSelect: () => {} }, { id: 'b', label: 'B', href: '#b' }]} />);
  fireEvent.click(screen.getByRole('button', { name: 'More actions' }));
  for (const item of screen.getAllByRole('menuitem')) expect(item).toHaveClass('py-1.5', 'pointer-coarse:min-h-11', 'pointer-coarse:py-3');
});
