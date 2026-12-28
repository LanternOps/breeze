import { and, asc, sql, eq, type SQL } from 'drizzle-orm';
import type { PgColumn } from 'drizzle-orm/pg-core';
import type { FleetFilter, FleetFilterGroupBy } from '@breeze/shared';
import { db } from '../db';
import { devices, sites } from '../db/schema';
import { buildGroupSQL, type FilterQueryTx } from './filterEngine';
import { compileFleetFilter, FLEET_GROUP_ROW_LIMIT } from './fleetFilter';
import { notParkedDeviceCondition } from './unassignedPool/selectorPredicate';
import { shownDeviceStatusSql } from './deviceMaintenanceStatus';
import { logShippingFailingPredicate } from './logShippingFailingPredicate';

export interface DeviceStats {
  total: number;
  online: number;
  /** "Not currently online" (offline, maintenance, updating, quarantined, pending). */
  offline: number;
  byStatus: Record<string, number>;
  migrationRequiredCount: number;
  /**
   * Online devices whose log shipping has been failing for a sustained episode
   * (>= 30 min). Same predicate as the `logShippingFailing` filter (#8611).
   */
  logShippingFailingCount: number;
}

export const EMPTY_DEVICE_STATS: DeviceStats = {
  total: 0,
  online: 0,
  offline: 0,
  byStatus: {},
  migrationRequiredCount: 0,
  logShippingFailingCount: 0,
};

/**
 * The exclusions common to every tech-facing device count: decommissioned
 * devices, ephemeral Quick Support devices, and parked (unassigned-pool)
 * devices. Shared by the device KPIs (`queryDeviceStats`) and the patch
 * compliance population (GET /patches/compliance and its exported report) so
 * a dashboard card can never count a device the Total Devices tile omits
 * (#9611). Returns a fresh array; callers append their own scope.
 */
export function techFacingDeviceConditions(): SQL[] {
  return [
    sql`${devices.status} != 'decommissioned'`,
    eq(devices.isEphemeral, false),
    notParkedDeviceCondition(),
  ];
}

/**
 * The compiled typed fleet filter (#12418), rendered by the filter engine's
 * own SQL builder and wrapped in one pair of parentheses, so no engine
 * condition can ever bind outside the caller's scope. `undefined` when there
 * is nothing to narrow by: an unfiltered caller adds no filter predicate.
 */
export function fleetFilterWhere(filter: FleetFilter | undefined): SQL | undefined {
  if (!filter) return undefined;
  const group = compileFleetFilter(filter);
  if (group.conditions.length === 0) return undefined;
  return sql`(${buildGroupSQL(group)})`;
}

/**
 * The one condition list every fleet count, grouped breakdown and device page
 * evaluates: the tech-facing exclusions, then the caller's tenant/site/device
 * scope, then the typed filter. Exported so the fleet step of a flow (#12418
 * W02) freezes its set from the same WHERE the model's count came from.
 */
export function fleetConditions(scope: SQL | undefined, filter: FleetFilter | undefined): SQL[] {
  const conditions = techFacingDeviceConditions();
  if (scope) conditions.push(scope);
  const where = fleetFilterWhere(filter);
  if (where) conditions.push(where);
  return conditions;
}

/**
 * What runs a count: the ambient `db` for the fixed-shape unfiltered count, or
 * the bounded transaction `withFilterStatementTimeout` hands out for anything
 * that evaluates model-supplied filter or group-by SQL.
 */
type StatsExecutor = Pick<FilterQueryTx, 'select'>;

/**
 * The status a count, a breakdown and a page row name: the one the Devices list
 * shows, so a count and the list it links to agree. A filter by status reads the
 * stored status (`fleetConditions`), and an answer to it names that one.
 */
const statusSql = (filter: FleetFilter | undefined): SQL<string> =>
  filter?.status === undefined ? shownDeviceStatusSql() : sql<string>`${devices.status}::text`;

async function countByStatus(exec: StatsExecutor, conditions: SQL[], status: SQL<string>): Promise<DeviceStats> {
  const rows = await exec
    .select({
      status,
      count: sql<number>`count(*)`,
      // Filtered within the same per-status group; summed across groups
      // below this yields the tenant-wide migration-required total.
      migrationRequiredCount: sql<number>`count(*) filter (where ${devices.migrationRequired})`,
      // Needs a device that is online now, so non-zero only in 'online' and 'maintenance'.
      logShippingFailingCount: sql<number>`count(*) filter (where ${logShippingFailingPredicate()})`,
    })
    .from(devices)
    .where(and(...conditions))
    .groupBy(status);

  const byStatus: Record<string, number> = {};
  let total = 0;
  let migrationRequiredCount = 0;
  let logShippingFailingCount = 0;
  for (const row of rows) {
    const n = Number(row.count);
    byStatus[row.status] = n;
    total += n;
    migrationRequiredCount += Number(row.migrationRequiredCount ?? 0);
    logShippingFailingCount += Number(row.logShippingFailingCount ?? 0);
  }
  const online = byStatus.online ?? 0;
  return { total, online, offline: total - online, byStatus, migrationRequiredCount, logShippingFailingCount };
}

/**
 * Exact fleet-wide device counts by status, computed in SQL.
 *
 * Shared by GET /devices/stats and the `get_fleet_device_stats` AI tool so the
 * two cannot drift. The caller supplies ONLY the tenant/site/device narrowing
 * (`scope`); the exclusions common to every tech-facing count are applied here
 * via `techFacingDeviceConditions`.
 */
