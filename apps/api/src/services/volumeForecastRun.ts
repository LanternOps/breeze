/**
 * Disk space over time W03a (#13090, contract C4): the nightly stored forecast.
 *
 * For each org, every eligible volume (spec 8.4) gets last night's forecast on
 * its `device_volumes` row, computed exactly as the device page computes it
 * (`loadDeviceVolumeHistory`, `GET /devices/:id/disks/history`): the same
 * carrier, the same recorded window, the same legacy rule, the same current
 * values, through the same shared functions. Every volume that stops
 * qualifying has its stored forecast cleared the same night.
 *
 * Bounded database work (the main risk on hosted regions):
 *   - the org's devices are walked in chunks of `FORECAST_DEVICE_CHUNK`, keyset
 *     paged on `device_id`; no transaction spans more than one chunk, and no
 *     statement reads more than one chunk's history;
 *   - per chunk: one read transaction of at most four statements (devices,
 *     catalog with its 30-day count, 90 days of history on the primary key,
 *     device_disks); one legacy read per young system drive that needs it, each
 *     in its own transaction; one write transaction of at most two statements;
 *   - every statement names the org in its WHERE.
 *
 * Failure isolation: a volume whose values or legacy read fail is logged,
 * captured and left as it was; a failed chunk write is retried one volume per
 * transaction, so one bad row costs only itself; a read failure, or a database
 * that is unavailable at any step, fails the org
 * (its job is retried) and the hook does not run for it.
 */
import type { VolumeForecast, VolumeForecastState } from '@breeze/shared';
import { and, asc, eq, gt, gte, inArray, isNotNull, lte, sql } from 'drizzle-orm';
import { db, hasDbAccessContext, withSystemDbAccessContext } from '../db';
import { deviceDisks, devices, deviceVolumes, deviceVolumeUsageDaily } from '../db/schema';
import { matchCurrentDisks } from './deviceVolumeHistoryRead';
import { captureException } from './sentry';
import { notParkedDeviceCondition } from './unassignedPool/selectorPredicate';
import { addDays, FORECAST_LOOKBACK_DAYS, forecastVolume, MIN_WEEKLY_DIFFS, weeklyRates } from './volumeForecast';
import {
  buildForecastInput,
  loadLegacySystemDrivePoints,
  pickForecastCarriers,
  resolveSystemVolume,
} from './volumeForecastInputs';

const LOG_PREFIX = '[VolumeForecast]';

/** Spec 8.4: recorded on at least `ELIGIBILITY_MIN_DAYS` of the last `ELIGIBILITY_WINDOW_DAYS` completed UTC days. */
export const ELIGIBILITY_WINDOW_DAYS = 30;
export const ELIGIBILITY_MIN_DAYS = 14;
/** Devices per read and write chunk (plan decision 3). */
export const FORECAST_DEVICE_CHUNK = 50;

export interface CatalogVolume {
  id: string;
  deviceId: string;
  volumeKey: string;
  mountPoint: string;
  backingDevice: string | null;
  isOsVolume: boolean | null;
  /** YYYY-MM-DD */
  firstRecordedOn: string;
  /** History rows with `sample_day` in `[today − 30, today)`. */
  recordedDays30: number;
  /** `forecast_state IS NOT NULL` */
  hasStoredForecast: boolean;
}

export interface StoredForecastColumns {
  forecastState: VolumeForecastState | null;
  paceBytesPerDay: number | null;
  projectedFullOn: string | null;
  earliestFullOn: string | null;
  forecastBasisDays: number | null;
  forecastUsesEstimated: boolean | null;
  forecastComputedFor: string | null;
  forecastTotalBytes: number | null;
  forecastFreeBytes: number | null;
}

export const CLEARED_FORECAST: StoredForecastColumns = Object.freeze({
  forecastState: null,
  paceBytesPerDay: null,
  projectedFullOn: null,
  earliestFullOn: null,
  forecastBasisDays: null,
  forecastUsesEstimated: null,
  forecastComputedFor: null,
  forecastTotalBytes: null,
  forecastFreeBytes: null,
});

