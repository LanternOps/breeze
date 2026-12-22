/**
 * Disk space over time (#13090): the volume forecast (spec §8).
 *
 * Pure. Daily space in use goes in; a `VolumeForecast` comes out. The read
 * route (`GET /devices/:id/disks/history`) and the nightly stored-forecast job
 * both call `forecastVolume`, so the device page and every list, alert and
 * report built on the stored forecast agree.
 *
 * Method (§8.1): the pace is the median week-over-week change in space in
 * use, over completed UTC days in the last 90; the 25th and 75th percentiles
 * of the same changes give the slow and fast paces. A one-off step (a cleanup,
 * a large copy) touches only the handful of weekly changes that straddle it,
 * so the median ignores it, and the seven-day lag absorbs a weekly rhythm.
 *
 * Plan calls beyond the spec's text (each reversible, see the W02a plan):
 *   P1 a range crossing zero is `variable` only when the median stands out
 *      from the spread, otherwise `stable` (pure daily noise always crosses);
 *   P2 a would-be `growing` volume whose recent weekly changes have a median
 *      at or below zero is `variable` (growth that has stopped);
 *   P3 `stale` is checked before `insufficient_history`;
 *   P4 `needBytes*` use the pace floored at zero;
 *   P5 `latestFullOn` is null when the slow pace never fills, or fills beyond
 *      `MAX_HORIZON_DAYS`.
 *
 * Days are `YYYY-MM-DD` strings and all day arithmetic goes through
 * `Date.UTC`: no local-time `Date` method is used anywhere, so the host's
 * time zone cannot move a day. Every numeric output is finite or null
 * (`JSON.stringify(Infinity)` is `null`, which would silently ship a null
 * date or pace).
 */
import type { VolumeForecast } from '@breeze/shared';

export const FORECAST_LOOKBACK_DAYS = 90;
export const WEEK_LAG_DAYS = 7;
export const LAG_TOLERANCE_DAYS = 2;
export const MIN_WEEKLY_DIFFS = 14;
export const STALE_AFTER_DAYS = 7;
export const MAX_HORIZON_DAYS = 1095;
export const RECENT_WINDOW_DAYS = 28;
export const RECENT_MIN_DIFFS = 7;
export const TREND_SIGNAL_RATIO = 0.25;

export interface ForecastPoint { day: string; inUseBytes: number; estimated: boolean }
/**
 * `points` should be completed days in ascending order (the contract's wording,
 * below). The functions here do not rely on it: they sort, keep the first point
 * of a duplicated day, and ignore today, future days and days outside the lookback.
 */
export interface ForecastInput {
  points: ForecastPoint[];        // completed UTC days only, ascending
  totalBytes: number;             // current
  freeBytes: number;              // current
  today: string;                  // YYYY-MM-DD, UTC
}

const MS_PER_DAY = 86_400_000;
const DAY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** Milliseconds at UTC midnight of `day`; throws on anything that is not a real calendar day. */
function dayToUtcMs(day: string): number {
  const m = DAY_RE.exec(day);
  if (!m) throw new RangeError(`not a YYYY-MM-DD day: ${JSON.stringify(day)}`);
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  const ms = Date.UTC(y, mo - 1, d);
  // Date.UTC rolls 2026-02-30 over to 2026-03-02; a real day survives the round trip.
  if (utcMsToDay(ms) !== day) throw new RangeError(`not a calendar day: ${day}`);
  return ms;
}

