import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';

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

const VARIABLES = 'tenant-variables';
/** The row of a variable in the table, by its key. */
export function variableRow(key: string, scope: ParentNode = document): HTMLElement | null {
  return scope.querySelector(`[data-testid="tenant-variable-key-${key}"]`)?.closest('tr') ?? null;
}

/** Edit or Delete of a variable, whose menu this opens; null when its row does not offer it. */
export function variableAction(action: 'edit' | 'delete', key: string, scope: ParentNode = document): HTMLElement | null {
  const row = variableRow(key, scope);
  if (!row) throw new Error(`no variable ${key} on screen`);
  const id = row.getAttribute('data-testid')!.slice(`${VARIABLES}-table-row-`.length);
  if (action === 'edit') return within(row).queryByTestId(`${VARIABLES}-inline-edit-${id}`);
  const trigger = within(row).queryByTestId(`${VARIABLES}-menu-${id}`);
  if (trigger && trigger.getAttribute('aria-expanded') !== 'true') fireEvent.click(trigger);
  return screen.queryByTestId(`${VARIABLES}-action-delete-${id}`);
}

/** Presses it once its row is there, and waits until what it opens is open. */
export async function pressVariable(action: 'edit' | 'delete', key: string, scope: ParentNode = document): Promise<void> {
  fireEvent.click(await waitFor(() => {
    const found = variableAction(action, key, scope);
    if (!found) throw new Error(`${key} does not offer ${action}`);
    return found;
  }));
  await act(async () => {});
}
