/**
 * `POST /devices/query` (feature #13852, contract C2): one page of agent
 * devices across every organization in the caller's scope, filtered, searched
 * and sorted in the database.
 *
 * Reads, in sequence, never concurrently:
 *   1. the references the request names, one read (only when it names a
 *      group in `scope.groupIds` or a `groupId` condition, or includes a
 *      projection whose args need a check, such as a `patch` ring);
 *   2. the page, one statement (per-row fields come from one-to-one joins and
 *      laterals evaluated for the page's rows only);
 *   3. the exact total, one `count(*)` with the same conditions (skipped with
 *      `includeTotal: false`).
 * None of them depends on how many organizations the caller can reach.
 *
 * Each read runs under `withFilterStatementTimeout` with what is left of a
 * whole-request deadline (at most 500 ms a statement), with JIT off (see
 * `LIST_READ_JIT_OFF`). A spent deadline or a cancelled statement is
 * LIST_QUERY_TIMEOUT: never a partial page.
 */
import { and, sql, type SQL } from 'drizzle-orm';
import type { DeviceListPage, DeviceListQueryInput, DeviceSummary } from '@breeze/shared';
import {
  deviceDisks,
  deviceHardware,
  deviceHardwareHealth,
  deviceMetrics,
  deviceReliability,
  devices,
  deviceWarranty,
  organizations,
  sites,
} from '../../db/schema';
import { deviceSearchCondition } from '../../routes/devices/searchFilter';
import {
  FILTER_QUERY_TIMEOUT_MS,
  FilterQueryTimeoutError,
  withFilterStatementTimeout,
  type FilterQueryTx,
} from '../filterEngine';
import { pgErrorCode } from '../../utils/pgErrors';
import { invalidListQuery, listQueryTimeout } from './errors';
import { compileDeviceListFilter, validateDeviceListFilter } from './filter';
import { assertReadableGroups, groupScopeCondition, requestedGroupIds } from './groups';
import { compileDeviceListProjections, readProjections, type CompiledDeviceListProjections } from './projections/compile';
import { deviceListScopeConditions, type DeviceListAuth, type DeviceListPermissions } from './scope';
import { buildDeviceListOrder, lanIpSql, type DeviceListOrder } from './sort';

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

interface CompiledDeviceListQuery {
  where: SQL | undefined;
  order: DeviceListOrder;
  groupIds: string[];
  projections: CompiledDeviceListProjections;
}

