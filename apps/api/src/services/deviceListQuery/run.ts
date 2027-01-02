/**
 * `POST /devices/query` (feature #13852, contract C2): one page of devices
 * across every organization in the caller's scope, filtered, searched and
 * sorted in the database. Agent devices (W1a), network and manual assets
 * (W3a1, `classes.ts`): one class, or all three in one order.
 *
 * Reads, in sequence, never concurrently:
 *   1. the references the request names, one read (only when it names a
 *      group in `scope.groupIds` or a `groupId` condition, or includes a
 *      projection whose args need a check, such as a `patch` ring). A
 *      projection whose args must be read before its SQL is known
 *      (`admission`: the group, its access and its rule) adds its own
 *      bounded read here;
 *   2. the page, one statement (per-row fields come from one-to-one joins and
 *      laterals evaluated for the page's rows only);
 *   3. the reachability of the page's network rows (only when the page holds
 *      one): the three batched reads `GET /devices/network` makes, for the
 *      page's rows only;
 *   4. the exact total and the count of each class, one statement with the
 *      same conditions (skipped with `includeTotal: false`).
 * None of them depends on how many organizations the caller can reach.
 *
 * Each read runs under `withFilterStatementTimeout` with what is left of a
 * whole-request deadline (at most 500 ms a statement), with JIT off (see
 * `LIST_READ_JIT_OFF`). A spent deadline or a cancelled statement is
 * LIST_QUERY_TIMEOUT: never a partial page.
 */
import { and, sql, type SQL } from 'drizzle-orm';
import type { DeviceListPage, DeviceListQueryInput, DeviceRowClass, DeviceSummary } from '@breeze/shared';
import {
  deviceHardware,
  deviceHardwareHealth,
  deviceReliability,
  devices,
  organizations,
  sites,
} from '../../db/schema';
import { deviceSearchCondition } from '../../routes/devices/searchFilter';
import { loadReachability } from '../assetReachabilityLoader';
import {
  FILTER_QUERY_TIMEOUT_MS,
  FilterQueryTimeoutError,
  withFilterStatementTimeout,
  type FilterQueryTx,
} from '../filterEngine';
import { runOnDbTransaction } from '../../db';
import { pgErrorCode } from '../../utils/pgErrors';
import {
  assetBranchWhere,
  buildClassUnionOrder,
  classCountsStatement,
  classesOf,
  classUnionPageStatement,
  type ClassUnionOrder,
} from './classes';
import { candidateKeysCtes, LIST_KEYS, listKeyId } from './candidates';
import { invalidListQuery, listQueryTimeout, type DeviceListReadName } from './errors';
import { assertFactPermissions, factNamesInQuery } from './factPermissions';
import { compileDeviceListFilter, validateDeviceListFilter, withScalarOperands } from './filter';
import { listFilterFields } from './listFields';
import { assertReadableGroups, groupScopeCondition, requestedGroupIds } from './groups';
import {
  compileDeviceListProjections,
  emptyProjections,
  projectionColumns,
  readProjections,
  type CompiledDeviceListProjections,
  type ResolvedProjectionArgs,
} from './projections/compile';
import {
  agentRowColumns,
  agentRowJoins,
  toAgentSummary,
  toManualSummary,
  toNetworkSummary,
  vmGuestTable,
  type DeviceListField,
} from './rows';
import { deviceListScopeConditions, type DeviceListAuth, type DeviceListPermissions } from './scope';
import { buildDeviceListOrder, type DeviceListOrder } from './sort';

export { iso } from './rows';

/** The whole request's time budget, started before the first read. */
export const DEVICE_LIST_REQUEST_DEADLINE_MS = 1500;
/** The most one statement may take (the filter engine's bound). */
export const DEVICE_LIST_STATEMENT_TIMEOUT_MS = FILTER_QUERY_TIMEOUT_MS;

export interface RunDeviceListOptions {
  /** Read only the total (the benchmark's count case). */
  countOnly?: boolean;
  /** Milliseconds now; tests replace it. */
  clock?: () => number;
}

export type DeviceListBranchWhere = Record<DeviceRowClass, SQL>;

