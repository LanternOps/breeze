import { z } from 'zod';
import { DEVICE_LIST_PAGE_SIZES } from '../types/deviceList';
import type { DeviceListPageSize } from '../types/deviceList';
import { isDeviceListSortKey } from '../constants/deviceListColumns';
import { MAX_PROJECTIONS } from '../constants/deviceListLimits';
import { filterConditionGroupSchema } from './filters';
import type { FilterConditionGroup } from '../types/filters';

export const MAX_LIST_FILTER_CONDITIONS = 20; // leaves, counted recursively
export const MAX_LIST_FILTER_DEPTH = 3; // the root group is depth 1
export const MAX_FILTER_VALUES = 500; // per array operand
export { MAX_PROJECTIONS };
export const MAX_SCOPE_IDS = 100;

export interface ListFilterBoundsIssue {
  kind: 'depth' | 'conditions' | 'values';
  path: (string | number)[];
  message: string;
}

type Frame = { node: unknown; depth: number; path: (string | number)[] };

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * Walks the raw JSON filter with an explicit stack (never recursion, so a
 * 10,000-deep payload cannot overflow the call stack) and stops at the first
 * excess. A group is an object with a `conditions` array; any other entry of a
 * `conditions` array is a leaf. Run it BEFORE the recursive filter schema.
 */
export function checkListFilterBounds(raw: unknown): ListFilterBoundsIssue | null {
  if (!isRecord(raw)) return null;
  const stack: Frame[] = [{ node: raw, depth: 1, path: [] }];
  let leaves = 0;
  while (stack.length > 0) {
    const { node, depth, path } = stack.pop()!;
    if (!isRecord(node) || !Array.isArray(node.conditions)) continue;
    if (depth > MAX_LIST_FILTER_DEPTH) {
      return { kind: 'depth', path, message: `Filter groups nest at most ${MAX_LIST_FILTER_DEPTH} levels deep` };
    }
    const conditions = node.conditions as unknown[];
    for (let i = 0; i < conditions.length; i++) {
      const child = conditions[i];
      const childPath = [...path, 'conditions', i];
      if (isRecord(child) && Array.isArray(child.conditions)) {
        stack.push({ node: child, depth: depth + 1, path: childPath });
        continue;
      }
      leaves++;
      if (leaves > MAX_LIST_FILTER_CONDITIONS) {
        return { kind: 'conditions', path: childPath, message: `A filter has at most ${MAX_LIST_FILTER_CONDITIONS} conditions` };
      }
      if (isRecord(child) && Array.isArray(child.value) && child.value.length > MAX_FILTER_VALUES) {
        return {
          kind: 'values',
          path: [...childPath, 'value'],
          message: `A filter value list has at most ${MAX_FILTER_VALUES} entries`,
        };
      }
    }
  }
  return null;
}

const filterField = z.unknown().superRefine((raw, ctx) => {
  const issue = checkListFilterBounds(raw);
  if (issue) ctx.addIssue({ code: 'custom', path: issue.path, message: issue.message, params: { kind: issue.kind } });
}).pipe(filterConditionGroupSchema)
  // Operators and fields were checked by the filter schema; the API checks
  // fields against its catalog before compiling.
  .transform((group) => group as FilterConditionGroup);

const idList = z.array(z.string().guid()).max(MAX_SCOPE_IDS);

export const deviceListQuerySchema = z
  .object({
    scope: z
      .object({ orgIds: idList.optional(), siteIds: idList.optional(), groupIds: idList.optional() })
      .strict(),
    class: z.enum(['agent', 'network', 'manual', 'all']),
    filter: filterField.optional(),
    search: z.string().trim().min(2).max(100).optional(),
    sort: z
      .object({
        key: z.string().refine(isDeviceListSortKey, { message: 'Unknown sort key' }),
        dir: z.enum(['asc', 'desc']),
      })
      .strict()
      .optional(),
    page: z.number().int().min(1).max(10000),
    pageSize: z
      .number()
      .refine((n): n is DeviceListPageSize => (DEVICE_LIST_PAGE_SIZES as readonly number[]).includes(n), {
        message: `pageSize must be one of ${DEVICE_LIST_PAGE_SIZES.join(', ')}`,
      }),
    include: z
      .array(z.object({ name: z.string().min(1).max(64), args: z.unknown().optional() }))
      .max(MAX_PROJECTIONS)
      .optional(),
    includeDecommissioned: z.boolean().optional(),
    includeTotal: z.boolean().optional(),
    fields: z
      .array(z.enum(['disks', 'warranty', 'customFields']))
      .refine((a) => new Set(a).size === a.length, { message: 'fields must be unique' })
      .optional(),
  })
  .strict();

export type DeviceListQueryInput = z.infer<typeof deviceListQuerySchema>;

/** The most counts one `POST /devices/query/counts` request reads. */
export const MAX_LIST_COUNTS = 8;
/** A count's key: a letter, then letters and digits. */
export const LIST_COUNT_KEY_PATTERN = /^[a-zA-Z][a-zA-Z0-9]{0,31}$/;

/**
 * `POST /devices/query/counts` (feature #13852): the list's query and the
 * counts to read over it. Each count's filter is bounded as the list's own
 * (`checkListFilterBounds`) and ANDed beside it, never nested in it.
 *
 * `query` is the list's whole query and is validated as the list validates it,
 * but its `page`, `pageSize`, `sort`, `fields` and `includeTotal` do not change
 * any count. A counts request and a list request are separate reads: a page
 * read beside it may see a different moment.
 *
 * The API adds what one statement of every count needs: each count with the
 * query's filter must itself be a filter the list takes, and the query's
 * filter and every count's together hold at most 64 conditions and 2,000
 * operand values (`services/deviceListQuery/counts.ts`).
 */
export const deviceListCountsSchema = z
  .object({
    query: deviceListQuerySchema,
    counts: z
      .array(z.object({ key: z.string().regex(LIST_COUNT_KEY_PATTERN, 'A count key is a letter, then letters and digits'), filter: filterField.optional() }).strict())
      .min(1)
      .max(MAX_LIST_COUNTS)
      .refine((counts) => new Set(counts.map((count) => count.key)).size === counts.length, { message: 'Count keys must be unique' }),
  })
  .strict();

export type DeviceListCountsInput = z.infer<typeof deviceListCountsSchema>;
