/**
 * Shared SQL pieces of the invoice, quote and contract lists: the search
 * pattern, the server-side sort, and the keyset ("rows after this row")
 * condition behind the `cursor` query parameter.
 */
import { sql, type AnyColumn, type SQL } from 'drizzle-orm';
import { organizations } from '../db/schema';
import { escapeLike } from '../utils/sql';

export type ListSortDirection = 'asc' | 'desc';

export interface ListSortSpec {
  /** Value the list is ordered by. NULL always sorts last, in both directions. */
  expr: SQL | AnyColumn;
  /** Postgres type of `expr`; the cursor row's value travels as text and is cast back to it. */
  type: 'timestamp' | 'date' | 'numeric' | 'text';
  dir: ListSortDirection;
}

/** `%text%` with the LIKE wildcards of the text itself taken literally, or null for a blank search. */
export function containsPattern(search: string | undefined): string | null {
  const text = search?.trim();
  return text ? `%${escapeLike(text)}%` : null;
}

/** Documents whose organization's current name contains the text: what the page's search matched. */
export function orgNameMatches(orgIdColumn: AnyColumn, pattern: string): SQL {
  return sql`${orgIdColumn} IN (SELECT search_org.id FROM ${organizations} search_org WHERE search_org.name ILIKE ${pattern})`;
}

/** The current name of the organization a document belongs to: what the list's Organization column shows. */
export function orgNameSql(orgIdColumn: AnyColumn): SQL<string> {
  return sql<string>`(SELECT list_org.name FROM ${organizations} list_org WHERE list_org.id = ${orgIdColumn})`;
}

export interface KeysetColumns { id: AnyColumn; createdAt: AnyColumn }

/** Chosen sort first, then newest first, then id: a total order, so no page repeats or skips a row. */
export function listOrderBy(cols: KeysetColumns, sort: ListSortSpec | null): SQL[] {
  const newestFirst = [sql`${cols.createdAt} DESC`, sql`${cols.id} DESC`];
  if (!sort) return newestFirst;
  return [sql`${sort.expr} ${sql.raw(sort.dir === 'asc' ? 'ASC' : 'DESC')} NULLS LAST`, ...newestFirst];
}

/** What the cursor lookup selects. Text, because a JS Date would drop the
 *  microseconds and with them every row that shares the cursor row's millisecond. */
export function cursorSelection(cols: KeysetColumns, sort: ListSortSpec | null) {
  return {
    createdAt: sql<string>`${cols.createdAt}::text`,
    value: sort ? sql<string | null>`(${sort.expr})::text` : sql<string | null>`NULL::text`,
  };
}

/** Rows that come after the cursor row in `listOrderBy` order. */
export function afterCursor(
  cols: KeysetColumns, sort: ListSortSpec | null, cursorId: string,
  at: { createdAt: string; value: string | null },
): SQL {
  const older = sql`(${cols.createdAt}, ${cols.id}) < (${at.createdAt}::timestamp, ${cursorId}::uuid)`;
  if (!sort) return older;
  if (at.value === null) return sql`(${sort.expr} IS NULL AND ${older})`;
  const value = sql`${at.value}::${sql.raw(sort.type)}`;
  const past = sort.dir === 'asc' ? sql`${sort.expr} > ${value}` : sql`${sort.expr} < ${value}`;
  return sql`(${past} OR ${sort.expr} IS NULL OR (${sort.expr} = ${value} AND ${older}))`;
}