export interface CompiledDeviceListQuery {
  /** The classes the request lists. */
  classes: DeviceRowClass[];
  /**
   * The WHERE of every class branch, compiled for all three whatever the
   * request lists, so the class counts do not depend on the class asked for.
   */
  where: DeviceListBranchWhere;
  /** Class `agent` alone keeps the agent page statement and its order (custom fields too). */
  order: { kind: 'agent'; agent: DeviceListOrder } | { kind: 'union'; union: ClassUnionOrder };
  groupIds: string[];
  projections: CompiledDeviceListProjections;
  /**
   * The guest VMs (`vmGuestTable`) a VM host's `vmGuestTotal` counts: those the
   * caller may read, whatever the request filters, searches or chooses.
   * Absent, the total is not read ({@link withoutVmGuestTotal}).
   */
  vmGuestReadable?: SQL;
}

/** Everything checked and compiled before any statement: every 400 and 403 is raised here. */
export function compileDeviceListQuery(
  auth: DeviceListAuth,
  permissions: DeviceListPermissions,
  query: DeviceListQueryInput,
  resolved?: ResolvedProjectionArgs,
): CompiledDeviceListQuery {
  assertFactPermissions(factNamesInQuery(query), permissions);
  // Checked and compiled with each one-item list read as its value where one value is expected.
  if (query.filter) query = { ...query, filter: withScalarOperands(query.filter) };
  const projections = compileDeviceListProjections(query.include, resolved);
  // Compiled in the form the check returns, each value in its column's kind (#14387).
  if (query.filter) query = { ...query, filter: validateDeviceListFilter(query.filter, new Set(projections.filterFields.keys())) };
  const classes = classesOf(query.class);
  const order: CompiledDeviceListQuery['order'] = query.class === 'agent'
    ? { kind: 'agent', agent: buildDeviceListOrder(query.sort, undefined, projections.sortKeys) }
    : { kind: 'union', union: buildClassUnionOrder(query.sort, classes, projections.sortKeys) };
  const scope = deviceListScopeConditions(auth, permissions, query);
  const scopeGroupIds = [...new Set((query.scope.groupIds ?? []).map((id) => id.toLowerCase()))];
  const agent = and(
    ...scope,
    groupScopeCondition(scopeGroupIds),
    query.filter ? compileDeviceListFilter(query.filter, listFilterFields(projections.filterFields, permissions), projections.filterReads) : undefined,
    query.search ? deviceSearchCondition(query.search, 'list') : undefined,
  ) as SQL;
  return {
    classes,
    where: {
      agent,
      network: assetBranchWhere(auth, permissions, query, 'network'),
      manual: assetBranchWhere(auth, permissions, query, 'manual'),
    },
    order,
    groupIds: requestedGroupIds(query.scope.groupIds, query.filter),
    projections,
    vmGuestReadable: and(...deviceListScopeConditions(
      auth, permissions, { scope: {}, includeDecommissioned: query.includeDecommissioned }, vmGuestTable(),
    )),
  };
}

/**
 * The compiled query, ready to read: everything checked before any statement
 * (`compileDeviceListQuery`), the references the request names checked in the
 * first read ({@link assertCompiledGroupsReadable}), and the projections whose
 * args must be read first (`admission`) compiled with what the caller may read.
 * Every consumer of the list's matching set starts here (the list, the targets,
 * the export, the counts), so each has the same set. Narrow or strip the result, never a
 * query compiled before it.
 */
export async function prepareDeviceListQuery(
  auth: DeviceListAuth,
  permissions: DeviceListPermissions,
  query: DeviceListQueryInput,
  deadline: number,
  clock: () => number,
  /** Groups the request names outside its query (a count's filter, `counts.ts`): checked in the same read. */
  namedGroupIds: readonly string[] = [],
): Promise<CompiledDeviceListQuery> {
  const compiled = compileDeviceListQuery(auth, permissions, query);
  const groupIds = namedGroupIds.length === 0
    ? compiled.groupIds
    : [...new Set([...compiled.groupIds, ...namedGroupIds.map((id) => id.toLowerCase())])];
  await assertCompiledGroupsReadable({ ...compiled, groupIds }, auth, permissions, deadline, clock);
  const { argResolvers } = compiled.projections;
  if (argResolvers.length === 0) return compiled;
  const resolved = new Map<string, unknown>();
  for (const { name, resolve } of argResolvers) {
    resolved.set(name, await boundedRead(deadline, clock, (tx) => runOnDbTransaction(tx, () => resolve(auth, permissions, query.scope)), undefined, 'references'));
  }
  return compileDeviceListQuery(auth, permissions, query, resolved);
}

