import { fireEvent, waitFor } from '@testing-library/react';

/** What an InlineEntityPicker shows as chosen. */
export const pickedEntity = (trigger: HTMLElement) => trigger.querySelector('span')?.textContent;

const rows = (trigger: HTMLElement) => [...trigger.closest('.relative')!.querySelectorAll<HTMLButtonElement>('[data-picker-row]')];
const nameOf = (row: HTMLElement) => row.querySelector('div div')?.textContent ?? '';

/**
 * The names an open or closed InlineEntityPicker offers; it is closed after.
 * Not for a `waitFor`: the clicks change the page, and that asks again at once.
 */
export function entityChoices(trigger: HTMLElement): string[] {
  if (trigger.getAttribute('aria-expanded') !== 'true') fireEvent.click(trigger);
  const names = rows(trigger).map(nameOf);
  fireEvent.click(trigger);
  return names;
}

/** Opens an InlineEntityPicker, waits for the entry with this name, and chooses it. */
export async function pickEntity(trigger: HTMLElement, name: string) {
  fireEvent.click(trigger);
  const row = await waitFor(() => {
    const found = rows(trigger).find((candidate) => nameOf(candidate) === name);
    if (!found) throw new Error(`"${name}" is not offered`);
    return found;
  });
  fireEvent.click(row);
}

/** Opens an InlineEntityPicker and waits until it offers exactly these names. */
export async function expectEntityChoices(trigger: HTMLElement, names: string[]) {
  fireEvent.click(trigger);
  await waitFor(() => {
    const offered = rows(trigger).map(nameOf);
    if (offered.join('\n') !== names.join('\n')) throw new Error(`offered: ${offered.join(', ')}`);
  });
  fireEvent.click(trigger);
}
