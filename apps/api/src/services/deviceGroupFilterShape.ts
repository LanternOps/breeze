import { z } from 'zod';
import type { FilterConditionGroup } from '@breeze/shared/types/filters';
import { MAX_FILTER_DEPTH, jsonNestingExceeds } from '@breeze/shared';
import { isDeepStrictEqual } from 'node:util';

/**
 * The shape a device group rule must have before it is checked or stored: a
 * group (`AND`/`OR`) of conditions and nested groups. Deliberately loose about
 * fields, operators and values: `validateFilter` checks those, and reports
 * them in the response body the group routes have always returned.
 *
 * Shared by the group routes' request schemas and the save path, so a rule
 * reaches the store in the same parsed form whichever caller sent it.
 */
const groupFilterConditionSchema = z.object({
  field: z.string(),
  operator: z.string(),
  // Absent for the operators that take no value (isNull, isNotNull, isEmpty, isNotEmpty).
  value: z.any().optional(),
});

export const groupFilterConditionGroupSchema: z.ZodType<FilterConditionGroup> = z.lazy(() =>
  z.object({
    operator: z.enum(['AND', 'OR']),
    conditions: z.array(z.union([groupFilterConditionSchema, groupFilterConditionGroupSchema])),
  }),
) as z.ZodType<FilterConditionGroup>;

export type GroupFilterShape = { ok: true; filter: FilterConditionGroup } | { ok: false };

export function parseGroupFilterShape(value: unknown): GroupFilterShape {
  const parsed = groupFilterConditionGroupSchema.safeParse(value);
  return parsed.success ? { ok: true, filter: parsed.data } : { ok: false };
}

/**
 * Whether a stored value is a group of conditions the evaluation can run. The
 * same test `evaluateGroupMembership` applies before it evaluates, so a value
 * that fails it (`{}`, `false`, `""`) is never evaluated.
 */
export function isFilterConditionGroup(value: unknown): value is FilterConditionGroup {
  if (!value || typeof value !== 'object') return false;
  const maybeGroup = value as FilterConditionGroup;
  return Array.isArray(maybeGroup.conditions) && typeof maybeGroup.operator === 'string';
}

/**
 * A group whose members an evaluation can bring in line with a rule: dynamic,
 * with a stored rule the evaluation can read. Evaluation state, Refresh and
 * the queued org-group evaluation all decide by this.
 */
export function hasEvaluableRule(type: string, filterConditions: unknown): boolean {
  return type === 'dynamic' && isFilterConditionGroup(filterConditions);
}

/**
 * Deepest nesting, in objects and arrays, at which a stored rule is read
 * (#13435). Each nested condition group takes two levels (the group and its
 * condition list), so this is about 100 nested groups: far beyond any rule a
 * person builds, and far below the depth at which the recursive walks of a
 * rule (the schema, `validateFilter`, the reference collection) and
 * `JSON.stringify` overflow the stack (several hundred nested groups for the
 * walks, about 1,800 for serialization, on Node 22 on Linux). A stored rule
 * deeper than this bound is reported as an invalid rule and returned as null
 * where it is read.
 *
 * It is the shared `MAX_FILTER_DEPTH`, the depth a request's filter is limited
 * to (`withFilterBounds`), so every rule a request may send reads back.
 */
export const MAX_STORED_RULE_DEPTH = MAX_FILTER_DEPTH;

/**
 * Whether `value` nests objects and arrays more than `maxDepth` levels deep.
 * A scalar is level 0. Walks without recursion and stops at the first level
 * past the bound, so it answers for any value that was stored.
 */
export function storedRuleTooDeep(value: unknown, maxDepth: number = MAX_STORED_RULE_DEPTH): boolean {
  return jsonNestingExceeds(value, maxDepth);
}

/**
 * A stored rule as a response returns it: as stored, or null when it nests
 * deeper than `MAX_STORED_RULE_DEPTH`, which the response could not serialize.
 */
export function storedRuleForResponse(value: unknown): unknown {
  return storedRuleTooDeep(value) ? null : value;
}

/**
 * A value as the store would hold it, for comparison: a Date as the ISO text
 * JSON gives it, keys holding undefined dropped (JSON drops them), every
 * other value as it is. `NOT_COMPARABLE` when it holds a Date that is not a
 * real date, which has no ISO text and so never reads as a stored value.
 */
const NOT_COMPARABLE = Symbol('not comparable');
function persistedForm(value: unknown): unknown {
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? NOT_COMPARABLE : value.toISOString();
  if (Array.isArray(value)) {
    const items = value.map(persistedForm);
    return items.includes(NOT_COMPARABLE) ? NOT_COMPARABLE : items;
  }
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      if (item === undefined) continue;
      const form = persistedForm(item);
      if (form === NOT_COMPARABLE) return NOT_COMPARABLE;
      out[key] = form;
    }
    return out;
  }
  return value;
}

/**
 * A rule in the form it is stored in, or null when it cannot be compared: not
 * a group of conditions, or nested deeper than `MAX_STORED_RULE_DEPTH` (tested
 * without recursion before any recursive parse). Read through the loose group
 * shape only, which drops keys the store never holds and leaves every value
 * as sent: no date or number is parsed, so two different texts never compare
 * equal.
 */
function comparableRule(value: unknown): unknown {
  if (storedRuleTooDeep(value)) return null;
  const loose = parseGroupFilterShape(value);
  if (!loose.ok) return null;
  const form = persistedForm(loose.filter);
  return form === NOT_COMPARABLE ? null : form;
}

/**
 * Whether a rule sent in a request is the stored rule, unchanged (#14387).
 * Compared as stored, so it ignores only what cannot change what is stored or
 * how it reads: key order, keys the group shape drops, and a Date against its
 * own ISO text. Any other difference, two date texts a parser reads as the
 * same day included, is a change. A stored rule too deep to compare reads as
 * changed, so the rule sent gets the full check.
 */
export function isUnchangedStoredRule(sent: unknown, stored: unknown): boolean {
  const a = comparableRule(sent);
  if (a === null) return false;
  const b = comparableRule(stored);
  return b !== null && isDeepStrictEqual(a, b);
}