/**
 * Which of a device's volumes get a forecast tonight, and which lose the one
 * they hold. Carriers are picked over the device's whole catalog, exactly as
 * the device page picks them, then a carrier is kept only if it qualifies
 * (plan decision 4): a non-carrier is never stored. A parked or Quick Support
 * device (`managed: false`) keeps nothing (decision 5). `clear` lists only
 * volumes that hold a stored forecast, so a volume that never had one is not
 * written.
 */
export function selectForecastVolumes(
  device: { osType: unknown; managed: boolean },
  volumes: readonly CatalogVolume[],
): { compute: CatalogVolume[]; clear: string[] } {
  const carriers = pickForecastCarriers(volumes, device.osType);
  const compute: CatalogVolume[] = [];
  const clear: string[] = [];
  for (const v of volumes) {
    const eligible = device.managed
      && (carriers.get(v.id) ?? v.id) === v.id
      && v.recordedDays30 >= ELIGIBILITY_MIN_DAYS;
    if (eligible) compute.push(v);
    else if (v.hasStoredForecast) clear.push(v.id);
  }
  return { compute, clear };
}

/** A forecast and the current size it used, as the nine C4 columns. */
export function toStoredForecast(
  forecast: VolumeForecast,
  current: { totalBytes: number; freeBytes: number },
  today: string,
): StoredForecastColumns {
  return {
    forecastState: forecast.state,
    paceBytesPerDay: forecast.paceBytesPerDay,
    projectedFullOn: forecast.projectedFullOn,
    earliestFullOn: forecast.earliestFullOn,
    forecastBasisDays: forecast.basisDays,
    forecastUsesEstimated: forecast.usesEstimatedHistory,
    forecastComputedFor: today,
    forecastTotalBytes: current.totalBytes,
    forecastFreeBytes: current.freeBytes,
  };
}

// ---------------------------------------------------------------------------
// Values. A raw read or a changed mapping could hand back a Date, a numeric
// string or a non-finite number, and the forecast functions throw RangeError on
// a day that is not a real calendar day. Every value is checked once, here; a
// bad one fails only its own volume (or, for a catalog row, its device).
// ---------------------------------------------------------------------------

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

function asDay(value: unknown, what: string): string {
  if (typeof value === 'string' && DAY_RE.test(value)) return value;
  throw new TypeError(`volume forecast: ${what} is not a YYYY-MM-DD string`);
}

function asBytes(value: unknown, what: string): number {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  throw new TypeError(`volume forecast: ${what} is not a finite number`);
}

/** `count(*)` is a bigint, which the driver returns as a string. */
function asCount(value: unknown, what: string): number {
  const n = typeof value === 'number' ? value : typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : NaN;
  if (Number.isSafeInteger(n) && n >= 0) return n;
  throw new TypeError(`volume forecast: ${what} is not a count`);
}

export interface RawHistoryRow { day: unknown; totalBytes: unknown; freeBytes: unknown }
export interface RecordedDay { day: string; totalBytes: number; freeBytes: number }

/**
 * One carrier's recorded input and current size, as `loadDeviceVolumeHistory`
 * builds them. `rows` are the volume's history rows in `[today − 90, today]`.
 *
 * - Current: the matched `device_disks` size, else the volume's latest row in
 *   that window (today's row included), else zero.
 * - Recorded: completed days only (`day < today`). The device page also adds
 *   the `last_recorded_on` row of a volume last seen before the lookback, so it
 *   reads stale; an eligible volume was recorded within the last 30 days, so
 *   that row is always inside this window already and needs no extra read.
 *
 * Throws on a value that is not a day or a finite byte count.
 */
