import { z } from 'zod';
import type { FilterConditionGroup } from '@breeze/shared/types/filters';
import { MAX_FILTER_DEPTH, jsonNestingExceeds } from '@breeze/shared';
import { filterConditionGroupShapeSchema } from '@breeze/shared/validators';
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
 * A rule in one comparable form, whichever parser it came through: the shared
 * request schema where it reads (range dates coerced, keys it does not know
 * stripped), else the loose group shape; then as JSON, so a Date and its
 * stored ISO text compare equal. Null when it is not a group of conditions.
 */
function comparableRule(value: unknown): unknown {
  const strict = filterConditionGroupShapeSchema.safeParse(value);
  if (strict.success) return JSON.parse(JSON.stringify(strict.data));
  const loose = parseGroupFilterShape(value);
  return loose.ok ? JSON.parse(JSON.stringify(loose.filter)) : null;
}

/**
 * Whether a rule sent in a request is the stored rule, unchanged: compared in
 * the same normalized form on both sides, so a rule a form or body parser
 * sent back (dates coerced, extra keys stripped) is not read as a change
 * (#14387).
 */
export function isUnchangedStoredRule(sent: unknown, stored: unknown): boolean {
  const a = comparableRule(sent);
  return a !== null && isDeepStrictEqual(a, comparableRule(stored));
}
