import { fireEvent, screen, within } from '@testing-library/react';

/** What the table shows of a list of these pages. Every row is also a card for a phone. */
export const inTable = (testId: string) => within(screen.getByTestId(`${testId}-table`));

/** The ids of the rows on screen, in order; none while the list shows a state instead. */
export function shownIds(testId: string): string[] {
  const table = screen.queryByTestId(`${testId}-table`);
  const prefix = `${testId}-table-row-`;
  return table ? [...table.querySelectorAll(`[data-testid^="${prefix}"]`)].map((row) => row.getAttribute('data-testid')!.slice(prefix.length)) : [];
}

/** Opens the menu of a row, if it has one. */
export function openMenu(testId: string): void {
  const trigger = screen.queryAllByTestId(testId)[0];
  if (trigger && trigger.getAttribute('aria-expanded') !== 'true') fireEvent.click(trigger);
}

/** An item of an open or closed row menu; null when the row does not offer it. */
export function menuItem(menuTestId: string, itemTestId: string): HTMLElement | null {
  openMenu(menuTestId);
  return screen.queryByTestId(itemTestId);
}
