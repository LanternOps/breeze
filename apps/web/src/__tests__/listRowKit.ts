import { fireEvent, screen, within } from '@testing-library/react';

/** The table row that holds this text. The shared list draws the same row as a card for a phone as well. */
export async function tableRow(text: string | RegExp): Promise<HTMLElement> {
  const cells = await screen.findAllByText(text);
  const row = cells.map((cell) => cell.closest('tr')).find((tr) => tr !== null);
  if (!row) throw new Error(`no table row holds "${String(text)}"`);
  return row;
}

function openMenu(row: HTMLElement): HTMLElement | null {
  const trigger = within(row).queryByRole('button', { name: /^Actions for / });
  if (!trigger) return null;
  if (trigger.getAttribute('aria-expanded') !== 'true') fireEvent.click(trigger);
  return screen.getByRole('menu');
}

/** What a person can do with the row: its buttons, then the entries of its menu. A name that opens the row (`…-name-<id>`) is not one of them. */
export function rowOffers(row: HTMLElement): string[] {
  const buttons = within(row).queryAllByRole('button')
    .filter((button) => !/^Actions for /.test(button.getAttribute('aria-label') ?? '') && !button.dataset.testid?.includes('-name-'))
    .map((button) => button.textContent?.trim() ?? '');
  const menu = openMenu(row);
  if (!menu) return buttons;
  const items = within(menu).getAllByRole('menuitem').map((item) => item.textContent?.trim() ?? '');
  fireEvent.keyDown(menu, { key: 'Escape' });
  return [...buttons, ...items];
}

/** An action of the row by the word on it, as a button or as an entry of its menu, which this opens. */
export function rowAction(row: HTMLElement, label: string): HTMLElement {
  const button = within(row).queryAllByRole('button').find((b) => b.textContent?.trim() === label);
  if (button) return button;
  const menu = openMenu(row);
  const item = menu && within(menu).getAllByRole('menuitem').find((entry) => entry.textContent?.trim() === label);
  if (!item) throw new Error(`the row does not offer "${label}"`);
  return item;
}

/** The names in the table, top to bottom, out of those given. */
export function shownNames(table: HTMLElement, names: readonly string[]): string[] {
  return within(table).getAllByRole('row').slice(1)
    .map((row) => names.find((name) => within(row).queryByText(name) !== null) ?? '?');
}
