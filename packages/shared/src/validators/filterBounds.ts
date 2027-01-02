import { z } from 'zod';
import { ERROR_CODES } from '../constants/errorCodes';

/**
 * The size limits of a filter (a group of conditions and nested groups) that a
 * request carries: the filter preview, saved filters, device group rules,
 * alert device filters, automation and deployment targets.
 *
 * They apply to incoming requests only. A rule already stored is read and
 * evaluated as it is, whatever its size; readers of stored documents parse
 * with `filterConditionGroupShapeSchema`, which sets no limit.
 */

/** Most conditions in one filter: every entry of every `conditions` list, nested groups included. */
export const MAX_FILTER_CONDITIONS = 500;

/**
 * Deepest nesting of a filter, in JSON levels (objects and arrays). Each
 * nested group takes two levels (the group and its condition list), so this is
 * about 100 nested groups. It is also the depth at which a stored rule is read
 * (the API's `MAX_STORED_RULE_DEPTH`), so a filter a request may send is
 * always one the stored-rule readers accept, and it sits far below the depth
 * at which the recursive walks of a rule overflow the stack.
 */
export const MAX_FILTER_DEPTH = 200;

export type FilterBoundsIssue = { kind: 'conditions' | 'depth'; message: string };

export const FILTER_TOO_MANY_CONDITIONS_MESSAGE = `A filter may hold at most ${MAX_FILTER_CONDITIONS} conditions`;
export const FILTER_TOO_DEEP_MESSAGE = `A filter may nest at most ${MAX_FILTER_DEPTH} levels deep`;

/**
 * Whether `value` nests objects and arrays more than `maxDepth` levels deep.
 * A scalar is level 0. Walks without recursion and stops at the first level
 * past the bound, so it answers for a value of any depth.
 */
export function jsonNestingExceeds(value: unknown, maxDepth: number): boolean {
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
 * Checks a filter against `MAX_FILTER_DEPTH` and `MAX_FILTER_CONDITIONS`
 * before any recursive parse of it. Iterative, and it stops at the first
 * excess. A value that is not an object is left for the schema to refuse.
 */
export function checkFilterBounds(raw: unknown): FilterBoundsIssue | null {
  if (raw === null || typeof raw !== 'object') return null;
  if (jsonNestingExceeds(raw, MAX_FILTER_DEPTH)) return { kind: 'depth', message: FILTER_TOO_DEEP_MESSAGE };

  // The depth is bounded now, so this walk is too.
  let conditions = 0;
  const pending: unknown[] = [raw];
  while (pending.length > 0) {
    const node = pending.pop();
    if (node === null || typeof node !== 'object' || Array.isArray(node)) continue;
    const list = (node as { conditions?: unknown }).conditions;
    if (!Array.isArray(list)) continue;
    conditions += list.length;
    if (conditions > MAX_FILTER_CONDITIONS) return { kind: 'conditions', message: FILTER_TOO_MANY_CONDITIONS_MESSAGE };
    for (const child of list) pending.push(child);
  }
  return null;
}

/**
 * `schema`, with the filter limits checked first. A filter over a limit is
 * refused with one issue whose `params.code` is `FILTER_TOO_LARGE` (the API's
 * validation 400 carries it as `code`), and `schema` never parses it.
 */
export function withFilterBounds<T extends z.ZodType>(schema: T) {
  return z
    .unknown()
    .superRefine((value, ctx) => {
      const issue = checkFilterBounds(value);
      if (issue) ctx.addIssue({ code: 'custom', message: issue.message, params: { code: ERROR_CODES.FILTER_TOO_LARGE } });
    })
    .pipe(schema);
}
