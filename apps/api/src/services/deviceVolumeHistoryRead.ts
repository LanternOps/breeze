/**
 * Disk space over time (#13090): the per-volume history response behind
 * `GET /devices/:id/disks/history` (spec §6.5, §7.1, §8).
 *
 * Reads through the ambient `db`, so it runs in the caller's request access
 * context: the route checks the device (org and site) first, and RLS keeps
 * every read to the caller's orgs. At most five statements per call, none in
 * a loop: the catalog; the history on the primary key; one batched read of
 * the last row of volumes last seen before the forecast lookback; the
 * device's `device_disks`; the legacy system-drive rollups. A device with no
 * catalog rows costs one.
 *
 * `matchCurrentDisks` is shared with the nightly stored-forecast job, so the
 * device page and the stored forecast agree on a volume's current size.
 */
import { normalizeScanPath } from '@breeze/shared';
import type { DeviceVolumeHistory, DeviceVolumeHistoryResponse, VolumeUsagePoint } from '@breeze/shared';
import { and, asc, eq, gte, inArray, lte, or } from 'drizzle-orm';
import { db } from '../db';
import { deviceDisks, deviceVolumes, deviceVolumeUsageDaily } from '../db/schema';
import { gbToBytes, utcDay } from './deviceVolumeHistory';
import { addDays, FORECAST_LOOKBACK_DAYS, forecastVolume } from './volumeForecast';
import {
  buildForecastInput,
  loadLegacySystemDrivePoints,
  pickForecastCarriers,
  resolveSystemVolume,
} from './volumeForecastInputs';

export type DiskHistoryRange = '30d' | '90d' | '1y' | 'all';
export const DISK_HISTORY_RANGES = ['30d', '90d', '1y', 'all'] as const satisfies readonly DiskHistoryRange[];
/** The history retention ceiling (C2, `DEVICE_VOLUME_USAGE_RETENTION_DAYS` at most 3650). */
export const HISTORY_MAX_SPAN_DAYS = 3650;

export interface HistoryWindow { startDay: string; endDay: string; all: boolean }

const RANGE_DAYS: Record<Exclude<DiskHistoryRange, 'all'>, number> = { '30d': 30, '90d': 90, '1y': 365 };

/**
 * The chart window, today counted as its last day. The query is validated by
 * the route (`diskHistoryQuerySchema`): a date pair is used as given, else
 * `range` (default `90d`).
 */
export function resolveHistoryWindow(
  q: { range?: DiskHistoryRange; startDate?: string; endDate?: string }, today: string,
): HistoryWindow {
  if (q.startDate !== undefined && q.endDate !== undefined) {
    return { startDay: q.startDate, endDay: q.endDate, all: false };
  }
  const range = q.range ?? '90d';
  if (range === 'all') return { startDay: addDays(today, -(HISTORY_MAX_SPAN_DAYS - 1)), endDay: today, all: true };
  return { startDay: addDays(today, -(RANGE_DAYS[range] - 1)), endDay: today, all: false };
}

type DiskRow = { mountPoint: string; totalGb: number; freeGb: number };

/** Volume id → the first disk row whose normalized mount point is its key, skipping rows with a non-finite size. */
function matchDiskRows<R extends DiskRow>(
  osType: unknown, catalog: ReadonlyArray<{ id: string; volumeKey: string }>, diskRows: readonly R[],
): Map<string, R> {
  const idByKey = new Map(catalog.map((v) => [v.volumeKey, v.id]));
  const out = new Map<string, R>();
  for (const row of diskRows) {
    if (!Number.isFinite(row.totalGb) || !Number.isFinite(row.freeGb)) continue;
    const id = idByKey.get(normalizeScanPath(osType, row.mountPoint));
    if (id === undefined || out.has(id)) continue;
    out.set(id, row);
  }
  return out;
}

/**
 * Volume id → current total and free bytes from `device_disks` (C3). A disk row
 * matches the catalog row whose `volumeKey` is `normalizeScanPath(osType,
 * mountPoint)`; the first row wins (`C:\` and `c:/` are one volume). A volume
 * with no usable row is absent: callers then forecast from its latest recorded
 * row. Pure.
 */