export function volumeForecastBasis(
  rows: readonly RawHistoryRow[],
  matched: { totalBytes: number; freeBytes: number } | undefined,
  today: string,
): { recorded: RecordedDay[]; current: { totalBytes: number; freeBytes: number } } {
  const lookbackStart = addDays(today, -FORECAST_LOOKBACK_DAYS);
  const checked = rows
    .map((r) => ({
      day: asDay(r.day, 'sample_day'),
      totalBytes: asBytes(r.totalBytes, 'total_bytes'),
      freeBytes: asBytes(r.freeBytes, 'free_bytes'),
    }))
    .sort((a, b) => (a.day < b.day ? -1 : a.day > b.day ? 1 : 0));
  const latest = checked[checked.length - 1];
  const current = matched
    ?? (latest ? { totalBytes: latest.totalBytes, freeBytes: latest.freeBytes } : { totalBytes: 0, freeBytes: 0 });
  return { recorded: checked.filter((r) => r.day < today && r.day >= lookbackStart), current };
}

// ---------------------------------------------------------------------------
// Hook (C4)
// ---------------------------------------------------------------------------

type ForecastsComputedHandler = (orgId: string, today: string) => Promise<void>;
const handlers: ForecastsComputedHandler[] = [];

/**
 * Run `handler` after each org's forecasts are written (C4). Handlers run in
 * registration order, after the org's writes have committed, with no database
 * context held, for every org processed (also one with nothing computed), and
 * not for an org whose run failed. A handler that throws is logged and
 * captured; it neither stops the next handler nor fails the org.
 */
export function onVolumeForecastsComputed(handler: ForecastsComputedHandler): void {
  handlers.push(handler);
}

export function __resetVolumeForecastHooksForTests(): void {
  handlers.length = 0;
}

// ---------------------------------------------------------------------------
// Run
// ---------------------------------------------------------------------------

/** An error's class and SQLSTATE, never its message (a Drizzle query error's message carries its parameters). */
function errorTag(err: unknown): { error: string; code?: string } {
  const codeOf = (e: unknown): string | undefined => (
    e !== null && typeof e === 'object' && typeof (e as { code?: unknown }).code === 'string'
      ? (e as { code: string }).code
      : undefined
  );
  const name = err instanceof Error ? err.name : typeof err;
  const code = codeOf(err) ?? (err instanceof Error ? codeOf(err.cause) : undefined);
  return code ? { error: name, code } : { error: name };
}

function reportFailure(stage: string, err: unknown, ids: Record<string, string>): void {
  console.error(`${LOG_PREFIX} ${stage} failed`, { ...ids, ...errorTag(err) });
  captureException(err, undefined, { job: 'volumeForecast', stage }, { fingerprint: ['volume-forecast', stage] });
}

/** Driver and network codes for a connection that is gone or could not be had. */
const CONNECTION_CODES = new Set([
  'CONNECTION_CLOSED', 'CONNECTION_ENDED', 'CONNECTION_DESTROYED', 'CONNECT_TIMEOUT',
  'ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'EPIPE',
  '57P01', '57P02', '57P03', '53300', // admin/crash shutdown, cannot connect now, too many connections
]);

/**
 * The database itself is unavailable, as opposed to one volume's statement
 * failing. Such a failure is not isolated to a volume: it fails the org, so
 * its job is retried and the hook does not run on a half-written org.
 */
export function isConnectionFailure(err: unknown): boolean {
  const { code } = errorTag(err);
  return code !== undefined && (CONNECTION_CODES.has(code) || code.startsWith('08'));
}

interface ChunkDevice { id: string; osType: unknown; managed: boolean }
interface ChunkRead {
  devices: ChunkDevice[];
  /** Device id → its catalog in `volume_key` order (the device page's order); null when a row failed its checks. */
  catalogs: Map<string, CatalogVolume[] | null>;
  compute: CatalogVolume[];
  clear: string[];
  history: Map<string, RawHistoryRow[]>;
  disks: Map<string, Array<{ mountPoint: string; totalGb: number; freeGb: number }>>;
  historyRows: number;
  /** Devices skipped because a catalog row failed its checks. */
  catalogFailures: number;
}

