// Finds what a row offers, whether it stands in the row or in the row's menu.
import { fireEvent, screen, within } from '@testing-library/react';

/** An action of a row, as a button or link in it or as an item of its menu (which it opens); null when it is not offered. */
export function actionIn(row: HTMLElement, name: string): HTMLElement | null {
  const says = (el: HTMLElement) =>
    [el.title, el.getAttribute('aria-label'), el.textContent?.trim()].includes(name)
    // The label of a menu item stands beside the reason why it is off.
    || [...el.childNodes, ...el.querySelectorAll('span')].some((part) => part.textContent?.trim() === name);
  const inline = [...row.querySelectorAll<HTMLElement>('button, a')].find(says);
  if (inline) return inline;
  if (!screen.queryByRole('menu')) {
    const trigger = within(row).queryByRole('button', { name: /^Actions for / });
    if (!trigger) return null;
    fireEvent.click(trigger);
  }
  return screen.queryAllByRole('menuitem').find(says) ?? null;
}

/** Which of the named actions the row offers; its menu is closed again. */
export function offered(row: HTMLElement, names: readonly string[]): string[] {
  const found = names.filter((name) => actionIn(row, name));
  const menu = screen.queryByRole('menu');
  if (menu) fireEvent.keyDown(menu, { key: 'Escape' });
  return found;
}

/** The rows of the list as the table draws them. */
export const tableRows = (): HTMLElement[] => [...screen.getByTestId('responsive-table-desktop').querySelectorAll<HTMLElement>('tbody tr')];

/** The action of the first row, or of the first one that says `text`; it throws when there is none. */
export function rowAction(name: string, text = ''): HTMLElement {
  const row = tableRows().find((tr) => tr.textContent?.includes(text));
  const found = row && actionIn(row, name);
  if (!found) throw new Error(`No row${text && ` with "${text}"`} offers "${name}"`);
  return found;
}
