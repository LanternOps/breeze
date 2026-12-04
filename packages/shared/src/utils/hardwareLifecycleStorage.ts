/**
 * The Hardware Lifecycle report's Storage section (disk space over time,
 * #13090): a pure builder over the forecasts the nightly job stored on
 * `device_volumes` (index contract C4), plus the formatters the PDF and the web
 * preview share so both read identically. Nothing here fits a trend: it reads
 * the stored fields and derives sizes, labels and the bands from them.
 *
 * Every day is a `YYYY-MM-DD` UTC calendar day. `today` is the report run's own
 * generated day, never the clock at render time, so a re-rendered run reads the
 * same on any later day.
 */
import type {
  HardwareLifecycleStorageRow,
  HardwareLifecycleStorageSection,
} from '../types/hardwareLifecycleReport';
import { formatBytes } from './formatBytes';
import { monthYear } from './hardwareLifecycle';

export const STORAGE_LIST_CAP = 25;
export const FASTEST_GROWERS_CAP = 10;
export const DAYS_PER_MONTH = 30.4375;
/**
 * A row whose forecast was computed more than this many days before the newest
 * one in scope is left out of every list, total and count: the nightly job has
 * not recomputed it for over a week (the `disk_runway` alert retires such a
 * forecast for the same reason), and a customer-facing page cannot date each row.
 */
export const MAX_FORECAST_LAG_DAYS = 7;
/** Dates further out than this read to the month (spec §8.2). */
const DAY_PRECISION_HORIZON_DAYS = 90;
const WITHIN_180_DAYS = 180;
/** The forecast's own horizon: a steady drive slower than this is "beyond 3 years". */
const HORIZON_DAYS = 1095;

/** One `device_volumes` row as the report reads it: the C4 columns, never recomputed. */
export type StoredVolumeForecast = {
  volumeId: string;
  deviceId: string;
  deviceName: string;
  site: string | null;
  mountPoint: string;
  forecastState: string | null;
  paceBytesPerDay: number | null;
  projectedFullOn: string | null;
  forecastUsesEstimated: boolean | null;
  forecastComputedFor: string | null;
  forecastTotalBytes: number | null;
  forecastFreeBytes: number | null;
};

const DAY_MS = 86_400_000;
const DAY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function dayMs(day: string): number | null {
  if (!DAY_PATTERN.test(day)) return null;
  const ms = Date.parse(`${day}T00:00:00.000Z`);
  if (Number.isNaN(ms) || new Date(ms).toISOString().slice(0, 10) !== day) return null;
  return ms;
}

function isDay(value: unknown): value is string {
  return typeof value === 'string' && dayMs(value) !== null;
}

/** Whole UTC days from `from` to `to` (negative when `to` is earlier). */
function daysBetween(from: string, to: string): number {
  return Math.round((dayMs(to)! - dayMs(from)!) / DAY_MS);
}

const isFiniteNumber = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);

/** The UTC day of a run's `generatedAt` timestamp; the day every relative label counts from. */
export function storageReportDay(generatedAt: string | null | undefined): string | null {
  if (typeof generatedAt !== 'string') return null;
  const ms = Date.parse(generatedAt);
  return Number.isNaN(ms) ? null : new Date(ms).toISOString().slice(0, 10);
}

/** "14 Jan 2027" */
export function formatStorageDay(day: string): string {
  const ms = dayMs(day);
  if (ms === null) return day;
  const d = new Date(ms);
  return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
}

/** Binary sizes as the device Storage card prints them: "238 GB", from 1024 GB up "7.3 TB". */
export function formatStorageBytes(bytes: number): string {
  const TIB = 2 ** 40;
  if (isFiniteNumber(bytes) && bytes >= TIB) {
    return `${(bytes / TIB).toFixed(1).replace(/\.0$/, '')} TB`;
  }
  return formatBytes(bytes, 1);
}

/** "+4.2 GB/month" */
export function formatPacePerMonth(paceBytesPerDay: number): string {
  const monthly = paceBytesPerDay * DAYS_PER_MONTH;
  const sign = monthly > 0 ? '+' : monthly < 0 ? '-' : '';
  return `${sign}${formatStorageBytes(Math.abs(monthly))}/month`;
}

/**
 * When a drive will be full, counted from the report day: "now" on or before
 * it, "14 Jan 2027 (in 42 days)" within 90 days, "Sep 2027" beyond, and
 * "beyond 3 years" for null (a steady drive the builder kept for that reason).
 * A value that is not a real day is printed as stored, never as a reassurance.
 */
