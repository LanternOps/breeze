import { fireEvent, screen, within } from '@testing-library/react';

/** The table row of an admin list that holds this text. The same row may also be a card for a phone. */
export async function adminRow(text: string): Promise<HTMLElement> {
  const cells = await screen.findAllByText(text);
  const row = cells.map((cell) => cell.closest('tr')).find((tr) => tr !== null);
  if (!row) throw new Error(`no table row holds "${text}"`);
  return row;
}

/** An action of the row, as a button of the row or in its menu, which this opens. Null when the row does not offer it. */
export function adminRowAction(row: HTMLElement, name: string): HTMLElement | null {
  const button = within(row).queryByRole('button', { name: new RegExp(`^${name}`) });
  if (button) return button;
  const menu = within(row).queryByRole('button', { name: /^Actions for / });
  if (!menu) return null;
  if (menu.getAttribute('aria-expanded') !== 'true') fireEvent.click(menu);
  return screen.queryByRole('menuitem', { name: new RegExp(`^${name}`) });
}

/** Whether the action can not be used now. */
export const isOff = (control: HTMLElement | null) =>
  control !== null && ((control as HTMLButtonElement).disabled || control.getAttribute('aria-disabled') === 'true');

/** The names of the columns of the table on the page, without a column of actions. */
export const columnNames = () => within(screen.getAllByRole('table')[0]!).getAllByRole('columnheader')
  // Without what only a screen reader gets, such as why the column cannot be sorted.
  .map((head) => {
    const seen = head.cloneNode(true) as HTMLElement;
    seen.querySelectorAll('.sr-only').forEach((part) => part.remove());
    return seen.textContent?.trim() ?? '';
  })
  .filter((name) => name !== '' && !/^actions?$/i.test(name));
