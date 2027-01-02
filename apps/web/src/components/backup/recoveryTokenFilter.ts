// What the list of recovery tokens can be filtered by. The list applies the
// filter itself, to the tokens that are loaded.
import type { TFunction } from 'i18next';
import type { FilterCondition, FilterFieldDefinition } from '@breeze/shared';
import type { FilterSupports, QuickFilter } from '../shared/filter/types';
import type { ListQueryState } from '../shared/list/types';
import { restoreTypeLabel, TOKEN_RESTORE_TYPES, TOKEN_STATUSES, tokenStatusLabel } from './recoveryTokens';
import { asksForKnownValues, meetsValueFilter, valueFilterSupports } from './valueFilter';

type T = TFunction<'backup'>;

const labelled = (values: readonly string[], label: (value: string) => string) => ({
  enumValues: [...values],
  enumLabels: Object.fromEntries(values.map((value) => [value, label(value)])),
});

export function recoveryTokenFilterFields(t: T): FilterFieldDefinition[] {
  const own = { category: 'recoveryToken', categoryLabel: t('backup:recoveryBootstrapTab.object'), type: 'enum' as const, operators: ['equals' as const, 'in' as const] };
  return [
    { ...own, key: 'status', label: t('backup:recoveryBootstrapTab.status'), ...labelled(TOKEN_STATUSES, tokenStatusLabel) },
    { ...own, key: 'type', label: t('backup:recoveryBootstrapTab.restoreType'), ...labelled(TOKEN_RESTORE_TYPES, restoreTypeLabel) },
  ];
}

export const recoveryTokenQuickFilters = (): QuickFilter[] => (['active', 'authenticated'] as const).map((value) => ({
  id: value, label: tokenStatusLabel(value), condition: { field: 'status', operator: 'equals', value },
}));

const KNOWN: Record<string, readonly unknown[]> = { status: TOKEN_STATUSES, type: TOKEN_RESTORE_TYPES };
const isApplicable = (condition: FilterCondition): boolean =>
  asksForKnownValues(condition, (value) => KNOWN[condition.field]?.includes(value) ?? false);

export const recoveryTokenFilterSupports = (reason: string): FilterSupports => valueFilterSupports(isApplicable, reason);

export interface FilteredToken {
  status: string;
  restoreType: string;
  /** Everything the row says, in lower case. */
  searchText: string;
}

export function matchesRecoveryToken(row: FilteredToken, { filter, search }: Pick<ListQueryState, 'filter' | 'search'>): boolean {
  if (!row.searchText.includes(search.trim().toLowerCase())) return false;
  return filter === null || meetsValueFilter(filter, (field) => (field === 'status' ? row.status : row.restoreType));
}
