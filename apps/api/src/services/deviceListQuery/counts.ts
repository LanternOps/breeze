/**
 * `POST /devices/query/counts` (feature #13852): counts over the device list's
 * own matching set, for a page's summary tiles. Each count is the list's total
 * for the same query with the count's filter ANDed in, so a tile and the list
 * under the matching quick filter cannot disagree: both are the one compiled
 * query (`prepareDeviceListQuery`), with its scope, exclusions (Quick Support,
 * parked, decommissioned unless asked), sites, groups, filter, search and
 * class.
 *
 * Reads, in sequence:
 *   1. the references the request names (`prepareDeviceListQuery`), groups
 *      in a count's filter included, one read (only when it names any);
 *   2. every count in one statement: per listed class, one scan of the
 *      class's matching rows with one `count(*) FILTER (WHERE …)` per count,
 *      summed over the classes.
 * No row and no projection value is read. Every 400 and 403 is raised before
 * the first statement, but a value Postgres itself refuses while reading
 * (SQLSTATE class 22) is the list's 400 at `filter`, whichever filter held it.
 * Each read runs under the list's request deadline (`boundedRead`): each count
 * is held to the list filter's bounds on its own, so a request of 8 heavy
 * counts can meet LIST_QUERY_TIMEOUT where one list read would not.
 */
import { sql, type SQL } from 'drizzle-orm';
import type { DeviceListCounts, DeviceListCountRequest, DeviceListQueryInput, DeviceRowClass } from '@breeze/shared';
import { devices, discoveredAssets, manualAssets } from '../../db/schema';
import { buildGroupSQLForClass } from './classes';
import { DeviceListQueryError } from './errors';
import { compileDeviceListFilter, validateDeviceListFilter } from './filter';
import { groupIdsInFilter } from './groups';
import type { CompiledDeviceListProjections } from './projections/compile';
import {
  boundedRead,
  compileDeviceListQuery,
  DEVICE_LIST_REQUEST_DEADLINE_MS,
  prepareDeviceListQuery,
  type CompiledDeviceListQuery,
} from './run';
import type { DeviceListAuth, DeviceListPermissions } from './scope';

/** A count's extra condition on each class's rows; null: the class's whole matching set. */
type CountConditions = Record<DeviceRowClass, SQL> | null;

/** Each class's table. Read per call: route tests mock the schema module partially. */
function classTable(cls: DeviceRowClass): SQL {
  if (cls === 'network') return sql`${discoveredAssets}`;
  if (cls === 'manual') return sql`${manualAssets}`;
  return sql`${devices}`;
}

/** A refusal about a count's filter names the count: `counts.<i>.filter…` in place of `filter…`. */
function underCount(error: unknown, index: number): unknown {
  if (!(error instanceof DeviceListQueryError) || !error.details?.path) return error;
  const [head, ...rest] = error.details.path;
  const path = head === 'filter' ? ['counts', index, 'filter', ...rest] : ['counts', index, ...error.details.path];
  return new DeviceListQueryError(error.status, error.errorCode, error.message, { path }, { cause: error });
}

/**
 * Each count's condition per class, compiled as the list compiles its filter:
 * the agent branch through the projections the query includes (so a count may
 * test their fields, as the list's quick filters do), the network and manual
 * branches as the list compiles theirs.
 */
function compileCounts(
  counts: readonly DeviceListCountRequest[],
  projections: Pick<CompiledDeviceListProjections, 'filterFields' | 'filterReads'>,
): CountConditions[] {
  const fieldNames = new Set(projections.filterFields.keys());
  return counts.map((count, index) => {
    if (!count.filter) return null;
    try {
      validateDeviceListFilter(count.filter, fieldNames);
      return {
        agent: compileDeviceListFilter(count.filter, projections.filterFields, projections.filterReads),
        network: buildGroupSQLForClass(count.filter, 'network'),
        manual: buildGroupSQLForClass(count.filter, 'manual'),
      };
    } catch (error) {
      throw underCount(error, index);
    }
  });
}

const alias = (index: number) => sql.raw(`count_${index}`);

/** Every count in one statement: one scan per listed class, each count a FILTER over that scan, summed. */
export function countsStatement(compiled: Pick<CompiledDeviceListQuery, 'classes' | 'where'>, conditions: readonly CountConditions[]): SQL {
  const perClass = compiled.classes.map((cls) => {
    const columns = conditions.map((condition, index) => (condition
      ? sql`count(*) FILTER (WHERE ${condition[cls]}) AS ${alias(index)}`
      : sql`count(*) AS ${alias(index)}`));
    return sql`SELECT ${sql.join(columns, sql`, `)} FROM ${classTable(cls)} WHERE ${compiled.where[cls]}`;
  });
  const sums = conditions.map((_, index) => sql`coalesce(sum(per_class.${alias(index)}), 0)::int AS ${alias(index)}`);
  return sql`SELECT ${sql.join(sums, sql`, `)} FROM (${sql.join(perClass, sql` UNION ALL `)}) per_class`;
}

export interface ReadDeviceListCountsOptions {
  /** Milliseconds now; tests replace it. */
  clock?: () => number;
}

export async function readDeviceListCounts(
  auth: DeviceListAuth,
  permissions: DeviceListPermissions,
  query: DeviceListQueryInput,
  counts: readonly DeviceListCountRequest[],
  options: ReadDeviceListCountsOptions = {},
): Promise<DeviceListCounts> {
  const clock = options.clock ?? Date.now;
  const deadline = clock() + DEVICE_LIST_REQUEST_DEADLINE_MS;

  // Every refusal before any statement: the query's own (compiled again by
  // `prepareDeviceListQuery`, which is pure until it reads) and each count's.
  compileCounts(counts, compileDeviceListQuery(auth, permissions, query).projections);

  const namedGroupIds = counts.flatMap((count) => groupIdsInFilter(count.filter));
  const compiled = await prepareDeviceListQuery(auth, permissions, query, deadline, clock, namedGroupIds);
  // Compiled again with the projections the list reads with (a projection whose args were read first has them now).
  const conditions = compileCounts(counts, compiled.projections);

  const statement = countsStatement(compiled, conditions);
  const [row] = await boundedRead(deadline, clock, (tx) => tx.execute<Record<string, unknown>>(statement));
  return {
    counts: Object.fromEntries(counts.map((count, index) => [count.key, Number(row?.[`count_${index}`] ?? 0)])),
    evaluatedAt: new Date(clock()).toISOString(),
  };
}
