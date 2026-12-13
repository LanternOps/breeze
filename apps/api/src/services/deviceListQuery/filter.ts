/**
 * The filter of a `POST /devices/query` request (feature #13852, contract C2),
 * checked and compiled before any statement runs, so every malformed filter is
 * a 400 and never a 500 from the compiler. The shape bounds (depth, condition
 * count, operand length) were already checked by the shared validator before
 * the recursive parse (`checkListFilterBounds`).
 *
 * A leaf field must be a catalogued filter field (`FILTER_FIELDS`), a
 * `custom.<key>`, or a field of a projection the request includes (none until
 * the projection registry gains entries).
 */
import type { SQL } from 'drizzle-orm';
import type { FilterCondition, FilterConditionGroup } from '@breeze/shared';
import { buildGroupSQL, FilterValueError, getFieldDefinition, validateFilter } from '../filterEngine';
import { getCustomFieldKey } from '../filterFieldCatalog';
import { invalidListQuery } from './errors';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isGroup(node: FilterCondition | FilterConditionGroup): node is FilterConditionGroup {
  return 'conditions' in node && Array.isArray((node as FilterConditionGroup).conditions);
}

function knownField(field: string, projectionFields: ReadonlySet<string>): boolean {
  if (field.startsWith('custom.')) return getCustomFieldKey(field) !== null;
  return getFieldDefinition(field) !== undefined || projectionFields.has(field);
}

/** Throws INVALID_LIST_QUERY naming the first bad condition's path (`filter.conditions.<i>...`). */
export function validateDeviceListFilter(
  filter: FilterConditionGroup,
  projectionFields: ReadonlySet<string> = new Set(),
): void {
  const stack: Array<{ node: FilterCondition | FilterConditionGroup; path: Array<string | number> }> = [
    { node: filter, path: ['filter'] },
  ];
  while (stack.length > 0) {
    const { node, path } = stack.pop()!;
    if (isGroup(node)) {
      node.conditions.forEach((child, index) => {
        stack.push({ node: child as FilterCondition | FilterConditionGroup, path: [...path, 'conditions', index] });
      });
      continue;
    }
    if (!knownField(node.field, projectionFields)) {
      throw invalidListQuery(`Unknown filter field: ${node.field}`, [...path, 'field']);
    }
    if (node.field === 'groupId') {
      const values = Array.isArray(node.value) ? node.value : [node.value];
      if (values.length === 0 || values.some((value) => typeof value !== 'string' || !UUID.test(value))) {
        throw invalidListQuery('A groupId condition takes device group ids', [...path, 'value']);
      }
    }
    // A projection validates its own fields when it compiles them.
    if (projectionFields.has(node.field)) continue;
    // Operators, enum values and value shapes: the same check the group and
    // preview routes run before they evaluate a filter.
    const { valid, errors } = validateFilter(node);
    if (!valid) throw invalidListQuery(errors[0] ?? 'Invalid filter condition', path);
  }
}

/**
 * The filter as one SQL condition on `devices`. A value the compiler refuses
 * (`FilterValueError`) is a 400; any other compiler error is a fault of ours
 * and keeps its 500.
 */
export function compileDeviceListFilter(filter: FilterConditionGroup): SQL {
  try {
    return buildGroupSQL(filter);
  } catch (error) {
    if (error instanceof FilterValueError) throw invalidListQuery(error.message, ['filter']);
    throw error;
  }
}
