import type { FilterCondition, FilterConditionGroup, FilterFieldDefinition, FilterOperator, FilterValue } from '@breeze/shared';
import { defaultFilterValue } from '../../filters/defaultFilterValue';
import { holdsOneValue } from '../../filters/oneValueFields';
import { mayOffer, replaceAt, withCondition } from './filterGroup';
import type { FilterSupports } from './types';

/** The fields a bar knows: only those it was given. A hidden field is still named on a chip, never offered. */
export interface FieldLookup {
  get(key: string): FilterFieldDefinition | undefined;
  offered: readonly FilterFieldDefinition[];
  /** Whether a row has at most one value for the field; a key the bar does not know is taken to have one. */
  holdsOne(key: string): boolean;
}

export function fieldLookup(
  fields: readonly FilterFieldDefinition[],
  deviceFields: readonly FilterFieldDefinition[] = [],
  hiddenFields: readonly string[] = [],
): FieldLookup {
  const all = [...fields, ...deviceFields];
  const byKey = new Map(all.map((f) => [f.key, f]));
  const hidden = new Set(hiddenFields);
  return {
    get: (key) => byKey.get(key),
    offered: [...byKey.values()].filter((f) => !hidden.has(f.key)),
    holdsOne: (key) => {
      const field = byKey.get(key);
      return field === undefined || holdsOneValue(field);
    },
  };
}

const LIST_OPERATORS: readonly FilterOperator[] = ['in', 'notIn', 'hasAny', 'hasAll'];

const SAMPLE_DAY = '2026-01-01';

/** A value to ask `supports` about before the user has chosen one: always a whole one, so it is the operator that is judged. */
function sampleValue(field: FilterFieldDefinition, operator: FilterOperator): FilterValue {
  if (LIST_OPERATORS.includes(operator)) return field.enumValues?.slice(0, 1) ?? ['a'];
  if (operator === 'between') {
    return (field.type === 'number' ? { from: 0, to: 1 } : { from: SAMPLE_DAY, to: SAMPLE_DAY }) as unknown as FilterValue;
  }
  const value = defaultFilterValue(field, operator);
  if (value && typeof value === 'object' && 'name' in value) return { name: 'a', version: '1' };
  if (value !== '') return value;
  if (field.type === 'number') return 0;
  return field.type === 'date' || field.type === 'datetime' ? SAMPLE_DAY : 'a';
}

type Placed = (condition: FilterCondition) => FilterConditionGroup | null;

/**
 * `field` with only the operators and values that may be offered for the
 * condition `placed` puts into the filter; null when none may. The condition's
 * own operator and values stay, so an editor always shows what it holds.
 */
function narrowed(
  field: FilterFieldDefinition,
  now: FilterConditionGroup | null,
  placed: Placed,
  supports: FilterSupports,
  own?: FilterCondition,
): FilterFieldDefinition | null {
  const may = (condition: FilterCondition) => mayOffer(supports, now, placed(condition));
  const mine = own?.field === field.key ? own : undefined;
  // An operator is open when any value it could take is.
  const samples = (operator: FilterOperator): FilterValue[] =>
    field.enumValues?.length && !LIST_OPERATORS.includes(operator) && (operator === 'equals' || operator === 'notEquals')
      ? field.enumValues
      : LIST_OPERATORS.includes(operator) && field.enumValues?.length
        ? field.enumValues.map((v) => [v])
        : [sampleValue(field, operator)];
  const operators = field.operators.filter(
    (operator) => mine?.operator === operator || samples(operator).some((value) => may({ field: field.key, operator, value })),
  );
  if (operators.length === 0) return null;
  if (!field.enumValues) return { ...field, operators };

  const operator = mine?.operator ?? operators[0]!;
  const list = LIST_OPERATORS.includes(operator);
  const held: string[] = list ? (Array.isArray(mine?.value) ? mine.value.map(String) : []) : mine ? [String(mine.value ?? '')] : [];
  const enumValues = field.enumValues.filter(
    (value) => held.includes(value) || may({ field: field.key, operator, value: list ? [...held, value] : value }),
  );
  return { ...field, operators, enumValues };
}

/** The fields Add filter offers for the filter as it is. */
export function fieldsToAdd(
  lookup: FieldLookup,
  filter: FilterConditionGroup | null,
  supports: FilterSupports | undefined,
): readonly FilterFieldDefinition[] {
  if (!supports) return lookup.offered;
  return lookup.offered.flatMap((field) => narrowed(field, filter, (c) => withCondition(filter, c, lookup.holdsOne), supports) ?? []);
}

/** The field a new condition is edited with. */
export function fieldForNew(
  lookup: FieldLookup,
  field: FilterFieldDefinition,
  condition: FilterCondition,
  filter: FilterConditionGroup | null,
  supports: FilterSupports | undefined,
): FilterFieldDefinition {
  if (!supports) return field;
  return narrowed(field, filter, (c) => withCondition(filter, c, lookup.holdsOne), supports, condition) ?? field;
}

/** The field the condition at `path` is edited with. */
export function fieldAt(
  field: FilterFieldDefinition,
  condition: FilterCondition,
  filter: FilterConditionGroup,
  path: readonly number[],
  supports: FilterSupports | undefined,
): FilterFieldDefinition {
  if (!supports) return field;
  return narrowed(field, filter, (c) => replaceAt(filter, path, c), supports, condition) ?? field;
}

/** The fields the condition at `path` may be changed to; its own is always one of them. */
export function fieldsAt(
  lookup: FieldLookup,
  condition: FilterCondition,
  filter: FilterConditionGroup,
  path: readonly number[],
  supports: FilterSupports | undefined,
): FilterFieldDefinition[] {
  const own = lookup.get(condition.field);
  const offered = own && !lookup.offered.includes(own) ? [own, ...lookup.offered] : [...lookup.offered];
  if (!supports) return offered;
  return offered.flatMap(
    (field) => narrowed(field, filter, (c) => replaceAt(filter, path, c), supports, condition) ?? (field === own ? [field] : []),
  );
}
