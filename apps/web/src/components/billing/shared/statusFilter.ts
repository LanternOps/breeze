// The one choice the quote and contract lists take, and the invoice list beside its dates.
import type { FilterCondition, FilterConditionGroup, FilterFieldDefinition } from '@breeze/shared';
import { isAnyOf, isGroup } from '../../shared/filter/filterGroup';
import type { LegacyFilterKey } from '../../shared/filter/legacyFilterKeys';
import type { QuickFilter } from '../../shared/filter/types';

export const statusCondition = (value: string): FilterCondition => ({ field: 'status', operator: 'equals', value });

/** What `status=` meant in a link from before `filters`. One the list does not know narrowed nothing. */
export const legacyStatus = (statuses: readonly string[]): LegacyFilterKey => ([value]) =>
  (value !== undefined && statuses.includes(value) ? statusCondition(value) : undefined);

/** The filter with this status in place of the one it has; everything else in it stays. */
export function withStatus(filter: FilterConditionGroup | null, status: string): FilterConditionGroup {
  const rest = filter && !isAnyOf(filter) ? filter.conditions.filter((c) => isGroup(c) || c.field !== 'status') : [];
  return { operator: 'AND', conditions: [...rest, statusCondition(status)] };
}

export function statusField(statuses: readonly string[], labelOf: (status: string) => string, label: string, object: string): FilterFieldDefinition {
  return {
    key: 'status', label, category: 'billing', categoryLabel: object, type: 'enum', operators: ['equals'],
    enumValues: [...statuses], enumLabels: Object.fromEntries(statuses.map((s) => [s, labelOf(s)])),
  };
}

export const statusChips = (statuses: readonly string[], labelOf: (status: string) => string): QuickFilter[] =>
  statuses.map((value) => ({ id: value, label: labelOf(value), condition: statusCondition(value) }));