function pushTo<K, V>(map: Map<K, V[]>, key: K, value: V): void {
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
}

/** Statements (a) to (d) of one chunk. Runs inside the caller's system context. */
async function readChunk(orgId: string, today: string, afterDeviceId: string | null): Promise<ChunkRead> {
  const windowStart = addDays(today, -ELIGIBILITY_WINDOW_DAYS);
  const lookbackStart = addDays(today, -FORECAST_LOOKBACK_DAYS);

  // (a) The next chunk of the org's devices that have catalog rows.
  const deviceRows = await db
    .selectDistinct({
      id: deviceVolumes.deviceId,
      osType: devices.osType,
      isEphemeral: devices.isEphemeral,
      notParked: sql<unknown>`${notParkedDeviceCondition()}`,
    })
    .from(deviceVolumes)
    .innerJoin(devices, and(eq(devices.id, deviceVolumes.deviceId), eq(devices.orgId, deviceVolumes.orgId)))
    .where(and(
      eq(deviceVolumes.orgId, orgId),
      afterDeviceId === null ? undefined : gt(deviceVolumes.deviceId, afterDeviceId),
    ))
    .orderBy(asc(deviceVolumes.deviceId))
    .limit(FORECAST_DEVICE_CHUNK);

  const chunkDevices: ChunkDevice[] = deviceRows.map((d) => ({
    id: d.id,
    osType: d.osType,
    // Parked (holding org) and Quick Support devices store nothing (decision 5).
    managed: d.notParked === true && d.isEphemeral === false,
  }));
  const out: ChunkRead = {
    devices: chunkDevices, catalogs: new Map(), compute: [], clear: [], history: new Map(), disks: new Map(),
    historyRows: 0, catalogFailures: 0,
  };
  if (chunkDevices.length === 0) return out;

  // (b) Their catalogs, with the eligibility count on the history primary key.
  const catalogRows = await db
    .select({
      id: deviceVolumes.id,
      deviceId: deviceVolumes.deviceId,
      volumeKey: deviceVolumes.volumeKey,
      mountPoint: deviceVolumes.mountPoint,
      backingDevice: deviceVolumes.backingDevice,
      isOsVolume: deviceVolumes.isOsVolume,
      firstRecordedOn: deviceVolumes.firstRecordedOn,
      hasStoredForecast: sql<unknown>`(${deviceVolumes.forecastState} IS NOT NULL)`,
      // The outer column is written out: in a single-table select Drizzle renders a column
      // interpolated here as a bare "id" (#9644), which would bind to the inner table.
      recordedDays30: sql<unknown>`(
        SELECT count(*) FROM device_volume_usage_daily h
        WHERE h.volume_id = device_volumes.id
          AND h.sample_day >= ${windowStart}::date AND h.sample_day < ${today}::date
      )`,
    })
    .from(deviceVolumes)
    .where(and(eq(deviceVolumes.orgId, orgId), inArray(deviceVolumes.deviceId, chunkDevices.map((d) => d.id))))
    // The device page reads its catalog ORDER BY volume_key, and resolveSystemVolume takes the
    // first flagged row: the same order here gives the same system volume.
    .orderBy(asc(deviceVolumes.deviceId), asc(deviceVolumes.volumeKey));

  for (const r of catalogRows) {
    if (out.catalogs.get(r.deviceId) === null) continue;
    let v: CatalogVolume;
    try {
      v = {
        id: r.id,
        deviceId: r.deviceId,
        volumeKey: r.volumeKey,
        mountPoint: r.mountPoint,
        backingDevice: r.backingDevice,
        isOsVolume: r.isOsVolume,
        firstRecordedOn: asDay(r.firstRecordedOn, 'first_recorded_on'),
        recordedDays30: asCount(r.recordedDays30, 'recorded day count'),
        hasStoredForecast: r.hasStoredForecast === true,
      };
    } catch (err) {
      // The device page fails on the same row, so there is no forecast to agree with:
      // leave the whole device as it is.
      reportFailure('catalog check', err, { orgId, deviceId: r.deviceId, volumeId: r.id });
      out.catalogs.set(r.deviceId, null);
      out.catalogFailures++;
      continue;
    }
    pushTo(out.catalogs as Map<string, CatalogVolume[]>, r.deviceId, v);
  }

  for (const d of chunkDevices) {
    const catalog = out.catalogs.get(d.id);
    if (!catalog) continue;
    const { compute, clear } = selectForecastVolumes(d, catalog);
    out.compute.push(...compute);
    out.clear.push(...clear);
  }
  if (out.compute.length === 0) return out;

  // (c) 90 days of history for the volumes being computed, on the primary key. Today is read
  // too: it is the latest row when a volume has no device_disks match.
  const historyRows = await db
    .select({
      volumeId: deviceVolumeUsageDaily.volumeId,
      day: deviceVolumeUsageDaily.sampleDay,
      totalBytes: deviceVolumeUsageDaily.totalBytes,
      freeBytes: deviceVolumeUsageDaily.freeBytes,
    })
    .from(deviceVolumeUsageDaily)
    .where(and(
      eq(deviceVolumeUsageDaily.orgId, orgId),
      inArray(deviceVolumeUsageDaily.volumeId, out.compute.map((v) => v.id)),
      gte(deviceVolumeUsageDaily.sampleDay, lookbackStart),
      lte(deviceVolumeUsageDaily.sampleDay, today),
    ))
    .orderBy(asc(deviceVolumeUsageDaily.volumeId), asc(deviceVolumeUsageDaily.sampleDay));
  out.historyRows = historyRows.length;
  for (const r of historyRows) pushTo(out.history, r.volumeId, r);

  // (d) Current sizes, in the device page's order: matchCurrentDisks keeps the first row per volume.
  const diskRows = await db
    .select({
      deviceId: deviceDisks.deviceId,
      mountPoint: deviceDisks.mountPoint,
      totalGb: deviceDisks.totalGb,
      freeGb: deviceDisks.freeGb,
    })
    .from(deviceDisks)
    .where(and(
      eq(deviceDisks.orgId, orgId),
      inArray(deviceDisks.deviceId, [...new Set(out.compute.map((v) => v.deviceId))]),
    ))
    .orderBy(asc(deviceDisks.deviceId), asc(deviceDisks.mountPoint), asc(deviceDisks.id));
  for (const r of diskRows) pushTo(out.disks, r.deviceId, r);
  return out;
}