export function storageFullDateLabel(projectedFullOn: string | null, today: string): string {
  if (projectedFullOn === null) return 'beyond 3 years';
  if (!isDay(projectedFullOn) || !isDay(today)) return projectedFullOn;
  const days = daysBetween(today, projectedFullOn);
  if (days <= 0) return 'now';
  if (days <= DAY_PRECISION_HORIZON_DAYS) {
    return `${formatStorageDay(projectedFullOn)} (in ${days} ${days === 1 ? 'day' : 'days'})`;
  }
  return monthYear(projectedFullOn);
}

function toRow(r: StoredVolumeForecast, total: number, free: number, pace: number): HardwareLifecycleStorageRow {
  const inUse = Math.max(0, total - free);
  const growth = Math.max(0, pace);
  return {
    volumeId: r.volumeId,
    deviceId: r.deviceId,
    deviceName: r.deviceName,
    site: r.site,
    mountPoint: r.mountPoint,
    totalBytes: total,
    inUseBytes: inUse,
    paceBytesPerDay: pace,
    projectedFullOn: r.projectedFullOn,
    needBytes1y: Math.round(inUse + growth * 365),
    needBytes3y: Math.round(inUse + growth * HORIZON_DAYS),
    estimated: r.forecastUsesEstimated === true,
  };
}

const byDateThenName = (a: HardwareLifecycleStorageRow, b: HardwareLifecycleStorageRow): number =>
  (a.projectedFullOn ?? '').localeCompare(b.projectedFullOn ?? '')
  || a.deviceName.toLowerCase().localeCompare(b.deviceName.toLowerCase())
  || a.mountPoint.localeCompare(b.mountPoint);

const byPaceDesc = (a: HardwareLifecycleStorageRow, b: HardwareLifecycleStorageRow): number =>
  b.paceBytesPerDay - a.paceBytesPerDay || byDateThenName(a, b);

/**
 * Sorts stored forecasts into the section. A row is listed only when its state
 * says so and every value it needs is present; anything else is skipped, never
 * thrown on. `today` is the run's generated day.
 */
export function buildStorageSection(
  rows: readonly StoredVolumeForecast[],
  today: string,
): HardwareLifecycleStorageSection {
  // Every band counts from this day; a bad one would silently re-band every row.
  if (!isDay(today)) throw new RangeError(`buildStorageSection: today is not a YYYY-MM-DD day: ${JSON.stringify(today)}`);
  let newest: string | null = null;
  for (const r of rows) {
    if (isDay(r.forecastComputedFor) && (newest === null || r.forecastComputedFor > newest)) newest = r.forecastComputedFor;
  }

  const within90: HardwareLifecycleStorageRow[] = [];
  const within180: HardwareLifecycleStorageRow[] = [];
  const growers: HardwareLifecycleStorageRow[] = [];
  let gatheringCount = 0;

  for (const r of rows) {
    if (newest === null || !isDay(r.forecastComputedFor)) continue;
    if (daysBetween(r.forecastComputedFor, newest) > MAX_FORECAST_LAG_DAYS) continue;

    if (r.forecastState === 'insufficient_history') {
      gatheringCount += 1;
      continue;
    }
    const total = r.forecastTotalBytes;
    const free = r.forecastFreeBytes;
    const pace = r.paceBytesPerDay;
    if (!isFiniteNumber(total) || !isFiniteNumber(free) || !isFiniteNumber(pace) || total <= 0) continue;

    if (r.forecastState === 'growing') {
      if (!isDay(r.projectedFullOn) || pace <= 0) continue;
      const row = toRow(r, total, free, pace);
      const days = daysBetween(today, r.projectedFullOn);
      if (days <= DAY_PRECISION_HORIZON_DAYS) within90.push(row);
      else if (days <= WITHIN_180_DAYS) within180.push(row);
      else growers.push(row);
    } else if (r.forecastState === 'stable') {
      // A steady drive that is still filling, slowly. It is listed only when its
      // stored free space lasts beyond the forecast's three-year horizon at its
      // stored pace, so the "beyond 3 years" its Full cell reads is true.
      if (pace <= 0 || free / pace <= HORIZON_DAYS) continue;
      growers.push(toRow({ ...r, projectedFullOn: null }, total, free, pace));
    }
  }

  within90.sort(byDateThenName);
  within180.sort(byDateThenName);
  growers.sort(byPaceDesc);

  return {
    forecastsComputedFor: newest,
    within90: within90.slice(0, STORAGE_LIST_CAP),
    within180: within180.slice(0, STORAGE_LIST_CAP),
    fastestGrowers: growers.slice(0, FASTEST_GROWERS_CAP),
    totals: { within90: within90.length, within180: within180.length, fastestGrowers: growers.length },
    gatheringCount,
  };
}
