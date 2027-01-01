// The filter of the third-party package catalog: what `GET /third-party-catalog` can be asked for.
import type { TFunction } from 'i18next';
import type { FilterConditionGroup, FilterFieldDefinition } from '@breeze/shared';

const TESTED_FIELD = 'breezeTested';
export const TESTED = { field: TESTED_FIELD, operator: 'equals', value: true } as const;

/** What the filter asks for, or null when the list cannot be asked for it. */
export function testedOf(filter: FilterConditionGroup | null): boolean | undefined | null {
  if (filter === null || filter.conditions.length === 0) return undefined;
  const [condition] = filter.conditions;
  if (filter.conditions.length > 1 || !condition || 'conditions' in condition) return null;
  const { field, operator, value } = condition;
  return field === TESTED_FIELD && operator === 'equals' && typeof value === 'boolean' ? value : null;
}

export function packageCatalogFilterFields(t: TFunction<'admin'>): FilterFieldDefinition[] {
  return [{
    key: TESTED_FIELD,
    label: t('admin:admin.thirdPartyCatalog.breezeTested'),
    category: 'catalogEntry',
    categoryLabel: t('admin:admin.thirdPartyCatalog.title'),
    type: 'boolean',
    operators: ['equals'],
  }];
}
