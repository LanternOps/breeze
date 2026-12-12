import { z } from 'zod';
import type { FilterConditionGroup } from '@breeze/shared/types/filters';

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
 * walks, about 1,800 for serialization, on Node 22 on Linux). The write paths
 * set no depth bound of their own; their validation fails somewhere past
 * several hundred nested groups. A stored rule deeper than this bound is
 * reported as an invalid rule and returned as null where it is read.
 */
export const MAX_STORED_RULE_DEPTH = 200;

/**
 * Whether `value` nests objects and arrays more than `maxDepth` levels deep.
 * A scalar is level 0. Walks without recursion and stops at the first level
 * past the bound, so it answers for any value that was stored.
 */
export function storedRuleTooDeep(value: unknown, maxDepth: number = MAX_STORED_RULE_DEPTH): boolean {
  const pending: Array<{ value: unknown; depth: number }> = [{ value, depth: 0 }];
  while (pending.length > 0) {
    const { value: current, depth } = pending.pop()!;
    if (current === null || typeof current !== 'object') continue;
    if (depth + 1 > maxDepth) return true;
    for (const child of Array.isArray(current) ? current : Object.values(current)) {
      if (child !== null && typeof child === 'object') pending.push({ value: child, depth: depth + 1 });
    }
  }
  return false;
}

/**
 * A stored rule as a response returns it: as stored, or null when it nests
 * deeper than `MAX_STORED_RULE_DEPTH`, which the response could not serialize.
 */
export function storedRuleForResponse(value: unknown): unknown {
  return storedRuleTooDeep(value) ? null : value;
}
