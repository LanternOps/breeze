/**
 * `sort` and `order` of a list that is read page by page with an offset.
 *
 * A route names its columns; the chosen one leads, and the order the list has
 * without a choice, which ends with the id, follows it. So no two pages show
 * the same row, and without `sort` nothing changes.
 */
import { sql, type AnyColumn, type SQL } from 'drizzle-orm';
import { z } from 'zod';

/** For the query schema of the route: any other name or direction is a 400. */
export const listSortParams = <K extends string>(columns: readonly [K, ...K[]]) => ({
  sort: z.enum(columns).optional(),
  order: z.enum(['asc', 'desc']).optional(),
});

/** Text without regard to upper and lower case; an empty one counts as no value. */
export const textOrder = (value: SQL | AnyColumn): SQL => sql`NULLIF(lower(${value}), '')`;

/** The leading part of ORDER BY; nothing without a choice. Empty values stand last in both directions. */
export function chosenOrder<K extends string>(
  columns: Record<K, SQL | AnyColumn>,
  chosen: { sort?: K; order?: 'asc' | 'desc' },
): SQL[] {
  if (!chosen.sort) return [];
  return [sql`${columns[chosen.sort]} ${sql.raw(chosen.order === 'desc' ? 'DESC' : 'ASC')} NULLS LAST`];
}
