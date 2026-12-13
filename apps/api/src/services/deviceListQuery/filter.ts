/**
 * The filter of a `POST /devices/query` request (feature #13852, contract C2),
 * checked and compiled before any statement runs, so every malformed filter is
 * a 400 and never a 500 from the compiler. The shape bounds (depth, condition
 * count, operand length) were already checked by the shared validator before
 * the recursive parse (`checkListFilterBounds`).
 *
 * A leaf field must be a catalogued filter field (`FILTER_FIELDS`), a
 * `custom.<key>`, or a field of a projection the request includes.
 */
import { sql, type SQL } from 'drizzle-orm';
import type { FilterCondition, FilterConditionGroup } from '@breeze/shared';
import { buildConditionSQL, buildGroupSQL, FilterValueError, getFieldDefinition, validateFilter } from '../filterEngine';
import { getCustomFieldKey } from '../filterFieldCatalog';
import { invalidListQuery } from './errors';
import type { ProjectionLeafCompiler } from './projections/compile';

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
 *
 * `projectionFields` are the leaf compilers of the projections the request
 * includes. A filter that uses none of them compiles through `buildGroupSQL`
 * unchanged; one that does is walked here with the same AND/OR shape, each
 * projection leaf compiled by its projection and every other leaf by
 * `buildConditionSQL`, as `buildGroupSQL` would.
 */
export function compileDeviceListFilter(
  filter: FilterConditionGroup,
  projectionFields: ReadonlyMap<string, ProjectionLeafCompiler> = new Map(),
): SQL {
  try {
    return usesField(filter, projectionFields) ? compileGroup(filter, projectionFields, ['filter']) : buildGroupSQL(filter);
  } catch (error) {
    if (error instanceof FilterValueError) throw invalidListQuery(error.message, ['filter']);
    throw error;
  }
}

function usesField(group: FilterConditionGroup, fields: ReadonlyMap<string, ProjectionLeafCompiler>): boolean {
  if (fields.size === 0) return false;
  const stack: Array<FilterCondition | FilterConditionGroup> = [group];
  while (stack.length > 0) {
    const node = stack.pop()!;
    if (isGroup(node)) stack.push(...(node.conditions as Array<FilterCondition | FilterConditionGroup>));
    else if (fields.has(node.field)) return true;
  }
  return false;
}

/** The shape of `buildGroupSQL`; the bounds check already capped the depth at 3. */
function compileGroup(
  group: FilterConditionGroup,
  fields: ReadonlyMap<string, ProjectionLeafCompiler>,
  path: Array<string | number>,
): SQL {
  if (group.conditions.length === 0) return sql`TRUE`;
  const parts = group.conditions.map((child, index) => {
    const node = child as FilterCondition | FilterConditionGroup;
    const childPath = [...path, 'conditions', index];
    if (isGroup(node)) return compileGroup(node, fields, childPath);
    const compile = fields.get(node.field);
    if (!compile) return buildConditionSQL(node);
    try {
      return compile(node.operator, node.value);
    } catch (error) {
      if (error instanceof FilterValueError) throw invalidListQuery(error.message, childPath);
      throw error;
    }
  });
  return group.operator === 'AND' ? sql.join(parts, sql` AND `) : sql`(${sql.join(parts, sql` OR `)})`;
}
