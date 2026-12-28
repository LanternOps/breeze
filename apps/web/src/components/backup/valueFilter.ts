// A filter of "is" and "is any of" conditions over rows that are all in the
// browser: what the backup lists offer, so any AND / OR of them can be applied.
import type { FilterCondition, FilterConditionGroup } from '@breeze/shared';
import { isGroup } from '../shared/filter/filterGroup';
import type { FilterSupports } from '../shared/filter/types';

type Entry = FilterConditionGroup['conditions'][number];

/** One rule for what the bar offers and what the list accepts. `reason` is translated. */
export const valueFilterSupports = (isApplicable: (condition: FilterCondition) => boolean, reason: string): FilterSupports => (filter) => {
  const unsupported: Array<{ path: number[]; reason: string }> = [];
  const walk = (entry: Entry, path: number[]): void => {
    if (isGroup(entry)) entry.conditions.forEach((c, i) => walk(c, [...path, i]));
    else if (!isApplicable(entry)) unsupported.push({ path, reason });
  };
  walk(filter, []);
  return unsupported.length === 0 ? { ok: true } : { ok: false, unsupported };
};

/** Whether the condition asks for one or several of the values that `isValue` knows. */
export function asksForKnownValues({ operator, value }: FilterCondition, isValue: (value: unknown) => boolean): boolean {
  if (operator === 'in') return Array.isArray(value) && value.length > 0 && (value as unknown[]).every(isValue);
  return operator === 'equals' && isValue(value);
}

/** Whether a row, read through `valueOf`, meets the filter. */
export function meetsValueFilter(entry: Entry, valueOf: (field: string) => unknown): boolean {
  if (isGroup(entry)) {
    return entry.operator === 'OR'
      ? entry.conditions.some((c) => meetsValueFilter(c, valueOf))
      : entry.conditions.every((c) => meetsValueFilter(c, valueOf));
  }
  const own = valueOf(entry.field);
  // A link can hold `in` without a list: `supports` holds the list then, but the rows are still asked.
  return entry.operator === 'in' ? Array.isArray(entry.value) && (entry.value as unknown[]).includes(own) : own === entry.value;
}
