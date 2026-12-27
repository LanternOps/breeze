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
import { buildConditionSQL, buildGroupSQL, FilterValueError, getFieldDefinition, TAGS_CONTAINS_VALUE_MESSAGE, tagsContainsText } from '../filterEngine';
import { checkRequestCondition } from '../requestRule';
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
): FilterConditionGroup {
  const walk = (node: FilterCondition | FilterConditionGroup, path: Array<string | number>): FilterCondition | FilterConditionGroup => {
    if (isGroup(node)) {
      return {
        ...node,
        conditions: node.conditions.map((child, index) =>
          walk(child as FilterCondition | FilterConditionGroup, [...path, 'conditions', index])),
      } as FilterConditionGroup;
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
    if (projectionFields.has(node.field)) return node;
    // Operators, enum values and values their columns read: the check every
    // route that takes a rule runs (`checkRequestRule`), with the condition
    // to compile in the kind its column reads (#14387).
    const checked = checkRequestCondition(node);
    if (!checked.ok) throw invalidListQuery(checked.errors[0] ?? 'Invalid filter condition', path);
    const shape = operandShapeError(checked.condition);
    if (shape) throw invalidListQuery(shape, [...path, 'value']);
    return checked.condition;
  };
  return walk(filter, ['filter']) as FilterConditionGroup;
}

// ---------------------------------------------------------------------------
// Operand shape
// ---------------------------------------------------------------------------

/** Operators that take a list of values. */
const LIST_OPERATORS = new Set(['in', 'notIn', 'hasAny', 'hasAll']);
/** Operators that read no value. */
const NO_VALUE_OPERATORS = new Set(['isNull', 'isNotNull', 'isEmpty', 'isNotEmpty']);
/** Operators that take `{ amount, unit }`. */
const RELATIVE_OPERATORS = new Set(['withinLast', 'notWithinLast']);
const TIME_UNITS = new Set(['minutes', 'hours', 'days', 'weeks', 'months']);
/**
 * Yes/no fields whose value only chooses the polarity (`buildConditionSQL`):
 * no value, true/false or yes/no. No value reads as yes.
 */
const POLARITY_FIELDS = new Set(['patches.pending', 'alerts.critical', 'system.rebootRequired', 'networkIsolation.active', 'logShippingFailing', 'hasBrokenInstall']);
/** Text matches: the compiler reads their value as one string. */
const TEXT_MATCH_OPERATORS = new Set(['contains', 'notContains', 'startsWith', 'endsWith']);
/** Operators whose value is not one value: a list, a range, `{ amount, unit }`, or none. */
const NOT_ONE_VALUE_OPERATORS = new Set([...LIST_OPERATORS, ...NO_VALUE_OPERATORS, ...RELATIVE_OPERATORS, 'between']);

/**
 * The filter with each one-item list read as its value where the operator
 * takes one value, yes/no fields included; a new tree, the request's own is
 * not changed. A stored rule keeps its list when its operator changes (an `in`
 * switched to `equals` keeps `['online']`), and the Devices list sends stored
 * rules inline, so the list query reads such a rule as the rule means. Every
 * consumer of the list's filter (the list, targets, export and counts) checks
 * and compiles this tree, never the request's.
 *
 * A list holding a list, an object or nothing is left as sent.
 *
 * `groupId` keeps its list: the compiler reads one id or several for
 * `equals` and `notEquals` alike. `software.version` takes `{ name, version }`.
 */
export function withScalarOperands<T extends FilterConditionGroup>(filter: T): T {
  return {
    ...filter,
    conditions: filter.conditions.map((child) => {
      const node = child as FilterCondition | FilterConditionGroup;
      if (isGroup(node)) return withScalarOperands(node);
      const { field, operator, value } = node as { field: string; operator: string; value?: unknown };
      if (!Array.isArray(value) || value.length !== 1) return node;
      // Only a list holding one value reads as that value: `[['pos']]` stays
      // as sent, never `['pos']`, so the operand check sees what was sent.
      if (!isSingle(value[0])) return node;
      if (field === 'groupId' || field === 'software.version' || NOT_ONE_VALUE_OPERATORS.has(operator)) return node;
      return { ...node, value: value[0] };
    }),
  } as T;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value) && !(value instanceof Date);
/** One value: a string, a finite number, a boolean, or a date (an internal caller may pass a Date). */
const isSingle = (value: unknown): boolean =>
  typeof value === 'string' || typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value))
  || (value instanceof Date && !Number.isNaN(value.getTime()));