/** The compiled query with one more condition ANDed into each named branch (targets, export). */
export function narrowBranches(
  compiled: CompiledDeviceListQuery,
  extra: Partial<Record<DeviceRowClass, SQL>>,
): CompiledDeviceListQuery {
  const where = { ...compiled.where };
  for (const cls of Object.keys(extra) as DeviceRowClass[]) {
    const condition = extra[cls];
    if (condition) where[cls] = and(where[cls], condition) as SQL;
  }
  return { ...compiled, where };
}

/**
 * Turns JIT off for the read's transaction, before its statement.
 *
 * JIT compilation happens when the statement starts and counts toward its
 * `statement_timeout`. The page statement is a handful of one-to-one joins and
 * laterals over at most one page of rows, but its estimated cost can pass
 * jit_above_cost (100,000) and the inline and optimize thresholds (500,000):
 * on tables without statistics it is priced at about 1.4M. Postgres 16 then
 * compiled 103 functions before running a statement that takes under 1 ms:
 * 400 to 570 ms through the API (1.2 to 2.0 s under EXPLAIN ANALYZE), so
 * such a request was LIST_QUERY_TIMEOUT about half the time. No read here can
 * earn that back inside a 500 ms budget.
 *
 * Transaction-local, so it also lasts for the rest of the request's
 * transaction once the read's savepoint is released (as
 * `disableJitForIndexReads` does for the backup index readers). A no-op where
 * Postgres has no JIT. No parameters: one simple-protocol message.
 */
export const LIST_READ_JIT_OFF = sql.raw(`SELECT set_config('jit', 'off', true)`);

/**
 * One read under what is left of the deadline, with JIT off; LIST_QUERY_TIMEOUT when nothing
 * is left or it is cancelled. A Postgres data exception (SQLSTATE class 22: a
 * filter value that is not a valid uuid, date, number or regular expression
 * for its field) comes from the request's own values, so it is the 400 the
 * catalog check could not give up front. Every other error keeps its 500.
 * The catch sits outside the helper's savepoint, which has rolled back.
 * `read` names the read on the timeout, for the route's log line.
 */
export async function boundedRead<T>(
  deadline: number,
  clock: () => number,
  run: (tx: FilterQueryTx) => Promise<T>,
  statementMs: number = DEVICE_LIST_STATEMENT_TIMEOUT_MS,
  read?: DeviceListReadName,
): Promise<T> {
  const remaining = Math.floor(deadline - clock());
  if (remaining < 1) throw listQueryTimeout(undefined, read);
  try {
    return await withFilterStatementTimeout(async (tx) => {
      await tx.execute(LIST_READ_JIT_OFF);
      return run(tx);
    }, { timeoutMs: Math.min(statementMs, remaining) });
  } catch (error) {
    if (error instanceof FilterQueryTimeoutError) throw listQueryTimeout(error, read);
    if (pgErrorCode(error)?.startsWith('22')) {
      throw invalidListQuery('A filter value is not valid for its field', ['filter']);
    }
    throw error;
  }
}

