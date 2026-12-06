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
