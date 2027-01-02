import { act, fireEvent, screen } from '@testing-library/react';
import type { FilterConditionGroup } from '@breeze/shared';
import { encodeListFilter } from '../shared/list/useListHashState';

/** The keys of a list address with these conditions, one value each. `prefix` is `threats.` on the tab. */
export function threatFilterKeys(values: Record<string, string>, prefix = ''): string {
  const filter: FilterConditionGroup = {
    operator: 'AND',
    conditions: Object.entries(values).map(([field, value]) => ({ field, operator: 'equals', value })),
  };
  return `${prefix}filters=${encodeListFilter(filter)}`;
}

/** Follows a link on the page that is open. */
export function follow(hash: string): void {
  act(() => {
    window.location.hash = hash;
    window.dispatchEvent(new HashChangeEvent('hashchange'));
  });
}

/** Presses a one-click filter of the bar. */
export const pressFilter = (id: 'active' | 'quarantined' | 'critical' | 'high'): void => {
  fireEvent.click(screen.getByTestId(`threats-filter-quick-${id}`));
};

/** Types into the search box and leaves it, which sends the text. */
export function searchThreats(text: string): void {
  const box = screen.getByTestId('threats-filter-search');
  fireEvent.change(box, { target: { value: text } });
  fireEvent.blur(box);
}