export async function runDeviceListQuery(
  auth: DeviceListAuth,
  permissions: DeviceListPermissions,
  query: DeviceListQueryInput,
  options: RunDeviceListOptions = {},
): Promise<DeviceListPage> {
  const clock = options.clock ?? Date.now;
  const deadline = clock() + DEVICE_LIST_REQUEST_DEADLINE_MS;
  const compiled = await prepareDeviceListQuery(auth, permissions, query, deadline, clock);

  let data: DeviceSummary[] = [];
  if (!options.countOnly) {
    data = await readDeviceListRows(compiled, query, {
      limit: query.pageSize,
      offset: (query.page - 1) * query.pageSize,
    }, deadline, clock);
  }

  let total: number | null = null;
  let classCounts: DeviceListPage['classCounts'];
  if (query.includeTotal !== false || options.countOnly) {
    classCounts = await readClassCounts(compiled, deadline, clock);
    total = compiled.classes.reduce((sum, cls) => sum + classCounts![cls], 0);
  }

  return {
    data,
    pagination: { page: query.page, pageSize: query.pageSize, total },
    ...(classCounts ? { classCounts } : {}),
    appliedSort: query.sort ? { key: query.sort.key, dir: query.sort.dir } : null,
    evaluatedAt: new Date(clock()).toISOString(),
  };
}

/**
 * Read 1: every named device group must be readable
 * ({@link assertReadableGroups}), and so must anything an included
 * projection's args name (a `patch` ring). Skipped when there is nothing to
 * check, so such a request keeps only its page and count reads.
 */
export async function assertCompiledGroupsReadable(
  compiled: CompiledDeviceListQuery,
  auth: DeviceListAuth,
  permissions: DeviceListPermissions,
  deadline: number,
  clock: () => number,
): Promise<void> {
  const { argChecks } = compiled.projections;
  if (compiled.groupIds.length === 0 && argChecks.length === 0) return;
  await boundedRead(deadline, clock, async (tx) => {
    await assertReadableGroups(tx, auth, permissions, compiled.groupIds);
    for (const check of argChecks) await check(tx, auth);
  }, undefined, 'references');
}

/**
 * Reads 2 and 3: the rows of one window of the compiled query, in its order,
 * then the reachability of its network rows. The list reads one page; the
 * export (`export.ts`) reads its whole capped window the same way.
 *
 * Each included projection's value is read for the window's agent rows only
 * (its lateral, in the statement that reads a row's fields). Network and
 * manual rows have none of a projection's data (they have no inventory, patch
 * or policy rows), so they carry the projection's empty value.
 */
export async function readDeviceListRows(
  compiled: CompiledDeviceListQuery,
  query: Pick<DeviceListQueryInput, 'fields'>,
  window: { limit: number; offset: number },
  deadline: number,
  clock: () => number,
  /** Per-statement budget; the export reads a 10,001-row window under a larger one than a page. */
  statementMs: number = DEVICE_LIST_STATEMENT_TIMEOUT_MS,
): Promise<DeviceSummary[]> {
  const fields = new Set<DeviceListField>(query.fields ?? []);
  if (compiled.order.kind === 'agent') {
    const statement = agentPageStatement(compiled.where.agent, compiled.order.agent, fields, compiled.projections, window, compiled.vmGuestReadable);
    const rows = await boundedRead(deadline, clock, (tx) => tx.execute<Record<string, unknown>>(statement), statementMs, 'page');
    return [...rows].map((row) => withProjections(toAgentSummary(row, fields), readProjections(row, compiled.projections.names)));
  }

  const statement = classUnionPageStatement({
    classes: compiled.classes,
    where: compiled.where,
    order: compiled.order.union,
    fields,
    projections: compiled.projections,
    vmGuestReadable: compiled.vmGuestReadable,
    ...window,
  });
  const rows = [...await boundedRead(deadline, clock, (tx) => tx.execute<{ cls: DeviceRowClass; row: Record<string, unknown> }>(statement), statementMs, 'page')];
  const networkIds = rows.filter((r) => r.cls === 'network').map((r) => String(r.row.id));
  const reachability = networkIds.length > 0
    ? await boundedRead(deadline, clock, (tx) => loadReachability(networkIds, new Date(clock()), tx), statementMs, 'reachability')
    : new Map();
  const names = compiled.projections.names;
  return rows.map(({ cls, row }) => {
    if (cls === 'agent') return withProjections(toAgentSummary(row, fields), readProjections(row, names));
    const empty = emptyProjections(names, compiled.projections.empty);
    if (cls === 'network') return withProjections(toNetworkSummary(row, reachability.get(String(row.id)), fields), empty);
    return withProjections(toManualSummary(row, fields), empty);
  });
}