interface Computed { volumeId: string; columns: StoredForecastColumns }

/** One chunk's forecasts, in memory; each legacy read in its own transaction, caught outside it. */
async function computeChunk(orgId: string, today: string, chunk: ChunkRead):
Promise<{ computed: Computed[]; failed: number; legacyReads: number }> {
  const lookbackStart = addDays(today, -FORECAST_LOOKBACK_DAYS);
  const byDevice = new Map(chunk.devices.map((d) => [d.id, d]));
  const computed: Computed[] = [];
  let failed = 0;
  let legacyReads = 0;

  for (const v of chunk.compute) {
    const device = byDevice.get(v.deviceId)!;
    const catalog = chunk.catalogs.get(v.deviceId)!;
    try {
      const matched = matchCurrentDisks(device.osType, catalog, chunk.disks.get(v.deviceId) ?? []).get(v.id);
      const { recorded, current } = volumeForecastBasis(chunk.history.get(v.id) ?? [], matched, today);
      let input = buildForecastInput({ recorded, legacy: [], ...current, today });

      // Legacy days (decision 6). The device page passes the system drive's legacy days from
      // the lookback start up to first_recorded_on, and buildForecastInput uses them only below
      // MIN_WEEKLY_DIFFS weekly differences. Applying that same test first gives the same input
      // and reads legacy only for young system drives that need it.
      const isSystem = resolveSystemVolume(catalog, device.osType)?.id === v.id;
      if (isSystem && lookbackStart < v.firstRecordedOn && weeklyRates(input.points, today).length < MIN_WEEKLY_DIFFS) {
        let legacy: Array<{ day: string; freeBytes: number }>;
        try {
          legacyReads++;
          legacy = await withSystemDbAccessContext(
            () => loadLegacySystemDrivePoints(orgId, v.deviceId, lookbackStart, v.firstRecordedOn),
            'volume-forecast-legacy',
          );
        } catch (err) {
          if (isConnectionFailure(err)) throw err;
          // Without its legacy days the forecast would differ from the device page (and could
          // flip growing to insufficient_history for a night): leave the volume as it was.
          reportFailure('legacy read', err, { orgId, deviceId: v.deviceId, volumeId: v.id });
          failed++;
          continue;
        }
        input = buildForecastInput({ recorded, legacy: legacy.filter((l) => l.day < today), ...current, today });
      }

      computed.push({ volumeId: v.id, columns: toStoredForecast(forecastVolume(input), current, today) });
    } catch (err) {
      if (isConnectionFailure(err)) throw err;
      reportFailure('compute', err, { orgId, deviceId: v.deviceId, volumeId: v.id });
      failed++;
    }
  }
  return { computed, failed, legacyReads };
}

