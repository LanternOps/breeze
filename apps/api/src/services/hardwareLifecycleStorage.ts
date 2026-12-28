/**
 * The Hardware Lifecycle report's one read for its Storage section (disk space
 * over time, #13090): the forecasts the nightly job stored on `device_volumes`
 * (index contract C4) for the report's org and sites. Nothing here computes a
 * forecast, joins `device_disks` or reads history.
 *
 * One statement through the ambient `db`, in whatever access context the
 * generator runs in (a staff request, a scheduled run, the customer portal).
 * There is deliberately no try/catch: on the portal path the generator runs
 * inside a savepoint, and a caught query error would still poison it. Other
 * orgs' rows are out by the `org_id` predicate and by RLS.
 */
import type { StoredVolumeForecast } from '@breeze/shared';
import { and, eq, inArray, isNotNull, isNull } from 'drizzle-orm';
import { db } from '../db';
import { devices, deviceVolumes, sites } from '../db/schema';
import { managedDeviceConditions } from './managedDeviceScope';

export interface LoadStoredVolumeForecastsArgs {
  orgId: string;
  /** The report's own site selection (`cfg.sites`); empty = the whole org. */
  configSiteIds: string[];
  /** A site-restricted reader's sites; null when the reader is not restricted. */
  restrictedSiteIds: string[] | null;
}

const DAY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

function fail(field: string, value: unknown): never {
  throw new Error(`hardware lifecycle storage: unexpected ${field} value ${JSON.stringify(value)}`);
}

function text(value: unknown, field: string): string {
  return typeof value === 'string' ? value : fail(field, value);
}

function optionalText(value: unknown, field: string): string | null {
  return value === null || value === undefined ? null : text(value, field);
}

/** A mapped `bigint`/`double precision` column: a finite number or null. Anything else is a mapping bug. */
function optionalNumber(value: unknown, field: string): number | null {
  if (value === null || value === undefined) return null;
  return typeof value === 'number' && Number.isFinite(value) ? value : fail(field, value);
}

function optionalDay(value: unknown, field: string): string | null {
  if (value === null || value === undefined) return null;
  return typeof value === 'string' && DAY_PATTERN.test(value) ? value : fail(field, value);
}

function optionalBoolean(value: unknown, field: string): boolean | null {
  if (value === null || value === undefined) return null;
  return typeof value === 'boolean' ? value : fail(field, value);
}

/**
 * Every stored forecast on a managed device of the org, within the report's
 * sites. A row with a null `forecast_state` (not eligible, not a carrier, or
 * not computed yet) is never read. Virtual machines are included: a VM's drive
 * fills like any other (owner decision, 2026-12-04).
 */
export async function loadStoredVolumeForecasts(args: LoadStoredVolumeForecastsArgs): Promise<StoredVolumeForecast[]> {
  const { orgId, configSiteIds, restrictedSiteIds } = args;

  const conditions = [
    eq(deviceVolumes.orgId, orgId),
    // In the org, not Quick Support, not parked in a holding org, not decommissioned.
    ...managedDeviceConditions(orgId),
    isNull(devices.decommissionedAt),
    isNotNull(deviceVolumes.forecastState),
  ];
  if (configSiteIds.length > 0) conditions.push(inArray(devices.siteId, configSiteIds));
  if (restrictedSiteIds) conditions.push(inArray(devices.siteId, restrictedSiteIds));

  const rows = await db
    .select({
      volumeId: deviceVolumes.id,
      deviceId: deviceVolumes.deviceId,
      displayName: devices.displayName,
      hostname: devices.hostname,
      siteName: sites.name,
      mountPoint: deviceVolumes.mountPoint,
      forecastState: deviceVolumes.forecastState,
      paceBytesPerDay: deviceVolumes.paceBytesPerDay,
      projectedFullOn: deviceVolumes.projectedFullOn,
      forecastUsesEstimated: deviceVolumes.forecastUsesEstimated,
      forecastComputedFor: deviceVolumes.forecastComputedFor,
      forecastTotalBytes: deviceVolumes.forecastTotalBytes,
      forecastFreeBytes: deviceVolumes.forecastFreeBytes,
    })
    .from(deviceVolumes)
    .innerJoin(devices, and(eq(devices.id, deviceVolumes.deviceId), eq(devices.orgId, deviceVolumes.orgId)))
    .leftJoin(sites, eq(sites.id, devices.siteId))
    .where(and(...conditions));

  return rows.map((r) => ({
    volumeId: text(r.volumeId, 'volumeId'),
    deviceId: text(r.deviceId, 'deviceId'),
    // What the customer calls it, as the rest of the report does.
    deviceName: optionalText(r.displayName, 'displayName')?.trim() || text(r.hostname, 'hostname'),
    site: optionalText(r.siteName, 'siteName'),
    mountPoint: text(r.mountPoint, 'mountPoint'),
    forecastState: optionalText(r.forecastState, 'forecastState'),
    paceBytesPerDay: optionalNumber(r.paceBytesPerDay, 'paceBytesPerDay'),
    projectedFullOn: optionalDay(r.projectedFullOn, 'projectedFullOn'),
    forecastUsesEstimated: optionalBoolean(r.forecastUsesEstimated, 'forecastUsesEstimated'),
    forecastComputedFor: optionalDay(r.forecastComputedFor, 'forecastComputedFor'),
    forecastTotalBytes: optionalNumber(r.forecastTotalBytes, 'forecastTotalBytes'),
    forecastFreeBytes: optionalNumber(r.forecastFreeBytes, 'forecastFreeBytes'),
  }));
}
