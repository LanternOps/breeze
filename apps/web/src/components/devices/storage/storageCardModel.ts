/**
 * Pure model behind the device Storage card (disk space over time, #13090):
 * the C3 response parser, UTC date and size formatting, chart rows, the
 * projection segment, and which sentence a volume's forecast gets.
 *
 * Every `YYYY-MM-DD` here is a UTC calendar day. It is formatted with
 * `timeZone: 'UTC'` so a browser west of UTC does not show the day before.
 */
import { DAYS_PER_MONTH, type DeviceVolumeHistory, type DeviceVolumeHistoryResponse } from '@breeze/shared';
import { formatStorage } from './storageSize';
import { formatDate } from '@/lib/dateTimeFormat';

export type StorageRange = '30d' | '90d' | '1y' | 'all';
export const STORAGE_RANGES: readonly StorageRange[] = ['30d', '90d', '1y', 'all'];

const GIB = 2 ** 30;
const DAY_MS = 86_400_000;
/** Forecast dates further out than this are shown to the month (spec §8.2). */
const DAY_PRECISION_HORIZON_DAYS = 90;
/** The projection line stops one year out when the volume fills later than that (§10.1). */
const PROJECTION_HORIZON_DAYS = 365;
/** A growing range narrower than this is not worth printing. */
const MIN_RANGE_DAYS = 30;
/** A stable pace under this a month reads as "no measurable change". */
const NO_CHANGE_MONTHLY_BYTES = 0.05 * GIB;
/** Wait assumed when an `insufficient_history` forecast does not say (about three weeks). */
const DEFAULT_DAYS_UNTIL_TREND = 19;
/** Up to this many days the wait is told in days, beyond it in weeks. */
const MAX_WAIT_IN_DAYS = 13;

function dayToUtcMs(day: string): number {
  const [y, m, d] = day.split('-').map(Number);
  return Date.UTC(y, m - 1, d);
}

function addDays(day: string, n: number): string {
  return new Date(dayToUtcMs(day) + n * DAY_MS).toISOString().slice(0, 10);
}

/** Whole UTC days from `from` to `to` (negative when `to` is earlier). */
export function daysBetween(from: string, to: string): number {
  return Math.round((dayToUtcMs(to) - dayToUtcMs(from)) / DAY_MS);
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const isFiniteNumber = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);

/** The fields the card reads at render time. A volume missing one would crash the render, not reach the error line. */
function isRenderableVolume(item: unknown): boolean {
  if (!isObject(item)) return false;
  if (typeof item.volumeId !== 'string' || typeof item.mountPoint !== 'string') return false;
  if (typeof item.firstRecordedOn !== 'string' || typeof item.lastRecordedOn !== 'string') return false;
  const { current, forecast, series } = item;
  if (current !== null && !(isObject(current) && isFiniteNumber(current.totalBytes) && isFiniteNumber(current.freeBytes))) {
    return false;
  }
  if (forecast !== null && !(isObject(forecast) && typeof forecast.state === 'string')) return false;
  if (!Array.isArray(series)) return false;
  return series.every((point) => isObject(point) && typeof point.day === 'string' && isFiniteNumber(point.freeBytes));
}

/**
 * Checks the shape of a `GET /devices/:id/disks/history` body and returns the
 * payload itself. Items are never rebuilt field by field, so a field the API
 * adds later reaches the card instead of being silently dropped. A bad shape
 * throws, which the card shows as its error line.
 */
export function parseDeviceVolumeHistoryResponse(json: unknown): DeviceVolumeHistoryResponse {
  if (!isObject(json)) throw new Error('Storage history response is not an object');
  const { data, startDate, endDate } = json;
  if (!Array.isArray(data)) throw new Error('Storage history response has no data array');
  if (typeof startDate !== 'string' || typeof endDate !== 'string') {
    throw new Error('Storage history response has no date window');
  }
  if (!data.every(isRenderableVolume)) throw new Error('Storage history response has a malformed volume');
  return json as unknown as DeviceVolumeHistoryResponse;
}

export function utcToday(now: Date = new Date()): string {
  return now.toISOString().slice(0, 10);
}

