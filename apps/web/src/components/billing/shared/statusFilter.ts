// The one choice the quote and contract lists take, and the invoice list beside its dates.
import type { FilterCondition, FilterConditionGroup, FilterFieldDefinition } from '@breeze/shared';
import { isGroup } from '../../shared/filter/filterGroup';
import type { FilterSupports, QuickFilter } from '../../shared/filter/types';
import type { LegacyFilterKey } from '../../shared/filter/legacyFilterKeys';

export const statusCondition = (value: string): FilterCondition => ({ field: 'status', operator: 'equals', value });

/** What `status=` meant in a link from before `filters`. One the list does not know narrowed nothing. */
export const legacyStatus = (statuses: readonly string[]): LegacyFilterKey => ([value, ...more]) =>
  (value !== undefined && more.length === 0 && statuses.includes(value) ? statusCondition(value) : undefined);

/** For a list whose endpoint takes one status and nothing else. `reason` is translated. */
export const oneStatusOnly = (statuses: readonly string[], reason: string): FilterSupports => (filter) => {
  const unsupported = filter.conditions.flatMap((c, index) => (
    index === 0 && !isGroup(c) && c.field === 'status' && c.operator === 'equals' && statuses.includes(String(c.value)) ? [] : [{ path: [index], reason }]
  ));
  return unsupported.length === 0 ? { ok: true } : { ok: false, unsupported };
};

/** The status of a filter that `oneStatusOnly` takes. */
export function statusOf(filter: FilterConditionGroup | null): string | undefined {
  const only = filter?.conditions[0];
  return only && !isGroup(only) && only.field === 'status' ? String(only.value) : undefined;
}

/** A figure opens the rows it counts: this status alone, in place of every other condition and the search. */
export const statusAlone = (status: string): { filter: FilterConditionGroup; search: string } => ({
  filter: { operator: 'AND', conditions: [statusCondition(status)] }, search: '',
});

/** Does the list show exactly the rows of the figure with this status? */
export const showsStatusAlone = ({ filter, search, held }: { filter: FilterConditionGroup | null; search: string; held: boolean }, status: string): boolean =>
  !held && search === '' && filter?.conditions.length === 1 && statusOf(filter) === status;

export function statusField(statuses: readonly string[], labelOf: (status: string) => string, label: string, object: string): FilterFieldDefinition {
  return {
    key: 'status', label, category: 'billing', categoryLabel: object, type: 'enum', operators: ['equals'],
    enumValues: [...statuses], enumLabels: Object.fromEntries(statuses.map((s) => [s, labelOf(s)])),
  };
}

export const statusChips = (statuses: readonly string[], labelOf: (status: string) => string): QuickFilter[] =>
  statuses.map((value) => ({ id: value, label: labelOf(value), condition: statusCondition(value) }));