/**
 * Why the condition's operand does not have the shape its operator takes, or
 * null. The list, targets, export and counts all validate here, so each
 * answers 400 at the condition's `value`. This holds only list requests: the
 * shared compiler (`filterEngine.ts`) also compiles stored filters (device
 * groups, saved filters, alert and automation targeting), and is unchanged.
 *
 * Checked, per operator (a catalog or custom field; a projection field checks
 * its own operands when it compiles):
 * - `isNull`, `isNotNull`, `isEmpty`, `isNotEmpty`: any value, unread.
 * - `in`, `notIn`, `hasAny`, `hasAll`: a list (empty allowed).
 * - `between`: `{ from, to }`, each one value.
 * - `withinLast`, `notWithinLast`: `{ amount, unit }`, amount a positive number.
 * - `matches`: a string.
 * - every other operator: one value (not a list, an object or nothing).
 * - `tags contains`: one text, a string or a list of one string
 *   (`tagsContainsText`, which its compiler also reads).
 * - `software.version` takes `{ name, version }` (`validateFilter` checks it);
 *   the yes/no fields above take no value, or one.
 *
 * A one-item list where one value is expected has already been read as that
 * value ({@link withScalarOperands}). Lists of any other length are accepted
 * where the compiler reads them, as it did before this check:
 * - `contains`, `notContains`, `startsWith`, `endsWith` and every operator of
 *   a `software.*` field read a list as one string;
 * - `workloadRuntimes contains` reads a list as all of its runtimes, an empty
 *   one as no condition;
 * - a yes/no field reads a list as yes;
 * - `groupId` reads one id or several (any-of for `equals`, none-of for
 *   `notEquals`).
 */
export function operandShapeError(condition: FilterCondition): string | null {
  const { field, operator, value } = condition as { field: string; operator: string; value?: unknown };
  // groupId: one id or several, for every operator (checked as device group ids above).
  if (NO_VALUE_OPERATORS.has(operator) || field === 'software.version' || field === 'groupId') return null;
  // One text, read by the same helper the compiler uses (#14329).
  if (field === 'tags' && operator === 'contains') {
    return tagsContainsText(value) === null ? TAGS_CONTAINS_VALUE_MESSAGE : null;
  }
  if (POLARITY_FIELDS.has(field)) {
    return value === undefined || isSingle(value) || Array.isArray(value) ? null : `${field} takes true or false, or no value`;
  }
  if (Array.isArray(value) && (TEXT_MATCH_OPERATORS.has(operator) || field.startsWith('software.')
    || (field === 'workloadRuntimes' && operator === 'contains'))) return null;
  if (LIST_OPERATORS.has(operator)) {
    return Array.isArray(value) ? null : `The ${operator} operator takes a list of values`;
  }
  if (operator === 'between') {
    return isRecord(value) && isSingle(value.from) && isSingle(value.to) ? null : 'The between operator takes { from, to }';
  }
  if (RELATIVE_OPERATORS.has(operator)) {
    const ok = isRecord(value) && typeof value.amount === 'number' && Number.isFinite(value.amount) && value.amount > 0
      && typeof value.unit === 'string' && TIME_UNITS.has(value.unit);
    return ok ? null : `The ${operator} operator takes { amount, unit }`;
  }
  if (operator === 'matches') return typeof value === 'string' ? null : 'The matches operator takes a string';
  return isSingle(value) ? null : `The ${operator} operator takes one value`;
}

/**
 * The filter as one SQL condition on `devices`. A value the compiler refuses
 * (`FilterValueError`) is a 400; any other compiler error is a fault of ours
 * and keeps its 500.
 *
 * `projectionFields` are the leaf compilers of the projections the request
 * includes, and the list's own (`listFields.ts`). A filter that uses none of them compiles through `buildGroupSQL`
 * unchanged; one that does is walked here with the same AND/OR shape, each
 * projection leaf compiled by its projection and every other leaf by
 * `buildConditionSQL`, as `buildGroupSQL` would.
 *
 * `filterReads` are the joins some of those leaves read, by field. All such
 * leaves of a filter go into one subquery that joins each read once, so a
 * device's values are read once however many conditions test them. Conditions
 * ANDed beside them stay outside it, where an index can still serve them; an OR
 * with such a leaf goes in whole.
 */
