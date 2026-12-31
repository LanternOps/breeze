/**
 * `POST /devices/query/counts` (feature #13852): counts over the device list's
 * own matching set, for a page's summary tiles. Each count is the list's total
 * for the same query with the count's filter ANDed in, so a tile and the list
 * under the matching quick filter cannot disagree: both are the one compiled
 * query (`prepareDeviceListQuery`), with its scope, exclusions (Quick Support,
 * parked, decommissioned unless asked), sites, groups, filter, search and
 * class. The query's page, sort, fields and `includeTotal` are validated as the
 * list validates them and change no count. A counts request and a list request
 * are separate reads.
 *
 * Checked before any statement, each a 400:
 *   - every count is a list query: the base filter ANDed with the count's
 *     filter is within the list's own bounds (`checkListFilterBounds`), at
 *     `counts.<i>.filter`;
 *   - one budget over the base filter and every count together
 *     (`MAX_COUNTS_CONDITIONS`, `MAX_COUNTS_VALUES`), at `counts`;
 *   - the query as the list checks it, at `query…`, and each count's filter as
 *     the list checks a filter, at `counts.<i>.filter…`.
 *
 * Reads, in sequence:
 *   1. the references the request names (`prepareDeviceListQuery`), groups
 *      in a count's filter included, one read (only when it names any);
 *   2. every count in one statement: per listed class, one scan of the
 *      class's matching rows with one `count(*) FILTER (WHERE …)` per count,
 *      summed over the classes.
 * No row and no projection value is read. A value the database refuses while
 * reading (SQLSTATE class 22) is the list's 400 with an empty path: the filter
 * that held it cannot be named. Each read runs under the list's request
 * deadline (`boundedRead`).
 */
import { sql, type SQL } from 'drizzle-orm';
import {
  checkListFilterBounds,
  ERROR_CODES,
  type DeviceListCounts,
  type DeviceListCountRequest,
  type DeviceListQueryInput,
  type DeviceRowClass,
  type FilterCondition,
  type FilterConditionGroup,
} from '@breeze/shared';
import { devices, discoveredAssets, manualAssets } from '../../db/schema';
import { buildGroupSQLForClass } from './classes';
import { DeviceListQueryError, invalidListQuery } from './errors';
import { assertFactPermissions, factNamesInFilter } from './factPermissions';
import { allOf, compileDeviceListFilterParts, validateDeviceListFilter, withScalarOperands } from './filter';
import { listFilterFields } from './listFields';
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
type CountConditions = (Record<DeviceRowClass, SQL> & {
  /** The joins the agent condition reads (`filterRead` of its projections); the statement joins each once. */
  agentReads?: ReadonlySet<SQL>;
}) | null;

/** Each class's table. Read per call: route tests mock the schema module partially. */
function classTable(cls: DeviceRowClass): SQL {
  if (cls === 'network') return sql`${discoveredAssets}`;
  if (cls === 'manual') return sql`${manualAssets}`;
  return sql`${devices}`;
}

// ---------------------------------------------------------------------------
// The request-wide budget
// ---------------------------------------------------------------------------

/**
 * The most filter conditions (leaves) one counts request holds, the base
 * filter and every count's together: 8 tiles of a few conditions each beside
 * a base filter.
 */
export const MAX_COUNTS_CONDITIONS = 64;
/** The most operand values one counts request holds, the same way: a list's entries, else 1 a condition. */
export const MAX_COUNTS_VALUES = 2000;

/*
 * Why these keep the statement far below the database driver's limit of
 * 65,534 bound parameters. Every filter (the base and each count) is compiled
 * into the statement once per listed class: three times for class `all`. A
 * condition binds its operand values plus a few constants (at most 6 counted
 * here, generously: a comparison binds 1, a projection field's cutoff 1 or 2).
 * The rest of each class's WHERE binds the scope ids (at most 100
 * organizations, 100 sites and 100 groups, `MAX_SCOPE_IDS`), a handful of
 * exclusion constants and the search (well under 20 together):
 *
 *   3 × (2,000 values + 6 × 64 conditions) + 3 × (300 ids + 20)
 *   = 3 × 2,384 + 960 = 8,112 parameters
 *
 * about an eighth of the limit. `queryCounts.test.ts` builds a request at
 * the budget with class `all` and checks the bound parameters stay under a
 * quarter of it (it binds 6,003).
 */

function isGroup(node: FilterCondition | FilterConditionGroup): node is FilterConditionGroup {
  return 'conditions' in node && Array.isArray((node as FilterConditionGroup).conditions);
}

/** The conditions and operand values of a filter. */
function filterSize(filter: FilterConditionGroup | undefined): { conditions: number; values: number } {
  const size = { conditions: 0, values: 0 };
  const stack: Array<FilterCondition | FilterConditionGroup> = filter ? [filter] : [];
  while (stack.length > 0) {
    const node = stack.pop()!;
    if (isGroup(node)) {
      stack.push(...(node.conditions as Array<FilterCondition | FilterConditionGroup>));
      continue;
    }
    size.conditions += 1;
    size.values += Array.isArray(node.value) ? node.value.length : node.value === undefined ? 0 : 1;
  }
  return size;
}

function assertWithinBudget(query: DeviceListQueryInput, counts: readonly DeviceListCountRequest[]): void {
  const total = [query.filter, ...counts.map((count) => count.filter)]
    .map(filterSize)
    .reduce((sum, size) => ({ conditions: sum.conditions + size.conditions, values: sum.values + size.values }), { conditions: 0, values: 0 });
  if (total.conditions > MAX_COUNTS_CONDITIONS) {
    throw invalidListQuery(
      `A counts request holds at most ${MAX_COUNTS_CONDITIONS} conditions, its query's filter and every count's together; this one holds ${total.conditions}`,
      ['counts'],
    );
  }
  if (total.values > MAX_COUNTS_VALUES) {
    throw invalidListQuery(
      `A counts request holds at most ${MAX_COUNTS_VALUES.toLocaleString('en-US')} values, its query's filter and every count's together; this one holds ${total.values.toLocaleString('en-US')}`,
      ['counts'],
    );
  }
}

