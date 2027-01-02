import { act, fireEvent, screen, within } from '@testing-library/react';

/** The button that opens the menu of a webhook's row in the table. */
export const rowMenuButton = (id: string): HTMLElement =>
  within(screen.getByTestId(`webhooks-table-row-${id}`)).getByTestId(`webhooks-menu-${id}`);

/** Edits or deletes a webhook from its row, as a person does: open the menu, then choose. */
export async function chooseInRow(action: 'edit' | 'delete', id = 'wh-1'): Promise<void> {
  const button = rowMenuButton(id);
  button.focus();
  fireEvent.click(button);
  // The list runs an action after the event, so what it opens is there once `act` ends.
  await act(async () => { fireEvent.click(screen.getByTestId(`webhooks-action-${action}-${id}`)); });
}
