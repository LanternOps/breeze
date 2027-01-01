import { fireEvent, screen, within } from '@testing-library/react';

/** The table row of a PSA list that holds this text. The same row is also a card for a phone. */
export async function psaRow(text: string): Promise<HTMLElement> {
  const cells = await screen.findAllByText(text);
  const row = cells.map((cell) => cell.closest('tr')).find((tr) => tr !== null);
  if (!row) throw new Error(`no table row holds "${text}"`);
  return row;
}

/** An action of the row, as a button of the row or in its menu, which this opens. Null when the row does not offer it. */
export function psaRowAction(row: HTMLElement, name: string): HTMLElement | null {
  const button = within(row).queryByRole('button', { name });
  if (button) return button;
  const menu = within(row).queryByRole('button', { name: /^Actions for / });
  if (!menu) return null;
  if (menu.getAttribute('aria-expanded') !== 'true') fireEvent.click(menu);
  return screen.queryByRole('menuitem', { name: new RegExp(`^${name}`) });
}

/** Whether the action can be used now. */
export const isOff = (control: HTMLElement | null) =>
  control !== null && ((control as HTMLButtonElement).disabled || control.getAttribute('aria-disabled') === 'true');

/** The Edit button of the n-th connection. */
export async function psaEdit(n = 0): Promise<HTMLElement> {
  const table = await screen.findByTestId('psa-connections-table');
  return within(table).getAllByRole('button', { name: 'Edit' })[n]!;
}

/** What a sign-in of this scope leaves in the auth store; the page reads the scope from the token. */
export const tokensOf = (scope: 'partner' | 'organization' | 'system') => ({
  accessToken: `x.${btoa(JSON.stringify({ scope, partnerId: scope === 'partner' ? 'p-1' : null, orgId: scope === 'organization' ? 'o-1' : null }))}.x`,
  expiresInSeconds: 900,
});
