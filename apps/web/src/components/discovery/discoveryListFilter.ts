// What the filters of the Discovery lists have in common: a flat "all of these"
// with each field at most once, and the keys their addresses used before.
import type { FilterCondition } from '@breeze/shared';
import { legacyKey } from '../networkAssets/legacyAssetKeys';
import { isGroup } from '../shared/filter/filterGroup';
import type { LegacyFilterKey } from '../shared/filter/legacyFilterKeys';
import type { FilterSupports } from '../shared/filter/types';

export interface FieldRule {
  operator: FilterCondition['operator'];
  takes(value: string): boolean;
}

/** One of a fixed set of words. */
export const oneOf = (values: readonly string[]): FieldRule => ({ operator: 'equals', takes: (value) => values.includes(value) });
/** An id or a network: one that is gone stays, finds nothing and can be removed. */
export const anyOne: FieldRule = { operator: 'equals', takes: (value) => value !== '' };

/** One rule for what the bar offers and what the list accepts. `reason` is translated. */
export const flatFilterSupports = (rules: Readonly<Record<string, FieldRule>>, reason: string): FilterSupports => (filter) => {
  const seen = new Set<string>();
  const unsupported: Array<{ path: number[]; reason: string }> = [];
  if (filter.operator === 'OR' && filter.conditions.length > 1) unsupported.push({ path: [], reason });
  filter.conditions.forEach((condition, index) => {
    const rule = isGroup(condition) || !Object.hasOwn(rules, condition.field) ? undefined : rules[condition.field];
    const known = !isGroup(condition) && rule !== undefined && !seen.has(condition.field)
      && condition.operator === rule.operator && typeof condition.value === 'string' && rule.takes(condition.value);
    if (!known) unsupported.push({ path: [index], reason });
    else seen.add(condition.field);
  });
  return unsupported.length === 0 ? { ok: true } : { ok: false, unsupported };
};

/** An old key that held one value of `field`. A value the old list did not know narrowed nothing, and still does not. */
export const oldKeyOf = (field: string, rule: FieldRule): LegacyFilterKey =>
  legacyKey((value) => (rule.takes(value) ? { field, operator: rule.operator, value } as FilterCondition : undefined));

/** The values to choose from, with the one a condition already holds: it may not be among them (any more). */
export const withHeldValue = (values: readonly string[], held: string | null): string[] =>
  held === null || values.includes(held) ? [...values] : [...values, held];