export async function queryDeviceStats(scope: SQL | undefined): Promise<DeviceStats> {
  // No caller-supplied predicate: a fixed-shape count over the caller's scope,
  // shared with GET /devices/stats, so it stays on the ambient `db` unbounded.
  return countByStatus(db, fleetConditions(scope, undefined), statusSql(undefined));
}

const UNKNOWN_GROUP_KEY = 'unknown';

/**
 * The device column each `groupBy` value reads. Raw stored values, except that
 * `status` is read as in the counts above (`statusSql`): an
 * `architecture` breakdown shows what the agent reported (e.g. `amd64`), not
 * the filter engine's `x64` projection.
 */
const GROUP_BY_COLUMN: Record<Exclude<FleetFilterGroupBy, 'status'>, PgColumn> = {
  osType: devices.osType,
  osVersion: devices.osVersion,
  siteId: devices.siteId,
  agentVersion: devices.agentVersion,
  deviceRole: devices.deviceRole,
  architecture: devices.architecture,
};

export interface FleetGroupRow {
  key: string;
  /** The site name, when grouped by `siteId`. */
  label?: string;
  count: number;
}

export interface FleetDeviceStats extends DeviceStats {
  groups?: { by: FleetFilterGroupBy; rows: FleetGroupRow[]; otherCount: number };
}

/**
 * One statement loads the largest groups only: equal keys are merged, the total
 * is taken and the order is fixed before LIMIT. NULL and '' are `unknown`,
 * merged with a literal `unknown` so a key appears once. Ties are in byte
 * order ("C"), whatever the database's collation.
 */
async function groupCounts(tx: FilterQueryTx, conditions: SQL[], by: FleetFilterGroupBy, status: SQL<string>): Promise<NonNullable<FleetDeviceStats['groups']>> {
  // A literal, not a bind parameter: SELECT and GROUP BY would number it
  // differently, and Postgres would not see one expression.
  const key = sql<string>`coalesce(nullif(${by === 'status' ? status : GROUP_BY_COLUMN[by]}::text, ''), ${sql.raw(`'${UNKNOWN_GROUP_KEY}'`)})`;
  const fields = {
    key,
    count: sql<string | number>`count(*)`,
    total: sql<string | number>`sum(count(*)) over ()`,
  };
  const order = [sql`count(*) desc`, sql`${key} collate "C"`];
  const raw: Array<{ key: string; label?: string | null; count: string | number; total: string | number }> = by === 'siteId'
    // LEFT JOIN: a device whose site row is not visible still counts, with
    // no label, so rows plus otherCount always equal the filtered total.
    ? await tx
      .select({ ...fields, label: sql<string | null>`max(${sites.name})` })
      .from(devices)
      .leftJoin(sites, eq(sites.id, devices.siteId))
      .where(and(...conditions))
      .groupBy(key)
      .orderBy(...order)
      .limit(FLEET_GROUP_ROW_LIMIT)
    : await tx
      .select(fields)
      .from(devices)
      .where(and(...conditions))
      .groupBy(key)
      .orderBy(...order)
      .limit(FLEET_GROUP_ROW_LIMIT);

  const rows = raw.map((r): FleetGroupRow => ({ key: r.key, ...(r.label ? { label: r.label } : {}), count: Number(r.count) }));
  const otherCount = Number(raw[0]?.total ?? 0) - rows.reduce((n, r) => n + r.count, 0);
  return { by, rows, otherCount };
}

/**
 * `queryDeviceStats` over the typed filter, plus an optional one-dimension
 * breakdown. Without `filter` and `groupBy` it returns exactly what
 * `queryDeviceStats(scope)` returns.
 *
 * `tx` is the transaction `withFilterStatementTimeout` (filterEngine.ts) hands
 * to its callback: the filter is model-supplied SQL, so its statements run
 * under the engine's statement bound (#12655). Run this and
 * {@link pageFleetDevices} in sequence inside ONE such call, never in a
 * `Promise.all`, and catch `FilterQueryTimeoutError` outside it.
 */
export async function queryFleetDeviceStats(tx: FilterQueryTx, p: {
  scope: SQL | undefined;
  filter?: FleetFilter;
  groupBy?: FleetFilterGroupBy;
}): Promise<FleetDeviceStats> {
  const conditions = fleetConditions(p.scope, p.filter);
  const status = statusSql(p.filter);
  const stats: FleetDeviceStats = await countByStatus(tx, conditions, status);
  if (p.groupBy) stats.groups = await groupCounts(tx, conditions, p.groupBy, status);
  return stats;
}

export interface FleetDevicePageRow {
  id: string;
  hostname: string;
  displayName: string | null;
  status: string;
  osType: string;
  siteId: string;
  lastSeenAt: Date | null;
}

/**
 * One page of the filtered set, in a stable `hostname, id` order. Same `tx`
 * contract as {@link queryFleetDeviceStats}.
 */
export async function pageFleetDevices(tx: FilterQueryTx, p: {
  scope: SQL | undefined;
  filter?: FleetFilter;
  limit: number;
  offset: number;
}): Promise<FleetDevicePageRow[]> {
  return tx
    .select({
      id: devices.id,
      hostname: devices.hostname,
      displayName: devices.displayName,
      status: statusSql(p.filter),
      osType: devices.osType,
      siteId: devices.siteId,
      lastSeenAt: devices.lastSeenAt,
    })
    .from(devices)
    .where(and(...fleetConditions(p.scope, p.filter)))
    .orderBy(asc(devices.hostname), asc(devices.id))
    .limit(p.limit)
    .offset(p.offset);
}
