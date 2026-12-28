import { act, fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState, type ReactNode } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { ActionMenu } from '../ActionMenu';
import { useRovingRows } from './useRovingRows';

interface Item {
  id: string;
  name: string;
}

const ITEMS: Item[] = [
  { id: 'a', name: 'Alpha' },
  { id: 'b', name: 'Bravo' },
  { id: 'c', name: 'Charlie' },
  { id: 'd', name: 'Delta' },
];

// The DOM order inside a row is the one the list renders: checkbox, name link,
// another cell's link, the inline action, the row menu.
function Harness({
  initial = ITEMS,
  controlled,
  onAction = vi.fn(),
  openOnEnter,
  onOpen = vi.fn(),
  nameless = [],
  extraCell,
}: {
  initial?: Item[];
  controlled?: Item[];
  onAction?: (id: string) => void;
  openOnEnter?: boolean;
  onOpen?: (id: string) => void;
  /** Rows whose name cell has no link (the list's network and manual rows). */
  nameless?: string[];
  /** A further cell's content, after the row menu's cell. */
  extraCell?: (id: string) => ReactNode;
}) {
  const [own, setItems] = useState(initial);
  const items = controlled ?? own;
  const roving = useRovingRows({ rowKeys: items.map((item) => item.id), openOnEnter });
  return (
    <>
      <button type="button" data-testid="before">before</button>
      <table>
        <tbody ref={roving.tbodyRef} onKeyDown={roving.onBodyKeyDown} onFocus={roving.onBodyFocus}>
          {items.map((item, index) => (
            <tr key={item.id} data-row-index={index} data-testid={`row-${item.id}`}>
              <td>
                <input type="checkbox" aria-label={`Select ${item.name}`} data-testid={`check-${item.id}`} />
              </td>
              <td data-name-cell>
                {nameless.includes(item.id) ? (
                  <span>{item.name}</span>
                ) : (
                  <a
                    href={`#${item.id}`}
                    data-testid={`name-${item.id}`}
                    onClick={(event) => {
                      event.preventDefault();
                      onOpen(item.id);
                    }}
                  >
                    {item.name}
                  </a>
                )}
              </td>
              <td>
                <a href={`#owner-${item.id}`} data-testid={`owner-${item.id}`}>
                  Owner
                </a>
              </td>
              <td>
                <button type="button" data-testid={`inline-${item.id}`} onClick={() => setItems((all) => all.filter((x) => x.id !== item.id))}>
                  Remove
                </button>
                <ActionMenu
                  label={`Actions for ${item.name}`}
                  testId={`menu-${item.id}`}
                  items={[{ id: 'act', label: 'Act', testId: `act-${item.id}`, onSelect: () => onAction(item.id) }]}
                />
              </td>
              {extraCell && <td>{extraCell(item.id)}</td>}
            </tr>
          ))}
        </tbody>
      </table>
      <button type="button" data-testid="after">after</button>
    </>
  );
}

const controlsOf = (id: string) => [`check-${id}`, `name-${id}`, `owner-${id}`, `inline-${id}`, `menu-${id}`].map((testId) => screen.getByTestId(testId));