/** A UTC day, always to the day ("Nov 20, 2026"). */
export function formatDay(day: string): string {
  return formatDate(dayToUtcMs(day), { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
}

/** A forecast date: to the month when more than 90 days after `today`, else to the day. */
export function formatForecastDay(day: string, today: string): string {
  if (daysBetween(today, day) > DAY_PRECISION_HORIZON_DAYS) {
    return formatDate(dayToUtcMs(day), { month: 'short', year: 'numeric', timeZone: 'UTC' });
  }
  return formatDay(day);
}

/** Size added in a month (pace × `DAYS_PER_MONTH`, the report's month), with a sign when `signed`. */
export function formatPaceMonthly(paceBytesPerDay: number, signed: boolean): string {
  const monthly = paceBytesPerDay * DAYS_PER_MONTH;
  const size = formatStorage(Math.abs(monthly));
  if (!signed || monthly === 0) return size;
  return `${monthly > 0 ? '+' : '-'}${size}`;
}

/** Space in use, `total − free`, floored at zero (a report can carry free a little above total). */
function inUse(totalBytes: number, freeBytes: number): number {
  return Math.max(0, totalBytes - freeBytes);
}

/** Space in use and capacity now: `current` when present, else the latest recorded point. */
// `asOf` is null for `current`, else the recorded point's own day: a stale
// volume shows its last known values and their date (spec §8).
export function volumeNow(
  volume: DeviceVolumeHistory,
): { inUseBytes: number; capacityBytes: number; asOf: string | null } | null {
  if (volume.current) {
    return {
      inUseBytes: inUse(volume.current.totalBytes, volume.current.freeBytes),
      capacityBytes: volume.current.totalBytes,
      asOf: null,
    };
  }
  for (let i = volume.series.length - 1; i >= 0; i--) {
    const point = volume.series[i];
    if (!point.estimated && point.totalBytes !== null) {
      return { inUseBytes: inUse(point.totalBytes, point.freeBytes), capacityBytes: point.totalBytes, asOf: point.day };
    }
  }
  return null;
}

/** At most this many x-axis ticks, so a long span stays readable. */
export const MAX_TIME_TICKS = 8;
/** Beyond this span the x-axis ticks sit on month starts and name the month and year. */
const DAY_TICKS_MAX_SPAN_DAYS = 120;

export type TimeTickUnit = 'day' | 'month';

/**
 * X-axis ticks for a chart spanning `startMs`..`endMs` (UTC midnights): one
 * tick every N days for short spans, else on every Nth month start. Ticks are
 * ascending, inside the span, at most `MAX_TIME_TICKS`, and their labels
 * (`formatTimeTick`) never repeat.
 */
export function timeAxisTicks(startMs: number, endMs: number): { unit: TimeTickUnit; ticks: number[] } {
  const spanDays = Math.round((endMs - startMs) / DAY_MS);
  if (spanDays <= DAY_TICKS_MAX_SPAN_DAYS) {
    const step = Math.max(1, Math.ceil((spanDays + 1) / MAX_TIME_TICKS));
    const ticks: number[] = [];
    for (let t = startMs; t <= endMs; t += step * DAY_MS) ticks.push(t);
    return { unit: 'day', ticks };
  }
  const start = new Date(startMs);
  let year = start.getUTCFullYear();
  let month = start.getUTCMonth();
  if (start.getUTCDate() !== 1 || start.getUTCHours() !== 0) month += 1;
  const monthStarts: number[] = [];
  for (let t = Date.UTC(year, month, 1); t <= endMs; t = Date.UTC(year, ++month, 1)) monthStarts.push(t);
  const step = Math.max(1, Math.ceil(monthStarts.length / MAX_TIME_TICKS));
  return { unit: 'month', ticks: monthStarts.filter((_, i) => i % step === 0) };
}

/** "Sep 5" for day ticks, "Sep 2026" for month ticks, in the user's locale. */
export function formatTimeTick(ms: number, unit: TimeTickUnit): string {
  return unit === 'day'
    ? formatDate(ms, { month: 'short', day: 'numeric', timeZone: 'UTC' })
    : formatDate(ms, { month: 'short', year: 'numeric', timeZone: 'UTC' });
}

/** The y-axis width the card has always used; wider only when a label needs it. */
const Y_AXIS_MIN_WIDTH = 70;
/** About one digit, comma or letter at the axis' 12 px font. */
const Y_AXIS_CHAR_PX = 7.5;
/** Tick mark plus the gap before the label. */
const Y_AXIS_TICK_PX = 14;

/**
 * Y-axis width that fits its longest label ("1,000 GB"). The auto domain can
 * round the top tick up past the largest value, so this sizes for 1.5× it.
 */
export function yAxisWidth(maxGb: number): number {
  const top = Math.ceil(Math.max(0, maxGb) * 1.5);
  const label = `${top.toLocaleString('en-US')} GB`;
  return Math.max(Y_AXIS_MIN_WIDTH, Math.ceil(label.length * Y_AXIS_CHAR_PX + Y_AXIS_TICK_PX));
}

export type ChartRow = { x: number; usedGb?: number; capacityGb?: number; estimatedGb?: number; projectionGb?: number };

function toGb(bytes: number): number {
  return Math.round((bytes / GIB) * 100) / 100;
}

/**
 * One row per series point (x = UTC midnight in ms), then the two projection
 * rows. Estimated points assume today's capacity (§10.1) and carry no
 * capacity value; recorded points carry their own, so a resize shows.
 */
export function buildChartRows(volume: DeviceVolumeHistory, today: string): ChartRow[] {
  const capacityNow = volumeNow(volume)?.capacityBytes ?? null;
  const rows: ChartRow[] = volume.series.map((point) => {
    const row: ChartRow = { x: dayToUtcMs(point.day) };
    if (point.estimated) {
      if (capacityNow !== null) row.estimatedGb = toGb(inUse(capacityNow, point.freeBytes));
    } else if (point.totalBytes !== null) {
      row.usedGb = toGb(inUse(point.totalBytes, point.freeBytes));
      row.capacityGb = toGb(point.totalBytes);
    }
    return row;
  });
  const projection = projectionSegment(volume, today);
  if (projection) {
    rows.push({ x: dayToUtcMs(projection.start.day), projectionGb: toGb(projection.start.bytes) });
    rows.push({ x: dayToUtcMs(projection.end.day), projectionGb: toGb(projection.end.bytes) });
  }
  return rows;
}

/**
 * The dashed continuation, drawn only for a growing volume with a projected
 * date after today. It stops at capacity, or one year out (§10.1).
 */
export function projectionSegment(
  volume: DeviceVolumeHistory,
  today: string,
): { start: { day: string; bytes: number }; end: { day: string; bytes: number } } | null {
  const forecast = volume.forecast;
  if (forecast?.state !== 'growing') return null;
  const pace = forecast.paceBytesPerDay;
  if (pace === null || pace <= 0) return null;
  if (forecast.projectedFullOn === null || forecast.projectedFullOn <= today) return null;
  const now = volumeNow(volume);
  if (!now) return null;
  const start = { day: today, bytes: now.inUseBytes };
  const horizon = addDays(today, PROJECTION_HORIZON_DAYS);
  if (forecast.projectedFullOn <= horizon) {
    return { start, end: { day: forecast.projectedFullOn, bytes: now.capacityBytes } };
  }
  return { start, end: { day: horizon, bytes: now.inUseBytes + pace * PROJECTION_HORIZON_DAYS } };
}

export type ForecastSentenceKind =
  | 'growing'
  | 'growingRange'
  | 'growingEarliest'
  | 'fullNow'
  | 'variable'
  | 'variableEarliest'
  | 'stable'
  | 'stableNoChange'
  | 'stale'
  | 'insufficientDays'
  | 'insufficientWeeks'
  | 'sharesCapacity'
  | 'sharesCapacityUnknown';

export type ForecastSentence = { kind: ForecastSentenceKind; values: Record<string, string | number> };

/**
 * Which sentence a volume's forecast line gets, with its display values.
 * A forecast without a date says why; no date is ever derived from a pace here.
 */
export function forecastSentence(
  volume: DeviceVolumeHistory,
  all: readonly DeviceVolumeHistory[],
  today: string,
): ForecastSentence {
  const forecast = volume.forecast;
  if (forecast === null) {
    const carrier = all.find((v) => v.volumeId === volume.sharesCapacityWith);
    return carrier
      ? { kind: 'sharesCapacity', values: { mountPoint: carrier.mountPoint } }
      : { kind: 'sharesCapacityUnknown', values: {} };
  }

  const variable = (): ForecastSentence =>
    forecast.earliestFullOn
      ? { kind: 'variableEarliest', values: { earliest: formatForecastDay(forecast.earliestFullOn, today) } }
      : { kind: 'variable', values: {} };

  switch (forecast.state) {
    case 'growing': {
      const { projectedFullOn, earliestFullOn, latestFullOn, paceBytesPerDay } = forecast;
      // C3 sets both for `growing`; without them there is no date to give.
      if (projectedFullOn === null || paceBytesPerDay === null) return variable();
      const pace = formatPaceMonthly(paceBytesPerDay, false);
      if (projectedFullOn <= today) return { kind: 'fullNow', values: { pace } };
      const date = formatForecastDay(projectedFullOn, today);
      if (earliestFullOn && latestFullOn && daysBetween(earliestFullOn, latestFullOn) >= MIN_RANGE_DAYS) {
        return {
          kind: 'growingRange',
          values: {
            pace,
            date,
            earliest: formatForecastDay(earliestFullOn, today),
            latest: formatForecastDay(latestFullOn, today),
          },
        };
      }
      if (latestFullOn === null && earliestFullOn && earliestFullOn !== projectedFullOn) {
        return { kind: 'growingEarliest', values: { pace, date, earliest: formatForecastDay(earliestFullOn, today) } };
      }
      return { kind: 'growing', values: { pace, date } };
    }
    case 'variable':
      return variable();
    case 'stable': {
      const pace = forecast.paceBytesPerDay;
      if (pace === null || Math.abs(pace * DAYS_PER_MONTH) < NO_CHANGE_MONTHLY_BYTES) return { kind: 'stableNoChange', values: {} };
      return { kind: 'stable', values: { pace: formatPaceMonthly(pace, true) } };
    }
    case 'stale':
      return { kind: 'stale', values: { date: formatDay(volume.lastRecordedOn) } };
    case 'insufficient_history': {
      const wait = Math.max(1, forecast.daysUntilTrend ?? DEFAULT_DAYS_UNTIL_TREND);
      const since = formatDay(volume.firstRecordedOn);
      return wait <= MAX_WAIT_IN_DAYS
        ? { kind: 'insufficientDays', values: { since, count: wait } }
        : { kind: 'insufficientWeeks', values: { since, count: Math.round(wait / 7) } };
    }
  }
}
