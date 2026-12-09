/**
 * The cross-client storage runway (disk space over time, #13090, contract C5,
 * spec §7.2): which volumes fill soonest, read from the forecasts the nightly
 * job stored on `device_volumes` (C4). Nothing here computes a forecast.
 *
 * Callers: `GET /analytics/storage-runway` and `query_analytics`'s disk answer.
 * Both pass the caller's scope (org, site, exact device) as SQL conditions,
 * and those conditions are ANDed into all three statements, so the rows, the
 * total and the gathering count can never disagree about what the caller may
 * see. Reads run through the ambient `db` in the caller's access context.
 */
import {
  STORAGE_RUNWAY_WINDOWS,
  type StorageRunwayResponse,
  type StorageRunwayRow,
  type StorageRunwayWindow,
} from '@breeze/shared';
import { and, asc, eq, isNotNull, ne, sql, type SQL } from 'drizzle-orm';
import { db } from '../db';
import { devices, deviceVolumes, organizations, sites } from '../db/schema';
import { notHoldingOrgCondition } from './unassignedPool/selectorPredicate';
import { addDays } from './volumeForecast';

export type { StorageRunwayWindow };
export const STORAGE_RUNWAY_MAX_LIMIT = 100;

export interface ListStorageRunwayParams {
  /** ANDed into the rows, the total and the gathering count. */
  scope: ReadonlyArray<SQL | undefined>;
  withinDays: StorageRunwayWindow;
  page: number;
  limit: number;
  /** YYYY-MM-DD, the UTC day the window counts from. */
  today: string;
}

const DAY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

