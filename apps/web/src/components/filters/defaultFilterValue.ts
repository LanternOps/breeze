import type { FilterCondition, FilterFieldDefinition, FilterOperator, FilterValue } from '@breeze/shared';
import { fieldBaseKey } from './fieldBaseKey';

const NO_VALUE_OPERATORS: readonly FilterOperator[] = ['isNull', 'isNotNull', 'isEmpty', 'isNotEmpty'];

/**
 * The value a condition starts with when its field is added or its operator
 * changes: the value its value input shows, so applying it untouched filters
 * on what the user sees. A yes/no field starts at Yes, an enum at its first
 * value, a duration at 7 days; text, numbers, lists and dates start empty,
 * which the input shows as empty: such a condition waits until one is given
 * (0 is a number a person types, #13119).
 */
export function defaultFilterValue(field: FilterFieldDefinition, op: FilterOperator): FilterValue {
  if (fieldBaseKey(field) === 'software.version') return { name: '', version: '' };
  if (NO_VALUE_OPERATORS.includes(op)) return '';
  if (op === 'in' || op === 'notIn' || op === 'hasAny' || op === 'hasAll') return [];
  if (op === 'withinLast' || op === 'notWithinLast') return { amount: 7, unit: 'days' };
  if (field.type === 'boolean') return true;
  if (field.type === 'enum' && field.enumValues?.length) return field.enumValues[0];
  return '';
}

/** A new condition on `field`: its first operator and that operator's starting value. */
export function defaultConditionForField(field: FilterFieldDefinition): FilterCondition {
  const op = field.operators[0];
  return { field: field.key, operator: op, value: defaultFilterValue(field, op) };
}
