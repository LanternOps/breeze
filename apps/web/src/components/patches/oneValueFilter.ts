// The filter of a list whose endpoint takes one value for each field: a flat
// "all of these", with each field at most once.
import type { FilterConditionGroup } from '@breeze/shared';
import { isGroup } from '../shared/filter/filterGroup';
import type { FilterSupports } from '../shared/filter/types';

/** One rule for what the bar offers and what the list accepts. `reason` is translated. */
export const oneValuePerField = (values: Readonly<Record<string, readonly string[]>>, reason: string): FilterSupports => (filter) => {
  const seen = new Set<string>();
  const unsupported: Array<{ path: number[]; reason: string }> = [];
  if (filter.operator === 'OR' && filter.conditions.length > 1) unsupported.push({ path: [], reason });
  filter.conditions.forEach((condition, index) => {
    const known = !isGroup(condition) && condition.operator === 'equals' && !seen.has(condition.field)
      && (values[condition.field] ?? []).includes(condition.value as string);
    if (!known) unsupported.push({ path: [index], reason });
    else seen.add(condition.field);
  });
  return unsupported.length === 0 ? { ok: true } : { ok: false, unsupported };
};

/** The value asked for in a filter that `oneValuePerField` accepts, or null. */
export function valueOfField(filter: FilterConditionGroup | null, field: string): string | null {
  for (const condition of filter?.conditions ?? []) if (!isGroup(condition) && condition.field === field) return String(condition.value);
  return null;
}