describe('useRovingRows', () => {
  it('only the active row’s controls are tab stops', () => {
    render(<Harness />);
    for (const el of controlsOf('a')) expect(el).toHaveAttribute('tabindex', '0');
    for (const id of ['b', 'c', 'd']) for (const el of controlsOf(id)) expect(el).toHaveAttribute('tabindex', '-1');
  });

  it('Tab walks checkbox, name link, other cells, inline action, menu, then leaves the table', async () => {
    const user = userEvent.setup();
    render(<Harness />);
    screen.getByTestId('before').focus();
    const order = ['check-a', 'name-a', 'owner-a', 'inline-a', 'menu-a', 'after'];
    for (const testId of order) {
      await user.tab();
      expect(screen.getByTestId(testId)).toHaveFocus();
    }
  });

  it('Down and Up move the active row and focus its name link', () => {
    render(<Harness />);
    screen.getByTestId('name-a').focus();
    fireEvent.keyDown(screen.getByTestId('name-a'), { key: 'ArrowDown' });
    expect(screen.getByTestId('name-b')).toHaveFocus();
    for (const el of controlsOf('b')) expect(el).toHaveAttribute('tabindex', '0');
    for (const el of controlsOf('a')) expect(el).toHaveAttribute('tabindex', '-1');
    fireEvent.keyDown(screen.getByTestId('name-b'), { key: 'ArrowUp' });
    expect(screen.getByTestId('name-a')).toHaveFocus();
    // No wrap at the ends.
    fireEvent.keyDown(screen.getByTestId('name-a'), { key: 'ArrowUp' });
    expect(screen.getByTestId('name-a')).toHaveFocus();
  });

  it('Home and End go to the first and last row, from any control in a row', () => {
    render(<Harness />);
    screen.getByTestId('check-b').focus();
    fireEvent.keyDown(screen.getByTestId('check-b'), { key: 'End' });
    expect(screen.getByTestId('name-d')).toHaveFocus();
    fireEvent.keyDown(screen.getByTestId('name-d'), { key: 'Home' });
    expect(screen.getByTestId('name-a')).toHaveFocus();
  });

  it('focusing a control in another row (click, Shift+Tab) makes that row active', () => {
    render(<Harness />);
    act(() => screen.getByTestId('owner-c').focus());
    expect(screen.getByTestId('name-c')).toHaveAttribute('tabindex', '0');
    expect(screen.getByTestId('name-a')).toHaveAttribute('tabindex', '-1');
  });

  it('after a row action focus returns to that row’s menu trigger', async () => {
    const onAction = vi.fn();
    const user = userEvent.setup();
    render(<Harness onAction={onAction} />);
    await user.click(screen.getByTestId('menu-c'));
    await user.click(screen.getByTestId('act-c'));
    expect(onAction).toHaveBeenCalledWith('c');
    expect(screen.getByTestId('menu-c')).toHaveFocus();
    expect(screen.getByTestId('name-c')).toHaveAttribute('tabindex', '0');
  });

  it('a removed row moves focus to the next row', async () => {
    const user = userEvent.setup();
    render(<Harness />);
    await user.click(screen.getByTestId('inline-b'));
    expect(screen.queryByTestId('row-b')).toBeNull();
    expect(screen.getByTestId('name-c')).toHaveFocus();
    expect(within(screen.getByTestId('row-c')).getByTestId('menu-c')).toHaveAttribute('tabindex', '0');
  });

  it('removing the last row moves focus to the new last row', async () => {
    const user = userEvent.setup();
    render(<Harness />);
    act(() => screen.getByTestId('name-d').focus());
    await user.click(screen.getByTestId('inline-d'));
    expect(screen.getByTestId('name-c')).toHaveFocus();
  });

  it('a row removed behind an open dialog does not take focus out of the dialog', () => {
    const dialog = <div role="dialog" aria-modal="true" />;
    const { rerender } = render(<>{dialog}<Harness controlled={ITEMS} /></>);
    screen.getByTestId('name-b').focus();
    // The pressed button of the dialog went, and focus with it; the dialog itself gives it a new place.
    screen.getByTestId('name-b').blur();
    rerender(<>{dialog}<Harness controlled={ITEMS.filter(({ id }) => id !== 'b')} /></>);
    expect(document.body).toHaveFocus();
  });

  it('keeps the active row in range when the page shrinks', () => {
    const { rerender } = render(<Harness controlled={ITEMS} />);
    act(() => screen.getByTestId('name-d').focus());
    act(() => screen.getByTestId('before').focus());
    rerender(<Harness controlled={ITEMS.slice(0, 2)} />);
    expect(screen.getByTestId('name-b')).toHaveAttribute('tabindex', '0');
    expect(screen.getByTestId('name-a')).toHaveAttribute('tabindex', '-1');
    expect(screen.getByTestId('before')).toHaveFocus();
  });

  describe('Enter opens the row (openOnEnter)', () => {
    it('Enter on the row checkbox opens the row through its name link', () => {
      const onOpen = vi.fn();
      render(<Harness openOnEnter onOpen={onOpen} />);
      const box = screen.getByTestId('check-b');
      box.focus();
      fireEvent.keyDown(box, { key: 'Enter' });
      expect(onOpen).toHaveBeenCalledTimes(1);
      expect(onOpen).toHaveBeenCalledWith('b');
    });

    it('Space keeps toggling the checkbox and does not open the row', async () => {
      const onOpen = vi.fn();
      const user = userEvent.setup();
      render(<Harness openOnEnter onOpen={onOpen} />);
      const box = screen.getByTestId('check-a') as HTMLInputElement;
      box.focus();
      await user.keyboard(' ');
      expect(box.checked).toBe(true);
      expect(onOpen).not.toHaveBeenCalled();
    });

    it('Enter on an inner control is that control’s: another cell’s link, the inline action, the row menu', () => {
      const onOpen = vi.fn();
      render(<Harness openOnEnter onOpen={onOpen} />);
      for (const testId of ['owner-c', 'inline-c', 'menu-c']) {
        fireEvent.keyDown(screen.getByTestId(testId), { key: 'Enter' });
      }
      expect(onOpen).not.toHaveBeenCalled();
    });

    it('Enter on the name link is left to the link (it opens once, not twice)', async () => {
      const onOpen = vi.fn();
      const user = userEvent.setup();
      render(<Harness openOnEnter onOpen={onOpen} />);
      screen.getByTestId('name-a').focus();
      await user.keyboard('{Enter}');
      expect(onOpen).toHaveBeenCalledTimes(1);
    });

    it('a held Enter (key repeat) does not open the row again', () => {
      const onOpen = vi.fn();
      render(<Harness openOnEnter onOpen={onOpen} />);
      const box = screen.getByTestId('check-a');
      fireEvent.keyDown(box, { key: 'Enter' });
      fireEvent.keyDown(box, { key: 'Enter', repeat: true });
      fireEvent.keyDown(box, { key: 'Enter', repeat: true });
      expect(onOpen).toHaveBeenCalledTimes(1);
    });

    it('Enter on a role widget or a disclosure is the control’s', () => {
      const onOpen = vi.fn();
      render(
        <Harness
          openOnEnter
          onOpen={onOpen}
          extraCell={(id) => (
            <>
              <span role="menuitem" tabIndex={0} data-testid={`item-${id}`}>Item</span>
              <details>
                <summary data-testid={`more-${id}`}>More</summary>
              </details>
            </>
          )}
        />,
      );
      fireEvent.keyDown(screen.getByTestId('item-a'), { key: 'Enter' });
      fireEvent.keyDown(screen.getByTestId('more-a'), { key: 'Enter' });
      expect(onOpen).not.toHaveBeenCalled();
    });

    it('an inner control that handled Enter itself keeps it', () => {
      const onOpen = vi.fn();
      render(
        <Harness
          openOnEnter
          onOpen={onOpen}
          extraCell={(id) => (
            <>
              <span
                tabIndex={0}
                data-testid={`own-${id}`}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') event.preventDefault();
                }}
              >
                Own
              </span>
              <span tabIndex={0} data-testid={`plain-${id}`}>Plain</span>
            </>
          )}
        />,
      );
      fireEvent.keyDown(screen.getByTestId('own-a'), { key: 'Enter' });
      expect(onOpen).not.toHaveBeenCalled();
      // A focusable with no Enter of its own opens the row.
      fireEvent.keyDown(screen.getByTestId('plain-a'), { key: 'Enter' });
      expect(onOpen).toHaveBeenCalledWith('a');
    });

    it('a modified Enter (new tab, new window) does not open the row', () => {
      const onOpen = vi.fn();
      render(<Harness openOnEnter onOpen={onOpen} />);
      const box = screen.getByTestId('check-a');
      for (const mod of [{ ctrlKey: true }, { metaKey: true }, { shiftKey: true }, { altKey: true }]) {
        fireEvent.keyDown(box, { key: 'Enter', ...mod });
      }
      expect(onOpen).not.toHaveBeenCalled();
    });

    it('a row with no name link opens nothing', () => {
      const onOpen = vi.fn();
      render(<Harness openOnEnter onOpen={onOpen} nameless={['b']} />);
      const box = screen.getByTestId('check-b');
      const event = fireEvent.keyDown(box, { key: 'Enter' });
      expect(onOpen).not.toHaveBeenCalled();
      // Not handled, so not cancelled.
      expect(event).toBe(true);
    });

    it('without openOnEnter, Enter on the checkbox does nothing (lists that do not opt in)', () => {
      const onOpen = vi.fn();
      render(<Harness onOpen={onOpen} />);
      fireEvent.keyDown(screen.getByTestId('check-a'), { key: 'Enter' });
      expect(onOpen).not.toHaveBeenCalled();
    });
  });
});