/** An AND group contributes its conditions; any other group is one condition (as the web list combines a preset with a filter). */
const andParts = (group: FilterConditionGroup): FilterConditionGroup['conditions'] =>
  (group.operator === 'AND' ? group.conditions : [group]);

/** Each count with the base is a filter the list itself would take. */
function assertCountsAreListQueries(query: DeviceListQueryInput, counts: readonly DeviceListCountRequest[]): void {
  counts.forEach((count, index) => {
    if (!count.filter || !query.filter) return;
    const combined = { operator: 'AND', conditions: [...andParts(query.filter), ...andParts(count.filter)] };
    const issue = checkListFilterBounds(combined);
    if (issue) {
      throw invalidListQuery(`This count with the query's filter is not a list query: ${issue.message}`, ['counts', index, 'filter']);
    }
  });
}

// ---------------------------------------------------------------------------
// Error paths, relative to the request body
// ---------------------------------------------------------------------------

/** A refusal of the query names it under `query`. */
function underQuery(error: unknown): unknown {
  if (!(error instanceof DeviceListQueryError) || !error.details?.path) return error;
  return new DeviceListQueryError(error.status, error.errorCode, error.message, { path: ['query', ...error.details.path] }, { cause: error });
}

/** A value the database refused while reading: which filter held it cannot be named. */
function unnamedValue(error: unknown): unknown {
  if (!(error instanceof DeviceListQueryError) || error.errorCode !== ERROR_CODES.INVALID_LIST_QUERY) return error;
  // `boundedRead` answers a refused value at `filter`; every other refusal was raised, with its own path, before any read.
  const path = error.details?.path;
  if (!path || path.length !== 1 || path[0] !== 'filter') return error;
  return new DeviceListQueryError(error.status, error.errorCode, error.message, { path: [] }, { cause: error });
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
  permissions: DeviceListPermissions,
): CountConditions[] {
  const fieldNames = new Set(projections.filterFields.keys());
  const fields = listFilterFields(projections.filterFields, permissions);
  return counts.map((count, index) => {
    if (!count.filter) return null;
    // As the list reads its own filter: a one-item list where one value is expected is that value.
    try {
      // Compiled in the form the check returns (#14387).
      const filter = validateDeviceListFilter(withScalarOperands(count.filter), fieldNames);
      const { condition, own, reads } = compileDeviceListFilterParts(filter, fields, projections.filterReads);
      return {
        agent: allOf([...own, condition]),
        agentReads: reads,
        network: buildGroupSQLForClass(filter, 'network'),
        manual: buildGroupSQLForClass(filter, 'manual'),
      };
    } catch (error) {
      throw underCount(error, index);
    }
  });
}

const alias = (index: number) => sql.raw(`count_${index}`);

/**
 * Every count in one statement: one scan per listed class, each count a FILTER
 * over that scan, summed. A read several counts test (at most one row per
 * device) is joined to the agents' scan once, not once per count.
 */
export function countsStatement(compiled: Pick<CompiledDeviceListQuery, 'classes' | 'where'>, conditions: readonly CountConditions[]): SQL {
  const perClass = compiled.classes.map((cls) => {
    const columns = conditions.map((condition, index) => (condition
      ? sql`count(*) FILTER (WHERE ${condition[cls]}) AS ${alias(index)}`
      : sql`count(*) AS ${alias(index)}`));
    const reads = cls === 'agent' ? [...new Set(conditions.flatMap((condition) => [...(condition?.agentReads ?? [])]))] : [];
    const from = sql.join([classTable(cls), ...reads], sql` `);
    return sql`SELECT ${sql.join(columns, sql`, `)} FROM ${from} WHERE ${compiled.where[cls]}`;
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

  // Every refusal before any statement: the request's size, then the query's
  // own (compiled again by `prepareDeviceListQuery`, which is pure until it
  // reads) and each count's.
  assertWithinBudget(query, counts);
  assertCountsAreListQueries(query, counts);
  assertFactPermissions(counts.flatMap((count) => factNamesInFilter(count.filter)), permissions);
  let checked: CompiledDeviceListQuery;
  try {
    checked = compileDeviceListQuery(auth, permissions, query);
  } catch (error) {
    throw underQuery(error);
  }
  compileCounts(counts, checked.projections, permissions);

  const namedGroupIds = counts.flatMap((count) => groupIdsInFilter(count.filter));
  let row: Record<string, unknown> | undefined;
  let conditions: CountConditions[];
  try {
    const compiled = await prepareDeviceListQuery(auth, permissions, query, deadline, clock, namedGroupIds);
    // Compiled again with the projections the list reads with (a projection whose args were read first has them now).
    conditions = compileCounts(counts, compiled.projections, permissions);
    const statement = countsStatement(compiled, conditions);
    [row] = await boundedRead(deadline, clock, (tx) => tx.execute<Record<string, unknown>>(statement));
  } catch (error) {
    throw unnamedValue(error);
  }
  return {
    counts: Object.fromEntries(counts.map((count, index) => {
      // An aggregate always answers one row with every column: a missing one is a fault of ours, never a 0.
      const value = row?.[`count_${index}`];
      if (value === undefined || value === null || !Number.isFinite(Number(value))) {
        throw new Error(`The counts statement answered without count_${index}`);
      }
      return [count.key, Number(value)];
    })),
    evaluatedAt: new Date(clock()).toISOString(),
  };
}