function withProjections(summary: DeviceSummary, projections: Record<string, unknown> | undefined): DeviceSummary {
  if (projections) summary.projections = projections;
  return summary;
}

/**
 * The compiled query without its projections' values: the same rows in the
 * same order (a projection's filter conditions are already in the WHERE, and a
 * projection sort keeps what its value reads), but no projection column or
 * join in the statement that reads the rows. The export writes only its
 * declared columns, so it reads no value it would not write.
 */
export function withoutProjectionValues(compiled: CompiledDeviceListQuery): CompiledDeviceListQuery {
  return { ...compiled, projections: { ...compiled.projections, names: [], columns: [], joins: [] } };
}

/** The compiled query without the guest total of its VM hosts: the export has no such column, so it does not read it. */
export function withoutVmGuestTotal(compiled: CompiledDeviceListQuery): CompiledDeviceListQuery {
  return { ...compiled, vmGuestReadable: undefined };
}

/** Read 4: the count of every class (the class segment's counts) in one statement. */
export async function readClassCounts(
  compiled: CompiledDeviceListQuery,
  deadline: number,
  clock: () => number,
): Promise<Record<DeviceRowClass, number>> {
  const statement = classCountsStatement(compiled.where);
  const [row] = await boundedRead(deadline, clock, (tx) =>
    tx.execute<{ agent_count: unknown; network_count: unknown; manual_count: unknown }>(statement), undefined, 'counts');
  return {
    agent: Number(row?.agent_count ?? 0),
    network: Number(row?.network_count ?? 0),
    manual: Number(row?.manual_count ?? 0),
  };
}

/**
 * A window of agent devices in one statement: the inner select orders and
 * cuts the rows (only the joins a sort key can read, plus a projection's
 * lateral when the sort is that projection's key), the outer one reads each
 * row's fields, and each included projection's value, for those rows only. A
 * sort value read over the matching devices at once (`candidates.ts`) has its
 * own statements in place of the inner select's joins.
 */
function agentPageStatement(
  where: SQL,
  order: DeviceListOrder,
  fields: ReadonlySet<DeviceListField>,
  projections: Pick<CompiledDeviceListProjections, 'columns' | 'joins'>,
  window: { limit: number; offset: number },
  vmGuestReadable: SQL | undefined,
): SQL {
  const orderBy = sql.join(order.orderBy, sql`, `);
  const page = order.candidateKeys
    ? sql`${candidateKeysCtes(where, order.candidateKeys)},
    list_page AS (
      SELECT ${listKeyId()} AS id, row_number() OVER (ORDER BY ${orderBy}) AS rn
        FROM ${sql.raw(LIST_KEYS)}
       ORDER BY ${orderBy}
       LIMIT ${window.limit} OFFSET ${window.offset}
    )`
    : sql`list_page AS (
      SELECT ${devices.id} AS id, row_number() OVER (ORDER BY ${orderBy}) AS rn
        FROM ${devices}
        LEFT JOIN ${organizations} ON ${organizations.id} = ${devices.orgId}
        LEFT JOIN ${sites} ON ${sites.id} = ${devices.siteId}
        LEFT JOIN ${deviceHardware} ON ${deviceHardware.deviceId} = ${devices.id}
        LEFT JOIN ${deviceReliability} ON ${deviceReliability.deviceId} = ${devices.id}
        LEFT JOIN ${deviceHardwareHealth} ON ${deviceHardwareHealth.deviceId} = ${devices.id}
        ${order.lateralJoin ?? sql``}
       WHERE ${where}
       ORDER BY ${orderBy}
       LIMIT ${window.limit} OFFSET ${window.offset}
    )`;
  return sql`
    WITH ${page}
    SELECT ${agentRowColumns(fields, vmGuestReadable)}${projectionColumns(projections)}
      FROM list_page
      JOIN ${devices} ON ${devices.id} = list_page.id
      ${agentRowJoins(fields)}
      ${sql.join(projections.joins, sql` `)}
     ORDER BY list_page.rn`;
}