/** Everything checked and compiled before any statement: every 400 and 403 is raised here. */
export function compileDeviceListQuery(
  auth: DeviceListAuth,
  permissions: DeviceListPermissions,
  query: DeviceListQueryInput,
): CompiledDeviceListQuery {
  if (query.class !== 'agent') {
    throw invalidListQuery(`Class ${query.class} is not available yet; list agent devices`, ['class']);
  }
  const projections = compileDeviceListProjections(query.include);
  if (query.filter) validateDeviceListFilter(query.filter, new Set(projections.filterFields.keys()));
  const order = buildDeviceListOrder(query.sort, undefined, projections.sortKeys);
  const scope = deviceListScopeConditions(auth, permissions, query);
  const scopeGroupIds = [...new Set((query.scope.groupIds ?? []).map((id) => id.toLowerCase()))];
  const where = and(
    ...scope,
    groupScopeCondition(scopeGroupIds),
    query.filter ? compileDeviceListFilter(query.filter, projections.filterFields) : undefined,
    query.search ? deviceSearchCondition(query.search, 'list') : undefined,
  );
  return { where, order, groupIds: requestedGroupIds(query.scope.groupIds, query.filter), projections };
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
 */
export async function boundedRead<T>(deadline: number, clock: () => number, run: (tx: FilterQueryTx) => Promise<T>): Promise<T> {
  const remaining = Math.floor(deadline - clock());
  if (remaining < 1) throw listQueryTimeout();
  try {
    return await withFilterStatementTimeout(async (tx) => {
      await tx.execute(LIST_READ_JIT_OFF);
      return run(tx);
    }, { timeoutMs: Math.min(DEVICE_LIST_STATEMENT_TIMEOUT_MS, remaining) });
  } catch (error) {
    if (error instanceof FilterQueryTimeoutError) throw listQueryTimeout(error);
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
  const compiled = compileDeviceListQuery(auth, permissions, query);

  await assertCompiledGroupsReadable(compiled, auth, permissions, deadline, clock);

  let data: DeviceSummary[] = [];
  if (!options.countOnly) {
    const statement = pageStatement(compiled, query);
    const rows = await boundedRead(deadline, clock, (tx) => tx.execute<PageRow>(statement));
    data = [...rows].map((row) => toSummary(row, query.fields ?? [], compiled.projections.names));
  }

  let total: number | null = null;
  if (query.includeTotal !== false || options.countOnly) {
    const [row] = await boundedRead(deadline, clock, (tx) => tx
      .select({ total: sql<number>`count(*)::int` })
      .from(devices)
      .where(compiled.where));
    total = Number(row?.total ?? 0);
  }

  return {
    data,
    pagination: { page: query.page, pageSize: query.pageSize, total },
    appliedSort: query.sort ? { key: query.sort.key, dir: query.sort.dir } : null,
    evaluatedAt: new Date(clock()).toISOString(),
  };
}

/**
 * The request's first read: every named device group must be readable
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
  });
}

interface PageRow extends Record<string, unknown> {
  id: string;
  org_id: string;
  org_name: string | null;
  site_id: string | null;
  site_name: string | null;
  hostname: string;
  status: string;
}

/**
 * The page in one statement: the inner select orders and cuts the rows (only
 * the joins a sort key can read, plus a projection's lateral when the sort is
 * that projection's key), the outer one reads each row's fields, and each
 * included projection's value, for those rows only.
 */
function pageStatement(compiled: CompiledDeviceListQuery, query: DeviceListQueryInput): SQL {
  const fields = new Set(query.fields ?? []);
  const orderBy = sql.join(compiled.order.orderBy, sql`, `);
  const offset = (query.page - 1) * query.pageSize;
  return sql`
    WITH list_page AS (
      SELECT ${devices.id} AS id, row_number() OVER (ORDER BY ${orderBy}) AS rn
        FROM ${devices}
        LEFT JOIN ${organizations} ON ${organizations.id} = ${devices.orgId}
        LEFT JOIN ${sites} ON ${sites.id} = ${devices.siteId}
        LEFT JOIN ${deviceHardware} ON ${deviceHardware.deviceId} = ${devices.id}
        LEFT JOIN ${deviceReliability} ON ${deviceReliability.deviceId} = ${devices.id}
        LEFT JOIN ${deviceHardwareHealth} ON ${deviceHardwareHealth.deviceId} = ${devices.id}
        ${compiled.order.lateralJoin ?? sql``}
       WHERE ${compiled.where ?? sql`true`}
       ORDER BY ${orderBy}
       LIMIT ${query.pageSize} OFFSET ${offset}
    )
    SELECT ${devices.id} AS id, ${devices.orgId} AS org_id, ${organizations.name} AS org_name,
           ${devices.siteId} AS site_id, ${sites.name} AS site_name, ${devices.agentId} AS agent_id,
           ${devices.hostname} AS hostname, ${devices.displayName} AS display_name,
           ${devices.status}::text AS status, ${devices.osType}::text AS os, ${devices.osVersion} AS os_version,
           ${devices.osBuild} AS os_build, ${devices.architecture} AS architecture, ${devices.deviceRole} AS device_role,
           ${devices.isHeadless} AS is_headless, ${devices.pendingReboot} AS pending_reboot,
           list_metric.cpu_percent AS cpu_percent, list_metric.ram_percent AS ram_percent,
           ${devices.batteryStatus} AS battery_status,
           ${deviceHardware.cpuModel} AS cpu_model, ${deviceHardware.cpuCores} AS cpu_cores,
           ${deviceHardware.ramTotalMb} AS ram_total_mb, ${deviceHardware.diskTotalGb} AS disk_total_gb,
           ${deviceHardware.serialNumber} AS serial_number, ${deviceHardware.productSku} AS product_sku,
           ${deviceHardware.model} AS hardware_model,
           ${devices.lastSeenAt} AS last_seen_at, ${devices.enrolledAt} AS enrolled_at,
           ${devices.agentVersion} AS agent_version, ${devices.watchdogVersion} AS watchdog_version,
           ${devices.helperVersion} AS helper_version, ${devices.agentServerUrl} AS agent_server_url,
           ${devices.lastSeenIp} AS wan_ip, ${lanIpSql()} AS lan_ip,
           ${devices.tags} AS tags, ${devices.lastUser} AS last_user, ${devices.uptimeSeconds} AS uptime_seconds,
           ${devices.desktopAccess} AS desktop_access, ${devices.activeVpns} AS active_vpns,
           ${deviceReliability.reliabilityScore} AS reliability_score,
           ${deviceHardwareHealth.health}::text AS hardware_health,
           ${devices.linkGroupId} AS link_group_id, ${devices.linkGroupRole} AS link_group_role
           ${fields.has('warranty') ? sql`, ${deviceWarranty.warrantyEndDate} AS warranty_end_date, ${deviceWarranty.status}::text AS warranty_status` : sql``}
           ${fields.has('disks') ? sql`, list_disks.disks AS disks` : sql``}
           ${compiled.projections.columns.length > 0 ? sql`, ${sql.join(compiled.projections.columns, sql`, `)}` : sql``}
      FROM list_page
      JOIN ${devices} ON ${devices.id} = list_page.id
      LEFT JOIN ${organizations} ON ${organizations.id} = ${devices.orgId}
      LEFT JOIN ${sites} ON ${sites.id} = ${devices.siteId}
      LEFT JOIN ${deviceHardware} ON ${deviceHardware.deviceId} = ${devices.id}
      LEFT JOIN ${deviceReliability} ON ${deviceReliability.deviceId} = ${devices.id}
      LEFT JOIN ${deviceHardwareHealth} ON ${deviceHardwareHealth.deviceId} = ${devices.id}
      ${fields.has('warranty') ? sql`LEFT JOIN ${deviceWarranty} ON ${deviceWarranty.deviceId} = ${devices.id}` : sql``}
      LEFT JOIN LATERAL (
        SELECT ${deviceMetrics.cpuPercent} AS cpu_percent, ${deviceMetrics.ramPercent} AS ram_percent
          FROM ${deviceMetrics}
         WHERE ${deviceMetrics.deviceId} = ${devices.id}
         ORDER BY ${deviceMetrics.timestamp} DESC
         LIMIT 1
      ) list_metric ON true
      ${fields.has('disks') ? sql`LEFT JOIN LATERAL (
        SELECT coalesce(jsonb_agg(jsonb_build_object(
                 'id', ${deviceDisks.id}, 'mountPoint', ${deviceDisks.mountPoint},
                 'isOsVolume', ${deviceDisks.isOsVolume}, 'totalGb', ${deviceDisks.totalGb},
                 'usedGb', ${deviceDisks.usedGb}, 'freeGb', ${deviceDisks.freeGb},
                 'usedPercent', ${deviceDisks.usedPercent})
               ORDER BY ${deviceDisks.mountPoint}, ${deviceDisks.id}), '[]'::jsonb) AS disks
          FROM ${deviceDisks}
         WHERE ${deviceDisks.deviceId} = ${devices.id}
      ) list_disks ON true` : sql``}
      ${sql.join(compiled.projections.joins, sql` `)}
     ORDER BY list_page.rn`;
}

/**
 * `devices` timestamps are `timestamp` without a zone, written in UTC; the raw
 * statement returns them as text, so a value with no zone is read as UTC (as
 * Drizzle's own mapper does for `GET /devices`), never as server-local time.
 */
export function iso(value: unknown): string | null {
  if (value == null) return null;
  if (value instanceof Date) return value.toISOString();
  const text = String(value).trim();
  const zoned = /(?:[zZ]|[+-]\d{2}(?::?\d{2})?)$/.test(text) ? text : `${text.replace(' ', 'T')}Z`;
  const parsed = new Date(zoned);
  return Number.isNaN(parsed.getTime()) ? text : parsed.toISOString();
}

function isoDate(value: unknown): string | null {
  if (value == null) return null;
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  return String(value).slice(0, 10);
}

function num(value: unknown): number | null {
  if (value == null) return null;
  const parsed = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

const str = (value: unknown): string | null => (value == null ? null : String(value));

function toSummary(row: PageRow, fields: readonly string[], projectionNames: readonly string[]): DeviceSummary {
  const summary: DeviceSummary = {
    rowId: `agent:${row.id}`,
    id: row.id,
    class: 'agent',
    orgId: row.org_id,
    orgName: row.org_name ?? '',
    siteId: row.site_id,
    siteName: row.site_name,
    agentId: str(row.agent_id),
    hostname: row.hostname,
    displayName: str(row.display_name),
    status: row.status,
    os: str(row.os),
    osVersion: str(row.os_version),
    osBuild: str(row.os_build),
    architecture: str(row.architecture),
    deviceRole: str(row.device_role),
    isHeadless: typeof row.is_headless === 'boolean' ? row.is_headless : null,
    pendingReboot: typeof row.pending_reboot === 'boolean' ? row.pending_reboot : null,
    cpuPercent: num(row.cpu_percent),
    ramPercent: num(row.ram_percent),
    batteryStatus: row.battery_status ?? null,
    cpuModel: str(row.cpu_model),
    cpuCores: num(row.cpu_cores),
    ramTotalMb: num(row.ram_total_mb),
    diskTotalGb: num(row.disk_total_gb),
    serialNumber: str(row.serial_number),
    productSku: str(row.product_sku),
    hardwareModel: str(row.hardware_model),
    lastSeenAt: iso(row.last_seen_at),
    enrolledAt: iso(row.enrolled_at),
    agentVersion: str(row.agent_version),
    watchdogVersion: str(row.watchdog_version),
    helperVersion: str(row.helper_version),
    agentServerUrl: str(row.agent_server_url),
    wanIp: str(row.wan_ip),
    lanIp: str(row.lan_ip),
    tags: Array.isArray(row.tags) ? (row.tags as unknown[]).map(String) : [],
    lastUser: str(row.last_user),
    uptimeSeconds: num(row.uptime_seconds),
    desktopAccess: row.desktop_access ?? null,
    activeVpns: row.active_vpns ?? null,
    reliabilityScore: num(row.reliability_score),
    hardwareHealth: str(row.hardware_health),
    linkGroupId: str(row.link_group_id),
    linkGroupRole: str(row.link_group_role),
  };
  if (fields.includes('warranty')) {
    summary.warrantyEndDate = isoDate(row.warranty_end_date);
    summary.warrantyStatus = str(row.warranty_status);
  }
  if (fields.includes('disks')) {
    summary.disks = Array.isArray(row.disks) ? (row.disks as NonNullable<DeviceSummary['disks']>) : [];
  }
  const projections = readProjections(row, projectionNames);
  if (projections) summary.projections = projections;
  return summary;
}