/** Write computed forecasts in one statement; returns rows written (a volume evicted since the read matches none). */
async function writeComputed(orgId: string, rows: readonly Computed[]): Promise<number> {
  if (rows.length === 0) return 0;
  const values = sql.join(rows.map(({ volumeId, columns: c }) => sql`(
    ${volumeId}::uuid, ${c.forecastState}::varchar, ${c.paceBytesPerDay}::double precision,
    ${c.projectedFullOn}::date, ${c.earliestFullOn}::date, ${c.forecastBasisDays}::integer,
    ${c.forecastUsesEstimated}::boolean, ${c.forecastComputedFor}::date,
    ${c.forecastTotalBytes}::bigint, ${c.forecastFreeBytes}::bigint
  )`), sql`, `);
  // Forecast columns only: updated_at and every other column stay as they are.
  const updated = await db.execute<{ id: string }>(sql`
    UPDATE device_volumes AS v SET
      forecast_state = x.forecast_state,
      pace_bytes_per_day = x.pace_bytes_per_day,
      projected_full_on = x.projected_full_on,
      earliest_full_on = x.earliest_full_on,
      forecast_basis_days = x.forecast_basis_days,
      forecast_uses_estimated = x.forecast_uses_estimated,
      forecast_computed_for = x.forecast_computed_for,
      forecast_total_bytes = x.forecast_total_bytes,
      forecast_free_bytes = x.forecast_free_bytes
    FROM (VALUES ${values}) AS x(id, forecast_state, pace_bytes_per_day, projected_full_on, earliest_full_on,
      forecast_basis_days, forecast_uses_estimated, forecast_computed_for, forecast_total_bytes, forecast_free_bytes)
    WHERE v.id = x.id AND v.org_id = ${orgId}::uuid
    RETURNING v.id
  `);
  return updated.length;
}

/** Null the nine columns of the volumes that still hold a stored forecast; returns how many went from set to null. */
async function writeCleared(orgId: string, ids: readonly string[]): Promise<number> {
  if (ids.length === 0) return 0;
  const cleared = await db
    .update(deviceVolumes)
    .set({ ...CLEARED_FORECAST })
    .where(and(
      eq(deviceVolumes.orgId, orgId),
      inArray(deviceVolumes.id, [...ids]),
      isNotNull(deviceVolumes.forecastState),
    ))
    .returning({ id: deviceVolumes.id });
  return cleared.length;
}

