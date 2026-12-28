// The ticket queue's filter bar as a person works it, for the page's tests.
import type { FilterCondition } from '@breeze/shared';
import { fireEvent, screen } from '@testing-library/react';
import { encodeListFilter } from '../shared/list/listFilterCodec';

const part = (name: string) => `tickets-filter-bar-${name}`;

/** One-click filters. */
export const quick = (id: 'unreadReplies' | 'waitingForTechnician' | 'wantsPerson' | 'imported') => screen.getByTestId(part(`quick-${id}`));

/** Adds a condition. A field with fixed values takes its first one at once; one with names opens its editor. */
export function addFilter(field: string): void {
  fireEvent.click(screen.getByTestId(part('add')));
  fireEvent.click(screen.getByTestId(part(`field-${field}`)));
}

/** Edits the condition on `field` and applies it. */
export function chooseInChip(field: string, value: string): void {
  if (!screen.queryByTestId(part(`chip-${field}-editor`))) fireEvent.click(screen.getByTestId(part(`chip-${field}`)));
  const select = screen.queryByTestId(`tickets-filter-${field}`) ?? screen.getByTestId('value-enum-select');
  fireEvent.change(select, { target: { value } });
  fireEvent.click(screen.getByTestId(part(`chip-${field}-apply`)));
}

export function filterBy(field: string, value: string): void {
  addFilter(field);
  chooseInChip(field, value);
}

export const chip = (field: string) => screen.queryByTestId(part(`chip-${field}`));
export const removeChip = (field: string) => fireEvent.click(screen.getByTestId(part(`chip-${field}-remove`)));
export const clearFilterBar = () => fireEvent.click(screen.getByTestId(part('clear')));

/** `filters=…` for conditions joined with AND, as the page writes it. */
export const filtersParam = (conditions: Record<string, string | boolean | string[]>): string =>
  `filters=${encodeListFilter({
    operator: 'AND',
    conditions: Object.entries(conditions).map(([field, value]) => ({ field, operator: Array.isArray(value) ? 'in' : 'equals', value }) as FilterCondition),
  })}`;
