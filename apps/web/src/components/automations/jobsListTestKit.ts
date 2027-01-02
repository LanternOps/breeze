import { fireEvent, screen, within } from '@testing-library/react';

/** The table row of a job. The same row is also a card for a phone, which is left out here. */
export async function jobRow(name: string): Promise<HTMLElement> {
  const found = await screen.findAllByText(name);
  const row = found.map((element) => element.closest('tr')).find((tr) => tr !== null);
  if (!row) throw new Error(`no table row holds "${name}"`);
  return row;
}

/** Whether the list shows the job, in its table. */
export const listsJob = (name: string): boolean => screen.queryAllByText(name).some((element) => element.closest('tr') !== null);

const WORDS = { run: /^(Run “.*” now|Starting…)$/, edit: /^Edit/, history: /^Run History/, delete: /^Delete/ } as const;
export type JobAction = keyof typeof WORDS;

export const jobMenu = (row: HTMLElement): HTMLElement | null =>
  within(row).queryByRole('button', { name: /^(More actions|Actions) for / });

/** An action of the row: its button, or its entry in the menu, which this opens. Null when the row does not offer it. */
export function jobAction(row: HTMLElement, action: JobAction): HTMLElement | null {
  const button = within(row).queryByRole('button', { name: WORDS[action] });
  if (button) return button;
  const menu = jobMenu(row);
  if (!menu) return null;
  if (menu.getAttribute('aria-expanded') !== 'true') fireEvent.click(menu);
  return within(row).queryByRole('button', { name: WORDS[action] }) ?? screen.queryByRole('menuitem', { name: WORDS[action] });
}

export const jobSwitch = (row: HTMLElement): HTMLElement | null => within(row).queryByRole('switch');

/** Whether a control is there and cannot be used now. */
export const isOff = (control: HTMLElement | null): boolean =>
  control !== null && ((control as HTMLButtonElement).disabled || control.getAttribute('aria-disabled') === 'true');

/** The tab, run history or panel that the address names; the keys of the list follow it. */
export const jobsAddress = (): string => {
  const first = window.location.hash.replace(/^#/, '').split('&')[0]!;
  return first.includes('=') ? '' : first;
};

/** What a person may do with jobs; a write needs `write`, and for a job of every organization also the whole partner. */
export const jobsPerson = (actions: readonly string[] = ['read', 'write'], canManagePartnerWide = true) => ({
  user: { id: 'u1', canManagePartnerWide, permissions: actions.map((action) => ({ resource: 'automations', action })) } as never,
  preferencesUnread: false,
});

/** Presses Run of a job and answers its question with yes. */
export async function runJob(row: HTMLElement): Promise<void> {
  fireEvent.click(jobAction(row, 'run')!);
  fireEvent.click(await screen.findByTestId('job-run-confirm'));
}