export function matchCurrentDisks(
  osType: unknown,
  catalog: ReadonlyArray<{ id: string; volumeKey: string }>,
  diskRows: ReadonlyArray<{ mountPoint: string; totalGb: number; freeGb: number }>,
): Map<string, { totalBytes: number; freeBytes: number }> {
  const out = new Map<string, { totalBytes: number; freeBytes: number }>();
  for (const [id, row] of matchDiskRows(osType, catalog, diskRows)) {
    out.set(id, { totalBytes: gbToBytes(row.totalGb), freeBytes: gbToBytes(row.freeGb) });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Reads. Every value is checked once here, so nothing below sees a Date, a
// numeric string or a non-finite number: `bigint` and `date` columns are mapped
// by the schema (`mode: 'number'`, `mode: 'string'`), and this fails loudly
// (a 500) if that mapping ever changes rather than ship a wrong day or NaN.
// ---------------------------------------------------------------------------

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

function asDay(value: unknown, what: string): string {
  if (typeof value === 'string' && DAY_RE.test(value)) return value;
  throw new TypeError(`volume history: ${what} is not a YYYY-MM-DD string`);
}

function asBytes(value: unknown, what: string): number {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  throw new TypeError(`volume history: ${what} is not a finite number`);
}

interface CatalogVolume {
  id: string;
  volumeKey: string;
  mountPoint: string;
  fsType: string | null;
  backingDevice: string | null;
  isOsVolume: boolean | null;
  firstRecordedOn: string;
  lastRecordedOn: string;
}

interface RecordedDay { day: string; totalBytes: number; usedBytes: number; freeBytes: number }

async function readCatalog(deviceId: string, orgId: string): Promise<CatalogVolume[]> {
  const rows = await db
    .select({
      id: deviceVolumes.id,
      volumeKey: deviceVolumes.volumeKey,
      mountPoint: deviceVolumes.mountPoint,
      fsType: deviceVolumes.fsType,
      backingDevice: deviceVolumes.backingDevice,
      isOsVolume: deviceVolumes.isOsVolume,
      firstRecordedOn: deviceVolumes.firstRecordedOn,
      lastRecordedOn: deviceVolumes.lastRecordedOn,
    })
    .from(deviceVolumes)
    .where(and(eq(deviceVolumes.deviceId, deviceId), eq(deviceVolumes.orgId, orgId)))
    .orderBy(asc(deviceVolumes.volumeKey));
  return rows.map((r) => ({
    ...r,
    firstRecordedOn: asDay(r.firstRecordedOn, 'first_recorded_on'),
    lastRecordedOn: asDay(r.lastRecordedOn, 'last_recorded_on'),
  }));
}

// A function, not a module-level object: route tests that mock `db/schema`
// without these tables import this module (through routes/devices) and must
// not touch them at import time.
const historyColumns = () => ({
  volumeId: deviceVolumeUsageDaily.volumeId,
  day: deviceVolumeUsageDaily.sampleDay,
  totalBytes: deviceVolumeUsageDaily.totalBytes,
  usedBytes: deviceVolumeUsageDaily.usedBytes,
  freeBytes: deviceVolumeUsageDaily.freeBytes,
});

function toRecordedDay(r: { day: unknown; totalBytes: unknown; usedBytes: unknown; freeBytes: unknown }): RecordedDay {
  return {
    day: asDay(r.day, 'sample_day'),
    totalBytes: asBytes(r.totalBytes, 'total_bytes'),
    usedBytes: asBytes(r.usedBytes, 'used_bytes'),
    freeBytes: asBytes(r.freeBytes, 'free_bytes'),
  };
}

/** Volume id → its rows, ascending by day: the window and lookback on the primary key, plus long-gone volumes' last row. */
async function readHistory(catalog: readonly CatalogVolume[], fromDay: string, toDay: string):
Promise<Map<string, RecordedDay[]>> {
  const out = new Map<string, RecordedDay[]>(catalog.map((v) => [v.id, []]));
  const push = (rows: Array<{ volumeId: string; day: unknown; totalBytes: unknown; usedBytes: unknown; freeBytes: unknown }>) => {
    for (const r of rows) out.get(r.volumeId)?.push(toRecordedDay(r));
  };

  push(await db
    .select(historyColumns())
    .from(deviceVolumeUsageDaily)
    .where(and(
      inArray(deviceVolumeUsageDaily.volumeId, catalog.map((v) => v.id)),
      gte(deviceVolumeUsageDaily.sampleDay, fromDay),
      lte(deviceVolumeUsageDaily.sampleDay, toDay),
    )));

  // A volume last seen before the lookback still reaches the forecast with its
  // last observation, so it reads as stale rather than "gathering history".
  const gone = catalog.filter((v) => v.lastRecordedOn < fromDay);
  if (gone.length > 0) {
    push(await db
      .select(historyColumns())
      .from(deviceVolumeUsageDaily)
      .where(or(...gone.map((v) => and(
        eq(deviceVolumeUsageDaily.volumeId, v.id),
        eq(deviceVolumeUsageDaily.sampleDay, v.lastRecordedOn),
      )))));
  }

  for (const rows of out.values()) rows.sort((a, b) => (a.day < b.day ? -1 : a.day > b.day ? 1 : 0));
  return out;
}

async function readDiskRows(deviceId: string, orgId: string) {
  return db
    .select({
      mountPoint: deviceDisks.mountPoint,
      totalGb: deviceDisks.totalGb,
      usedGb: deviceDisks.usedGb,
      freeGb: deviceDisks.freeGb,
    })
    .from(deviceDisks)
    .where(and(eq(deviceDisks.deviceId, deviceId), eq(deviceDisks.orgId, orgId)))
    // `matchCurrentDisks` keeps the first row per volume; make "first" stable.
    .orderBy(asc(deviceDisks.mountPoint), asc(deviceDisks.id));
}

const minDay = (a: string, b: string) => (a < b ? a : b);
const maxDay = (a: string, b: string) => (a > b ? a : b);
const inRange = (day: string, from: string, to: string) => day >= from && day <= to;

function compareVolumes(systemId: string | null) {
  return (a: CatalogVolume, b: CatalogVolume): number => {
    if ((a.id === systemId) !== (b.id === systemId)) return a.id === systemId ? -1 : 1;
    return a.mountPoint.localeCompare(b.mountPoint)
      || (a.volumeKey < b.volumeKey ? -1 : a.volumeKey > b.volumeKey ? 1 : 0)
      || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  };
}

/**
 * Every catalog volume of the device with its daily series in `window` (and,
 * for the system drive, estimated days from before recording began) and its
 * forecast, computed on read by `forecastVolume` over completed UTC days.
 * The forecast does not depend on the window.
 */
export async function loadDeviceVolumeHistory(
  device: { id: string; orgId: string; osType: unknown },
  window: HistoryWindow,
  now: Date,
): Promise<DeviceVolumeHistoryResponse> {
  const today = utcDay(now);
  const lookbackStart = addDays(today, -FORECAST_LOOKBACK_DAYS);
  const { startDay, endDay } = window;

  const catalog = await readCatalog(device.id, device.orgId);
  if (catalog.length === 0) {
    return { data: [], startDate: window.all ? endDay : startDay, endDate: endDay };
  }

  const fromDay = minDay(startDay, lookbackStart);
  const history = await readHistory(catalog, fromDay, maxDay(endDay, today));

  const diskRows = await readDiskRows(device.id, device.orgId);
  const currentRows = matchDiskRows(device.osType, catalog, diskRows);
  const currentSizes = matchCurrentDisks(device.osType, catalog, diskRows);

  const system = resolveSystemVolume(catalog, device.osType);
  const legacy = system && fromDay < system.firstRecordedOn
    ? await loadLegacySystemDrivePoints(device.orgId, device.id, fromDay, system.firstRecordedOn)
    : [];

  const carriers = pickForecastCarriers(catalog, device.osType);

  const data: DeviceVolumeHistory[] = [...catalog].sort(compareVolumes(system?.id ?? null)).map((v) => {
    const rows = history.get(v.id) ?? [];
    const isSystem = v.id === system?.id;

    const recordedDays = new Set<string>();
    const series: VolumeUsagePoint[] = [];
    for (const r of rows) {
      if (!inRange(r.day, startDay, endDay)) continue;
      recordedDays.add(r.day);
      series.push({ day: r.day, totalBytes: r.totalBytes, usedBytes: r.usedBytes, freeBytes: r.freeBytes, estimated: false });
    }
    if (isSystem) {
      for (const l of legacy) {
        if (!inRange(l.day, startDay, endDay) || recordedDays.has(l.day)) continue;
        series.push({ day: l.day, totalBytes: null, usedBytes: null, freeBytes: l.freeBytes, estimated: true });
      }
      series.sort((a, b) => (a.day < b.day ? -1 : a.day > b.day ? 1 : 0));
    }

    const diskRow = currentRows.get(v.id);
    const size = currentSizes.get(v.id);
    const current = diskRow && size
      ? {
        totalBytes: size.totalBytes,
        usedBytes: Number.isFinite(diskRow.usedGb) ? gbToBytes(diskRow.usedGb) : Math.max(0, size.totalBytes - size.freeBytes),
        freeBytes: size.freeBytes,
      }
      : null;

    const carrierId = carriers.get(v.id) ?? v.id;
    let forecast: DeviceVolumeHistory['forecast'] = null;
    if (carrierId === v.id) {
      const latest = rows[rows.length - 1];
      const basis = size ?? (latest ? { totalBytes: latest.totalBytes, freeBytes: latest.freeBytes } : { totalBytes: 0, freeBytes: 0 });
      forecast = forecastVolume(buildForecastInput({
        // Completed days only: today's row is in the series, never in a forecast.
        recorded: rows.filter((r) => r.day < today && (r.day >= lookbackStart || r.day === v.lastRecordedOn)),
        legacy: isSystem ? legacy.filter((l) => l.day >= lookbackStart && l.day < today) : [],
        totalBytes: basis.totalBytes,
        freeBytes: basis.freeBytes,
        today,
      }));
    }

    return {
      volumeId: v.id,
      volumeKey: v.volumeKey,
      mountPoint: v.mountPoint,
      fsType: v.fsType,
      isSystemVolume: isSystem,
      current,
      firstRecordedOn: v.firstRecordedOn,
      lastRecordedOn: v.lastRecordedOn,
      series,
      forecast,
      sharesCapacityWith: carrierId === v.id ? null : carrierId,
    };
  });

  let startDate = startDay;
  if (window.all) {
    startDate = endDay;
    for (const v of data) if (v.series.length > 0 && v.series[0]!.day < startDate) startDate = v.series[0]!.day;
  }
  return { data, startDate, endDate: endDay };
}
