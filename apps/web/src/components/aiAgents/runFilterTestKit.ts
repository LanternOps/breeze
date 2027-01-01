import { fireEvent, screen, within } from '@testing-library/react';
import { parseListHash } from '../shared/list/useListHashState';
import { RUNS_LEGACY_KEYS } from './runFilterQuery';

// Test support: how a person uses the runs page's filter bar, and what its address holds.

/** The chip of a filter that is set, null for none. */
export const chip = (field: string): HTMLElement | null => screen.queryByTestId(`runs-filter-chip-${field}`);

/** Add filter → the field → the choice → Apply. */
export function addFilter(field: string, value: string): void {
  fireEvent.click(screen.getByTestId('runs-filter-add'));
  fireEvent.click(screen.getByTestId(`runs-filter-field-${field}`));
  choose(field, value);
}

/** Opens the chip of a filter that is set and chooses another value. */
export function editFilter(field: string, value: string): void {
  fireEvent.click(chip(field)!);
  choose(field, value);
}

function choose(field: string, value: string): void {
  // A field with fixed values starts with the first of them, its editor closed.
  if (!screen.queryByTestId(`runs-filter-chip-${field}-editor`)) fireEvent.click(chip(field)!);
  const selects = within(screen.getByTestId(`runs-filter-chip-${field}-editor`)).getAllByRole('combobox');
  fireEvent.change(selects.at(-1)!, { target: { value } });
  fireEvent.click(screen.getByTestId(`runs-filter-chip-${field}-apply`));
}

/** The filter of the address, by field. */
export function inAddress(): Record<string, unknown> {
  const { filter } = parseListHash(window.location.hash, { legacyKeys: RUNS_LEGACY_KEYS });
  return Object.fromEntries((filter?.conditions ?? []).flatMap((c) => ('field' in c ? [[c.field, c.value]] : [])));
}
