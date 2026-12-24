import { useState } from 'react';
import type { FilterConditionGroup, FilterFieldDefinition } from '@breeze/shared';
import { unreadableValue } from '../list/listFilterCodec';
import { FilterBar } from './FilterBar';
import type { FilterBarProps, FilterBarState } from './types';

// Test support: a page that holds the bar's state, with fields of an object that is not a device.

export const FIELDS: FilterFieldDefinition[] = [
  { key: 'subject', label: 'Subject', category: 'ticket', categoryLabel: 'Ticket', type: 'string', operators: ['contains', 'startsWith', 'isEmpty'] },
  { key: 'stage', label: 'Stage', category: 'ticket', categoryLabel: 'Ticket', type: 'enum', operators: ['equals', 'in', 'notEquals'], enumValues: ['open', 'closed'], enumLabels: { open: 'Open', closed: 'Closed' } },
  { key: 'imported', label: 'Imported', category: 'ticket', categoryLabel: 'Ticket', type: 'boolean', operators: ['equals'] },
  { key: 'requester', label: 'Requester', category: 'people', categoryLabel: 'People', type: 'string', operators: ['contains'] },
];

export const and = (...conditions: FilterConditionGroup['conditions']): FilterConditionGroup => ({ operator: 'AND', conditions });
export const or = (...conditions: FilterConditionGroup['conditions']): FilterConditionGroup => ({ operator: 'OR', conditions });
export const OPEN = { field: 'stage', operator: 'equals', value: 'open' } as const;
export const CLOSED = { field: 'stage', operator: 'equals', value: 'closed' } as const;
export const PRINTER = { field: 'subject', operator: 'contains', value: 'printer' } as const;
export const IMPORTED = { field: 'imported', operator: 'equals', value: true } as const;

export interface Seen {
  filter: FilterConditionGroup | null;
  search: string;
  searches: string[];
  /** Every filter set, with the options it was set with. */
  sets: Array<[FilterConditionGroup | null, { stored?: boolean } | undefined]>;
}

export function Host({ seen, initial, ...props }: { seen: Seen; initial?: Partial<FilterBarState> } & Partial<FilterBarProps>) {
  const [filter, setFilter] = useState<FilterConditionGroup | null>(initial?.filter ?? null);
  const [search, setSearch] = useState(initial?.search ?? '');
  const [unreadable, setUnreadable] = useState(initial?.unreadable ?? false);
  const [unreadableFilter, setUnreadableFilter] = useState(initial?.unreadableFilter);
  seen.filter = filter;
  seen.search = search;
  const state: FilterBarState = {
    filter,
    setFilter: (next, opts) => {
      seen.sets.push([next, opts]);
      // As the list's URL state does: a stored filter with a part that cannot be read is held whole.
      const raw = opts?.stored ? unreadableValue(next) : null;
      setUnreadable(raw !== null);
      setUnreadableFilter(raw ?? undefined);
      setFilter(raw === null ? next : null);
    },
    search,
    setSearch: (next) => {
      seen.searches.push(next);
      setSearch(next);
    },
    clearFilters: () => {
      setUnreadable(false);
      setUnreadableFilter(undefined);
      setFilter(null);
      setSearch('');
    },
    unreadable,
    unreadableFilter,
  };
  return <FilterBar fields={FIELDS} search={{ scope: 'Search tickets by subject' }} testId="bar" {...props} state={state} />;
}

export const newSeen = (): Seen => ({ filter: null, search: '', searches: [], sets: [] });
