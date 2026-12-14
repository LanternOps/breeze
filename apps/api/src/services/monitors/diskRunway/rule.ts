/**
 * The `disk_runway` status rule (disk space over time, #13090, contract C7).
 *
 * Pure: one stored forecast row (the C4 columns on `device_volumes`), the
 * monitor's `withinDays`, and the UTC day the nightly scan ran for (`today`,
 * handed down by the forecast hook, never the wall clock). In this order:
 *
 *   - no usable stored forecast (state cleared, no computed day, or computed
 *     more than `DISK_RUNWAY_MAX_FORECAST_AGE_DAYS` before `today`) → `null`:
 *     the caller retires the volume's alert and reports no subject;
 *   - any state other than `growing` → `recovered`;
 *   - growing with no projected date → `unknown` (a missing date holds; it
 *     never reads as recovered);
 *   - projected more than `withinDays + 7` days out → `recovered`;
 *   - built on estimated history → `unknown` (never fires, never recovers
 *     inside the window);
 *   - projected within `withinDays` → `breaching` (a date on or before the
 *     day counted from also breaches: the volume is full and still growing);
 *   - otherwise (between N + 1 and N + 7) → `unknown`.
 *
 * Days are counted from `today`, or from the forecast's own day when that is
 * later (a retried job for an earlier day must not count a newer forecast
 * from a day it was not computed for). A forecast a failed night left behind
 * (1 to 7 days old) is evaluated as stored, so one failed night never retires
 * an open alert.
 *
 * Throws on a day that is not a calendar day or a state it does not know: the
 * caller fails that device loudly and opens or closes nothing for it.
 */
import type { VolumeForecastState } from '@breeze/shared';
import type { SubjectStatus } from '../../alertConditions/types';
import { daysBetween } from '../../volumeForecast';

/** A volume recovers once its projection is more than `withinDays` + this many days out. */
export const DISK_RUNWAY_RESOLVE_MARGIN_DAYS = 7;
/** A stored forecast older than this many days (a volume no night has recomputed) counts as none. */
export const DISK_RUNWAY_MAX_FORECAST_AGE_DAYS = 7;

const KNOWN_STATES: ReadonlySet<string> = new Set<VolumeForecastState>([
  'insufficient_history', 'stale', 'growing', 'variable', 'stable',
]);

export interface DiskRunwayForecastRow {
  forecastState: VolumeForecastState | null;
  /** YYYY-MM-DD */
  projectedFullOn: string | null;
  /** YYYY-MM-DD, the day the stored forecast was computed for */
  forecastComputedFor: string | null;
  forecastUsesEstimated: boolean | null;
}

export interface DiskRunwayVerdict {
  status: SubjectStatus;
  /** Whole days from the counted day to the projected full date; null when there is no projection. */
  daysUntilFull: number | null;
}

/** `true` when the row holds a stored forecast that is current enough to evaluate on `today`. */
export function hasUsableDiskRunwayForecast(row: DiskRunwayForecastRow, today: string): boolean {
  if (row.forecastState === null || row.forecastComputedFor === null) return false;
  return daysBetween(row.forecastComputedFor, today) <= DISK_RUNWAY_MAX_FORECAST_AGE_DAYS;
}

export function diskRunwayStatus(row: DiskRunwayForecastRow, withinDays: number, today: string): DiskRunwayVerdict | null {
  if (row.forecastState !== null && !KNOWN_STATES.has(row.forecastState)) {
    throw new TypeError(`disk runway: unknown forecast state ${JSON.stringify(row.forecastState)}`);
  }
  if (!hasUsableDiskRunwayForecast(row, today)) return null;
  if (row.forecastState !== 'growing') return { status: 'recovered', daysUntilFull: null };
  if (row.projectedFullOn === null) return { status: 'unknown', daysUntilFull: null };

  const computedFor = row.forecastComputedFor!;
  const countedFrom = daysBetween(today, computedFor) > 0 ? computedFor : today;
  const daysUntilFull = daysBetween(countedFrom, row.projectedFullOn);

  if (daysUntilFull > withinDays + DISK_RUNWAY_RESOLVE_MARGIN_DAYS) return { status: 'recovered', daysUntilFull };
  if (row.forecastUsesEstimated !== false) return { status: 'unknown', daysUntilFull };
  if (daysUntilFull <= withinDays) return { status: 'breaching', daysUntilFull };
  return { status: 'unknown', daysUntilFull };
}

/** "in 21 days", "in 1 day", or "today" for a projection on or before the counted day. */
export function fillsInPhrase(daysUntilFull: number): string {
  if (daysUntilFull <= 0) return 'today';
  return daysUntilFull === 1 ? 'in 1 day' : `in ${daysUntilFull} days`;
}
