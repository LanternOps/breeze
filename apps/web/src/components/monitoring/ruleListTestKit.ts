import { screen, within } from '@testing-library/react';

/** The table row of a rule. The same row is also a card for a phone, which is left out here. */
export async function ruleRow(name: string): Promise<HTMLElement> {
  const found = await screen.findAllByText(name);
  const row = found.map((element) => element.closest('tr')).find((tr) => tr !== null);
  if (!row) throw new Error(`no table row holds "${name}"`);
  return row;
}
export const listsRule = (name: string): boolean => screen.queryAllByText(name).some((element) => element.closest('tr') !== null);
export const ruleSwitch = (row: HTMLElement): HTMLElement | null => within(row).queryByRole('switch');
export const convertButton = (row: HTMLElement): HTMLElement | null => within(row).queryByRole('button', { name: /^Convert / });

/** What the auth store holds for a person with these rights on alerts. */
export const alertsPerson = (actions: readonly string[] = ['read', 'write'], canManagePartnerWide = true) => ({
  user: { id: 'u1', canManagePartnerWide, permissions: actions.map((action) => ({ resource: 'alerts', action })) } as never,
  preferencesUnread: false,
});