/** One chunk's writes in one transaction; on failure, one transaction per volume, each caught outside it. */
async function writeChunk(orgId: string, computed: readonly Computed[], clear: readonly string[]):
Promise<{ computed: number; cleared: number; failed: number; fallbacks: number }> {
  if (computed.length === 0 && clear.length === 0) return { computed: 0, cleared: 0, failed: 0, fallbacks: 0 };
  try {
    return await withSystemDbAccessContext(async () => ({
      computed: await writeComputed(orgId, computed),
      cleared: await writeCleared(orgId, clear),
      failed: 0,
      fallbacks: 0,
    }), 'volume-forecast-write');
  } catch (err) {
    // A database that is down fails the org (retried, no hook); anything else is one row's problem.
    if (isConnectionFailure(err)) throw err;
    reportFailure('chunk write', err, { orgId });
  }

  const result = { computed: 0, cleared: 0, failed: 0, fallbacks: 1 };
  for (const row of computed) {
    try {
      result.computed += await withSystemDbAccessContext(() => writeComputed(orgId, [row]), 'volume-forecast-write');
    } catch (err) {
      if (isConnectionFailure(err)) throw err;
      reportFailure('write', err, { orgId, volumeId: row.volumeId });
      result.failed++;
    }
  }
  for (const id of clear) {
    try {
      result.cleared += await withSystemDbAccessContext(() => writeCleared(orgId, [id]), 'volume-forecast-write');
    } catch (err) {
      if (isConnectionFailure(err)) throw err;
      reportFailure('clear', err, { orgId, volumeId: id });
      result.failed++;
    }
  }
  return result;
}

/**
 * Compute and store the forecast of every eligible volume of `orgId` for the
 * UTC day `today`, clear those that no longer qualify, then run the
 * `onVolumeForecastsComputed` handlers (C4). `computed` counts forecasts
 * written; `cleared` counts volumes whose stored forecast went to null.
 *
 * Must run with no DB context held: every catch here relies on each
 * transaction being top-level. Rejects when a read fails or the database is
 * unavailable (`isConnectionFailure`) at any step: chunks already
 * written stay written, the hook does not run, and a retry on the same day
 * rewrites them with the same values.
 */
export async function computeOrgVolumeForecasts(orgId: string, today: string): Promise<{ computed: number; cleared: number }> {
  if (hasDbAccessContext()) throw new Error('computeOrgVolumeForecasts must run with no DB context held');
  addDays(asDay(today, 'today'), 0); // a real calendar day, or RangeError

  const totals = { computed: 0, cleared: 0, failed: 0, chunks: 0, devices: 0, historyRows: 0, legacyReads: 0, chunkWriteFallbacks: 0 };
  let cursor: string | null = null;
  for (;;) {
    const after: string | null = cursor;
    const chunk: ChunkRead = await withSystemDbAccessContext(() => readChunk(orgId, today, after), 'volume-forecast-read');
    if (chunk.devices.length === 0) break;
    totals.chunks++;
    totals.devices += chunk.devices.length;
    totals.historyRows += chunk.historyRows;
    totals.failed += chunk.catalogFailures;

    const { computed, failed, legacyReads } = await computeChunk(orgId, today, chunk);
    totals.failed += failed;
    totals.legacyReads += legacyReads;

    const written = await writeChunk(orgId, computed, chunk.clear);
    totals.computed += written.computed;
    totals.cleared += written.cleared;
    totals.failed += written.failed;
    totals.chunkWriteFallbacks += written.fallbacks;

    if (chunk.devices.length < FORECAST_DEVICE_CHUNK) break;
    cursor = chunk.devices[chunk.devices.length - 1]!.id;
  }

  console.log(`${LOG_PREFIX} org done`, { orgId, today, ...totals });

  for (const [index, handler] of handlers.entries()) {
    try {
      await handler(orgId, today);
    } catch (err) {
      reportFailure('hook', err, { orgId, handler: handler.name || `#${index}` });
    }
  }
  return { computed: totals.computed, cleared: totals.cleared };
}