export function compileDeviceListFilter(
  filter: FilterConditionGroup,
  projectionFields: ReadonlyMap<string, ProjectionLeafCompiler> = new Map(),
  filterReads: ReadonlyMap<string, SQL> = new Map(),
): SQL {
  const { condition, reads, own } = compileDeviceListFilterParts(filter, projectionFields, filterReads);
  if (reads.size === 0) return condition;
  const shared = sql`(SELECT ${condition} FROM (SELECT 1) filter_row ${sql.join([...reads], sql` `)})`;
  return allOf([...own, shared]);
}

/**
 * The same filter with its reads left to the caller: `own` are the conditions
 * that stand on `devices` alone, `condition` the rest (with no read, the whole
 * filter), which holds where the statement joins `reads`. A statement with
 * several filters joins each read once for all of them (`counts.ts`).
 */
export function compileDeviceListFilterParts(
  filter: FilterConditionGroup,
  projectionFields: ReadonlyMap<string, ProjectionLeafCompiler> = new Map(),
  filterReads: ReadonlyMap<string, SQL> = new Map(),
): CompiledPart & { own: SQL[] } {
  try {
    if (!usesField(filter, projectionFields)) return { condition: buildGroupSQL(filter), reads: new Set(), own: [] };
    const conjuncts = compileConjuncts(filter, { fields: projectionFields, reads: filterReads }, ['filter']);
    const own = conjuncts.filter((part) => part.reads.size === 0).map((part) => part.condition);
    const sharing = conjuncts.filter((part) => part.reads.size > 0);
    if (sharing.length === 0) return { condition: allOf(own), reads: new Set(), own: [] };
    return { condition: allOf(sharing.map((part) => part.condition)), reads: new Set(sharing.flatMap((part) => [...part.reads])), own };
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

interface ProjectionLeaves {
  fields: ReadonlyMap<string, ProjectionLeafCompiler>;
  reads: ReadonlyMap<string, SQL>;
}

/** A compiled condition and the joins its leaves read (none: it stands on `devices` alone). */
interface CompiledPart {
  condition: SQL;
  reads: ReadonlySet<SQL>;
}

export const allOf = (conditions: SQL[]): SQL => (conditions.length === 0 ? sql`TRUE` : sql.join(conditions, sql` AND `));

/** The conditions the group is an AND of: an AND inside an AND adds its own, an OR is one. */
function compileConjuncts(group: FilterConditionGroup, leaves: ProjectionLeaves, path: Array<string | number>): CompiledPart[] {
  if (group.operator !== 'AND' || group.conditions.length === 0) return [compileGroup(group, leaves, path)];
  return group.conditions.flatMap((child, index) => {
    const node = child as FilterCondition | FilterConditionGroup;
    const childPath = [...path, 'conditions', index];
    return isGroup(node) ? compileConjuncts(node, leaves, childPath) : [compileLeaf(node, leaves, childPath)];
  });
}

/** The shape of `buildGroupSQL`; the bounds check already capped the depth at 3. */
function compileGroup(group: FilterConditionGroup, leaves: ProjectionLeaves, path: Array<string | number>): CompiledPart {
  const parts = group.conditions.map((child, index) => {
    const node = child as FilterCondition | FilterConditionGroup;
    const childPath = [...path, 'conditions', index];
    return isGroup(node) ? compileGroup(node, leaves, childPath) : compileLeaf(node, leaves, childPath);
  });
  const conditions = parts.map((part) => part.condition);
  return {
    condition: group.operator === 'AND' || conditions.length === 0 ? allOf(conditions) : sql`(${sql.join(conditions, sql` OR `)})`,
    reads: new Set(parts.flatMap((part) => [...part.reads])),
  };
}

function compileLeaf(node: FilterCondition, { fields, reads }: ProjectionLeaves, path: Array<string | number>): CompiledPart {
  const compile = fields.get(node.field);
  const read = reads.get(node.field);
  try {
    return { condition: compile ? compile(node.operator, node.value) : buildConditionSQL(node), reads: new Set(read ? [read] : []) };
  } catch (error) {
    if (error instanceof FilterValueError) throw invalidListQuery(error.message, path);
    throw error;
  }
}