function isUtcDay(value: unknown): value is string {
  if (typeof value !== 'string' || !DAY_PATTERN.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

function fail(field: string, value: unknown): never {
  throw new Error(`storage runway: unexpected ${field} value ${JSON.stringify(value)}`);
}

/** A finite number. A `bigint`/`count(*)` that bypassed the column mapping arrives as a digit string. */
function finite(value: unknown, field: string): number {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && /^-?\d+$/.test(value)) {
    const n = Number(value);
    if (Number.isSafeInteger(n)) return n;
  }
  return fail(field, value);
}

function day(value: unknown, field: string): string {
  return isUtcDay(value) ? value : fail(field, value);
}

function text(value: unknown, field: string): string {
  return typeof value === 'string' ? value : fail(field, value);
}

function assertParams(p: ListStorageRunwayParams): void {
  if (!(STORAGE_RUNWAY_WINDOWS as readonly string[]).includes(String(p.withinDays))) fail('withinDays', p.withinDays);
  if (!Number.isInteger(p.page) || p.page < 1) fail('page', p.page);
  if (!Number.isInteger(p.limit) || p.limit < 1 || p.limit > STORAGE_RUNWAY_MAX_LIMIT) fail('limit', p.limit);
  if (!isUtcDay(p.today)) fail('today', p.today);
}

/**
 * Three statements, in sequence: the page of rows, its total, and the
 * gathering count. The rows and the total carry the literal predicate
 * `forecast_state = 'growing'` (not a bound parameter) so the planner can use
 * the partial index `device_volumes_org_projected_full_idx`. The gathering
 * count carries `forecast_state = 'insufficient_history'` as a literal for the
 * same reason: it is served by `device_volumes_org_gathering_idx`.
 */
export async function listStorageRunway(params: ListStorageRunwayParams): Promise<StorageRunwayResponse> {
  assertParams(params);
  const { scope, withinDays, page, limit, today } = params;

  // Built per call, never at module level: route tests mock `db/schema` partially.
  const deviceJoin = and(eq(devices.id, deviceVolumes.deviceId), eq(devices.orgId, deviceVolumes.orgId));
  const orgJoin = eq(organizations.id, deviceVolumes.orgId);
  // Every statement inner-joins `organizations` on the volume's org (which is
  // the device's org, by the join), so the parked-device rule is the join form.
  // The `NOT EXISTS` form became a per-row scan of `organizations` under RLS
  // for a partner of many orgs (2.4 s for the gathering count over 60 orgs).
  const managedDevice = [
    eq(devices.isEphemeral, false),
    notHoldingOrgCondition(),
    ne(devices.status, 'decommissioned'),
  ];
  const growingRow = and(
    sql`${deviceVolumes.forecastState} = 'growing'`,
    isNotNull(deviceVolumes.projectedFullOn),
    isNotNull(deviceVolumes.paceBytesPerDay),
    isNotNull(deviceVolumes.forecastUsesEstimated),
    isNotNull(deviceVolumes.forecastComputedFor),
    isNotNull(deviceVolumes.forecastTotalBytes),
    isNotNull(deviceVolumes.forecastFreeBytes),
    withinDays === 'all'
      ? undefined
      : sql`${deviceVolumes.projectedFullOn} <= ${addDays(today, withinDays)}::date`,
    ...managedDevice,
    ...scope,
  );

  const rawRows = await db
    .select({
      volumeId: deviceVolumes.id,
      deviceId: deviceVolumes.deviceId,
      deviceName: sql<string>`coalesce(${devices.displayName}, ${devices.hostname})`,
      orgId: deviceVolumes.orgId,
      orgName: organizations.name,
      siteId: devices.siteId,
      siteName: sites.name,
      mountPoint: deviceVolumes.mountPoint,
      totalBytes: deviceVolumes.forecastTotalBytes,
      freeBytes: deviceVolumes.forecastFreeBytes,
      paceBytesPerDay: deviceVolumes.paceBytesPerDay,
      projectedFullOn: deviceVolumes.projectedFullOn,
      earliestFullOn: deviceVolumes.earliestFullOn,
      usesEstimatedHistory: deviceVolumes.forecastUsesEstimated,
      computedFor: deviceVolumes.forecastComputedFor,
    })
    .from(deviceVolumes)
    .innerJoin(devices, deviceJoin)
    .innerJoin(organizations, orgJoin)
    .leftJoin(sites, eq(sites.id, devices.siteId))
    .where(growingRow)
    .orderBy(asc(deviceVolumes.projectedFullOn), asc(deviceVolumes.id))
    .limit(limit)
    .offset((page - 1) * limit);

  const [totalRow] = await db
    .select({ n: sql<unknown>`count(*)` })
    .from(deviceVolumes)
    .innerJoin(devices, deviceJoin)
    .innerJoin(organizations, orgJoin)
    .where(growingRow);

  const [gatheringRow] = await db
    .select({ n: sql<unknown>`count(*)` })
    .from(deviceVolumes)
    .innerJoin(devices, deviceJoin)
    .innerJoin(organizations, orgJoin)
    .where(and(sql`${deviceVolumes.forecastState} = 'insufficient_history'`, ...managedDevice, ...scope));

  const data: StorageRunwayRow[] = rawRows.map((r) => ({
    volumeId: text(r.volumeId, 'volumeId'),
    deviceId: text(r.deviceId, 'deviceId'),
    deviceName: text(r.deviceName, 'deviceName'),
    orgId: text(r.orgId, 'orgId'),
    orgName: text(r.orgName, 'orgName'),
    siteId: r.siteId === null ? null : text(r.siteId, 'siteId'),
    siteName: r.siteName === null ? null : text(r.siteName, 'siteName'),
    mountPoint: text(r.mountPoint, 'mountPoint'),
    totalBytes: finite(r.totalBytes, 'totalBytes'),
    freeBytes: finite(r.freeBytes, 'freeBytes'),
    paceBytesPerDay: finite(r.paceBytesPerDay, 'paceBytesPerDay'),
    projectedFullOn: day(r.projectedFullOn, 'projectedFullOn'),
    earliestFullOn: r.earliestFullOn === null ? null : day(r.earliestFullOn, 'earliestFullOn'),
    usesEstimatedHistory: typeof r.usesEstimatedHistory === 'boolean' ? r.usesEstimatedHistory : fail('usesEstimatedHistory', r.usesEstimatedHistory),
    computedFor: day(r.computedFor, 'computedFor'),
  }));

  return {
    data,
    pagination: { page, limit, total: finite(totalRow?.n, 'total') },
    gatheringCount: finite(gatheringRow?.n, 'gatheringCount'),
  };
}