function utcMsToDay(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

/** `day` plus `n` whole UTC days. */
export function addDays(day: string, n: number): string {
  return utcMsToDay(dayToUtcMs(day) + Math.trunc(n) * MS_PER_DAY);
}

/** `to − from`, in whole UTC days. */
export function daysBetween(from: string, to: string): number {
  return Math.round((dayToUtcMs(to) - dayToUtcMs(from)) / MS_PER_DAY);
}

/** Linear interpolation between closest ranks (Hyndman–Fan type 7, the spreadsheet default). */
export function quantile(sortedAsc: readonly number[], q: number): number {
  if (sortedAsc.length === 0) throw new RangeError('quantile of an empty array');
  if (!(q >= 0 && q <= 1)) throw new RangeError(`quantile q out of [0, 1]: ${q}`);
  const h = (sortedAsc.length - 1) * q;
  const lo = Math.floor(h);
  const hi = Math.min(lo + 1, sortedAsc.length - 1);
  return sortedAsc[lo]! + (h - lo) * (sortedAsc[hi]! - sortedAsc[lo]!);
}

/**
 * Completed days within the lookback (`[today − 90, today − 1]`), ascending,
 * first occurrence per day. Input may hold older, today's or future points.
 */
function windowPoints(points: readonly ForecastPoint[], today: string): ForecastPoint[] {
  const seen = new Set<string>();
  const out: ForecastPoint[] = [];
  for (const p of points) {
    const age = daysBetween(p.day, today);
    if (age < 1 || age > FORECAST_LOOKBACK_DAYS || seen.has(p.day)) continue;
    seen.add(p.day);
    out.push(p);
  }
  // Stable sort: equal days cannot occur after the de-duplication above.
  return out.sort((a, b) => (a.day < b.day ? -1 : a.day > b.day ? 1 : 0));
}

/**
 * Lags tried for each day, in preference order: the exact week, then the
 * closer of the neighbours (on a tie the shorter gap), then the outer ones.
 */
const LAG_ORDER: readonly number[] = (() => {
  const lags: number[] = [WEEK_LAG_DAYS];
  for (let d = 1; d <= LAG_TOLERANCE_DAYS; d++) lags.push(WEEK_LAG_DAYS - d, WEEK_LAG_DAYS + d);
  return lags;
})();

/**
 * Week-over-week change in space in use, in bytes per day, for each completed
 * day in the lookback that has a partner `WEEK_LAG_DAYS ± LAG_TOLERANCE_DAYS`
 * days earlier (also inside the lookback). The divisor is the real gap.
 */
export function weeklyRates(points: readonly ForecastPoint[], today: string): Array<{ day: string; rate: number }> {
  const w = windowPoints(points, today);
  const byDay = new Map(w.map((p) => [p.day, p]));
  const out: Array<{ day: string; rate: number }> = [];
  for (const p of w) {
    for (const g of LAG_ORDER) {
      const q = byDay.get(addDays(p.day, -g));
      if (q) {
        out.push({ day: p.day, rate: (p.inUseBytes - q.inUseBytes) / g });
        break;
      }
    }
  }
  return out;
}

function emptyForecast(state: VolumeForecast['state'], basisDays: number, usesEstimatedHistory: boolean): VolumeForecast {
  return {
    state,
    paceBytesPerDay: null,
    projectedFullOn: null,
    earliestFullOn: null,
    latestFullOn: null,
    basisDays,
    usesEstimatedHistory,
    needBytes1y: null,
    needBytes3y: null,
    daysUntilTrend: null,
  };
}

export function forecastVolume(input: ForecastInput): VolumeForecast {
  const { today } = input;
  // Completed days of any age; today's (partial) day and future days never count.
  const done = input.points
    .filter((p) => daysBetween(p.day, today) >= 1)
    .sort((a, b) => (a.day < b.day ? -1 : a.day > b.day ? 1 : 0));
  const w = windowPoints(input.points, today);
  const est = w.some((p) => p.estimated);

  // Rounding can report free space a little below zero on a full volume. The
  // clamp keeps the dates at today, never in the past; in-use (and so need)
  // follows the plan's `max(0, total − free)` on the raw figure.
  const free = Math.max(0, input.freeBytes);
  const inUse = Math.max(0, input.totalBytes - input.freeBytes);

  if (done.length === 0) {
    return {
      ...emptyForecast('insufficient_history', 0, false),
      daysUntilTrend: MIN_WEEKLY_DIFFS + WEEK_LAG_DAYS - LAG_TOLERANCE_DAYS,
    };
  }

  // P3: a volume that has gone quiet is stale even if it never had enough history.
  if (daysBetween(done[done.length - 1]!.day, today) > STALE_AFTER_DAYS) {
    return emptyForecast('stale', w.length, est);
  }

  const rates = weeklyRates(input.points, today);
  if (rates.length < MIN_WEEKLY_DIFFS) {
    const span = w.length > 0 ? daysBetween(w[0]!.day, w[w.length - 1]!.day) : 0;
    const remaining = rates.length > 0
      ? MIN_WEEKLY_DIFFS - rates.length
      : MIN_WEEKLY_DIFFS - 1 + (WEEK_LAG_DAYS - LAG_TOLERANCE_DAYS) - span;
    return { ...emptyForecast('insufficient_history', w.length, est), daysUntilTrend: Math.max(1, remaining) };
  }

  const sorted = rates.map((r) => r.rate).sort((a, b) => a - b);
  const med = quantile(sorted, 0.5);
  const p25 = quantile(sorted, 0.25);
  const p75 = quantile(sorted, 0.75);

  const daysAt = (pace: number): number => (pace > 0 ? free / pace : Infinity);
  const dateAt = (d: number): string | null => (d <= MAX_HORIZON_DAYS ? addDays(today, Math.floor(d)) : null);

  const pace = Math.max(med, 0); // P4
  const result: VolumeForecast = {
    ...emptyForecast('stable', w.length, est),
    paceBytesPerDay: med,
    needBytes1y: Math.round(inUse + pace * 365),
    needBytes3y: Math.round(inUse + pace * 1095),
  };

  const crosses = p25 < 0 && p75 > 0;
  if (!crosses && med > 0 && daysAt(med) <= MAX_HORIZON_DAYS) {
    const recent = rates
      .filter((r) => daysBetween(r.day, today) <= RECENT_WINDOW_DAYS)
      .map((r) => r.rate)
      .sort((a, b) => a - b);
    if (recent.length >= RECENT_MIN_DIFFS && quantile(recent, 0.5) <= 0) {
      // P2: growth that has stopped keeps only the fast-pace date.
      return { ...result, state: 'variable', earliestFullOn: dateAt(daysAt(p75)) };
    }
    return {
      ...result,
      state: 'growing',
      projectedFullOn: dateAt(daysAt(med)),
      earliestFullOn: dateAt(daysAt(p75)),
      latestFullOn: dateAt(daysAt(p25)), // P5: null when p25 ≤ 0 or beyond the horizon
    };
  }
  if (crosses && med > TREND_SIGNAL_RATIO * (p75 - p25)) {
    // P1: the median stands out from the spread.
    return { ...result, state: 'variable', earliestFullOn: dateAt(daysAt(p75)) };
  }
  return result;
}
