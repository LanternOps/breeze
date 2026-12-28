/** The keys on the trigger itself. */
import { fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { KeyboardEvent } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { ActionMenu } from './ActionMenu';

const menu = (
  <ActionMenu label="More" testId="more" items={[{ id: 'a', label: 'Archive', onSelect: vi.fn() }, { id: 'b', label: 'Merge', onSelect: vi.fn() }]} />
);
const trigger = () => screen.getByTestId('more');
const first = () => screen.getByRole('menuitem', { name: 'Archive' });

describe('ActionMenu: keys on the trigger', () => {
  it.each(['{ArrowDown}', '{Enter}'])('%s opens the menu with focus on its first item, and Escape gives it back', async (key) => {
    const user = userEvent.setup();
    render(menu);
    trigger().focus();
    await user.keyboard(key);
    expect(first()).toHaveFocus();
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('menu')).toBeNull();
    expect(trigger()).toHaveFocus();
  });

  it('ArrowDown on the trigger of an open menu goes to the first item', async () => {
    const user = userEvent.setup();
    render(menu);
    await user.click(trigger());
    trigger().focus();
    await user.keyboard('{ArrowDown}');
    expect(first()).toHaveFocus();
  });

  it('Escape on the trigger closes an open menu and nothing around it; on a closed one it is not taken', async () => {
    const user = userEvent.setup();
    const around = vi.fn();
    render(<div onKeyDown={around}>{menu}</div>);
    await user.click(trigger());
    trigger().focus();
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('menu')).toBeNull();
    expect(trigger()).toHaveFocus();
    expect(around).not.toHaveBeenCalled();
    await user.keyboard('{Escape}');
    expect(around).toHaveBeenCalledTimes(1);
  });

  it('ArrowDown with a modifier is not taken', () => {
    render(menu);
    fireEvent.keyDown(trigger(), { key: 'ArrowDown', altKey: true });
    expect(screen.queryByRole('menu')).toBeNull();
  });
});

describe('ActionMenu: where the key already means something', () => {
  it('a page that opens the menu itself on ArrowDown, by a click on the trigger, still ends with it open', () => {
    const own = (event: KeyboardEvent) => {
      const button = (event.target as HTMLElement).closest('button');
      if (event.key === 'ArrowDown' && button?.getAttribute('aria-expanded') === 'false') button.click();
    };
    render(<div onKeyDown={own}>{menu}</div>);
    trigger().focus();
    fireEvent.keyDown(trigger(), { key: 'ArrowDown' });
    expect(first()).toHaveFocus();
  });

  it('in a list row ArrowDown still moves between the rows', () => {
    const rows = vi.fn();
    render(
      <table>
        <tbody onKeyDown={rows}>
          <tr data-row-index={0}><td>{menu}</td></tr>
        </tbody>
      </table>,
    );
    trigger().focus();
    fireEvent.keyDown(trigger(), { key: 'ArrowDown' });
    expect(screen.queryByRole('menu')).toBeNull();
    expect(rows).toHaveBeenCalledTimes(1);
  });
});
