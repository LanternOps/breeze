/**
 * The time windows the raw-sample readers use (#14219). Both bounds are always
 * set: an open-ended read visits every partition once the raw tables are
 * partitioned by day.
 */
import type { TimeRange } from '../types';

const DAY_MS = 24 * 60 * 60 * 1000;

/** "Now" reads end one day ahead, so a server clock slightly ahead of this one hides nothing. */
export const CLOCK_SLACK_DAYS = 1;

/** A report that names no start covers this many days. */
const REPORT_DEFAULT_DAYS = 30;

/** Samples no older than `ms`. */
export function lookback(ms: number, now: Date = new Date()): TimeRange {
  return { from: new Date(now.getTime() - ms), to: new Date(now.getTime() + CLOCK_SLACK_DAYS * DAY_MS) };
}

/**
 * The days raw samples are kept: what `jobs/deviceMetricsRetention.ts` resolves
 * from the same variable (`window.test.ts` holds the two together).
 */
export function deviceSampleRetentionDays(): number {
  const days = Number.parseInt(process.env.DEVICE_METRICS_RETENTION_DAYS || '', 10);
  return Math.min(365, Math.max(1, Number.isFinite(days) && days > 0 ? days : 30));
}

/** The days process samples are kept: `jobs/processSampleRetention.ts` reads the same variable. */
function processSampleRetentionDays(): number {
  const days = Number.parseInt(process.env.PROCESS_SAMPLE_RETENTION_DAYS || '', 10);
  return Math.min(14, Math.max(1, Number.isFinite(days) ? days : 7));
}

/** Every raw device sample retention keeps. */
export function deviceSampleWindow(now: Date = new Date()): TimeRange {
  return lookback(deviceSampleRetentionDays() * DAY_MS, now);
}

/** Every process sample retention keeps. */
export function processSampleWindow(now: Date = new Date()): TimeRange {
  return lookback(processSampleRetentionDays() * DAY_MS, now);
}

/** `[from, to]` with both ends included. Samples are written at millisecond precision. */
export function closedRange(from: Date, to: Date): TimeRange {
  return { from, to: new Date(to.getTime() + 1) };
}

/**
 * A report's range, both ends included. A missing start is 30 days before the
 * end, a missing end is now.
 */
export function reportRange(
  start: Date | null | undefined,
  end: Date | null | undefined,
  now: Date = new Date(),
): TimeRange {
  const from = start ?? new Date((end ?? now).getTime() - REPORT_DEFAULT_DAYS * DAY_MS);
  return end ? closedRange(from, end) : { from, to: lookback(0, now).to };
}
