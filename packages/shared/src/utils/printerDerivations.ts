// Pure derivations over printer supply and page-count history, shared by the
// API read routes and the web UI. Dates are UTC `YYYY-MM-DD` strings. Browser-safe.

export const PRINTER_THRESHOLDS = {
  lowPercent: 20,
  criticalPercent: 10,
  soonDays: 14,
  urgentDays: 7,
  replacementRisePoints: 15,
  estimateWindowDays: 30,
  estimateMinSpanDays: 7,
  estimateMinPoints: 3,
  estimateMinFallPoints: 2,
  estimateCapDays: 180,
  maxPagesPerDay: 200_000,
  retiredAfterHours: 24,
  baselineLookbackDays: 35,
  /** Most supply slots kept (and read) per enrollment: a responder can invent new supply instances every poll. */
  maxSupplySlots: 64,
  /** A slot not observed for this long may be evicted to admit a new instance once the enrollment is at the cap. */
  slotEvictAfterDays: 30,
} as const;

const DAY_MS = 86_400_000;

function dayNumber(date: string): number {
  return Math.round(Date.parse(`${date}T00:00:00Z`) / DAY_MS);
}

function daysBetween(from: string, to: string): number {
  return dayNumber(to) - dayNumber(from);
}

const byDate = <T extends { date: string }>(a: T, b: T) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0);

export type DailyPercentPoint = { date: string; percent: number | null };

type NumericPoint = { date: string; percent: number };

function numericPoints(points: readonly DailyPercentPoint[]): NumericPoint[] {
  return points
    .filter((pt): pt is NumericPoint => pt.percent !== null)
    .sort(byDate);
}

/** Dates whose level is at least 15 points above the previous numeric reading. */
export function detectReplacements(points: readonly DailyPercentPoint[]): string[] {
  const numeric = numericPoints(points);
  const dates: string[] = [];
  for (let i = 1; i < numeric.length; i++) {
    if (numeric[i]!.percent - numeric[i - 1]!.percent >= PRINTER_THRESHOLDS.replacementRisePoints) {
      dates.push(numeric[i]!.date);
    }
  }
  return dates;
}

export type RunOutEstimate = { days: number; capped: boolean; fromPercent: number; toPercent: number; spanDays: number };

/** What an estimate needs of a supply's numeric readings since its last replacement. */
export type RunOutRun = { points: number; firstOn: string; firstPercent: number; lastOn: string; lastPercent: number };

/** Linear run-out estimate over one run of readings without a replacement; null when it is too thin. */
export function estimateRunOutOfRun(run: RunOutRun): RunOutEstimate | null {
  if (run.points < PRINTER_THRESHOLDS.estimateMinPoints) return null;
  const spanDays = daysBetween(run.firstOn, run.lastOn);
  const fall = run.firstPercent - run.lastPercent;
  if (spanDays < PRINTER_THRESHOLDS.estimateMinSpanDays) return null;
  if (fall < PRINTER_THRESHOLDS.estimateMinFallPoints) return null;

  // last / (fall / spanDays), multiplied out first to keep float error off the floor().
  const days = Math.floor((run.lastPercent * spanDays) / fall);
  const capped = days > PRINTER_THRESHOLDS.estimateCapDays;
  return {
    days: capped ? PRINTER_THRESHOLDS.estimateCapDays : days,
    capped,
    fromPercent: run.firstPercent,
    toPercent: run.lastPercent,
    spanDays,
  };
}

/** Linear run-out estimate from the last replacement onward; null when the history is too thin. */
export function estimateRunOut(points: readonly DailyPercentPoint[]): RunOutEstimate | null {
  const numeric = numericPoints(points);
  const replacements = detectReplacements(numeric);
  const since = replacements[replacements.length - 1];
  const kept = since === undefined ? numeric : numeric.filter((pt) => pt.date >= since);
  const first = kept[0];
  const last = kept[kept.length - 1];
  if (!first || !last) return null;
  return estimateRunOutOfRun({
    points: kept.length, firstOn: first.date, firstPercent: first.percent, lastOn: last.date, lastPercent: last.percent,
  });
}

export type DailyCountRow = { date: string; lifeCount: number | null; serialNumber: string | null };
export type PageSeries = { serialNumber: string | null; points: Array<{ date: string; lifeCount: number }> };

function toSeries(serialNumber: string | null, rows: ReadonlyArray<{ date: string; lifeCount: number }>): PageSeries {
  const maxByDate = new Map<string, number>();
  for (const r of rows) {
    const prev = maxByDate.get(r.date);
    if (prev === undefined || r.lifeCount > prev) maxByDate.set(r.date, r.lifeCount);
  }
  const points = [...maxByDate].map(([date, lifeCount]) => ({ date, lifeCount })).sort(byDate);
  return { serialNumber, points };
}

/**
 * Groups daily counter rows into one series per physical printer. One serial
 * (or none) pools every row; two or more split by serial, with serial-less
 * rows kept in their own series.
 */
export function buildPageSeries(rows: readonly DailyCountRow[]): PageSeries[] {
  const counted = rows.filter((r): r is DailyCountRow & { lifeCount: number } => r.lifeCount !== null);
  if (counted.length === 0) return [];
  const serials = [...new Set(counted.map((r) => r.serialNumber).filter((s): s is string => s !== null))];
  if (serials.length <= 1) return [toSeries(serials[0] ?? null, counted)];

  const groups = new Map<string | null, Array<{ date: string; lifeCount: number }>>();
  for (const r of counted) {
    const list = groups.get(r.serialNumber) ?? [];
    list.push(r);
    groups.set(r.serialNumber, list);
  }
  return [...groups].map(([serial, list]) => toSeries(serial, list));
}

export type PageBreak = { kind: 'reset' | 'implausible_jump'; on: string };
export type PagesResult = {
  pages: number;
  startCount: number | null;
  endCount: number | null;
  daysCovered: number;
  /** Elapsed days from the baseline reading to the last reading in the window: the divisor for a pages-per-day rate. */
  spanDays: number;
  partial: boolean;
  firstReadingOn: string | null;
  breaks: PageBreak[];
};

/** Pages printed in `[from, to]`, differencing the lifetime counter and tolerating resets and glitches. */
export function pagesInWindow(series: PageSeries, from: string, to: string): PagesResult {
  const points = [...series.points].sort(byDate);
  const firstReadingOn = points[0]?.date ?? null;
  const inWindow = points.filter((pt) => pt.date >= from && pt.date <= to);
  const empty: PagesResult = {
    pages: 0, startCount: null, endCount: null, daysCovered: 0, spanDays: 0, partial: true, firstReadingOn, breaks: [],
  };
  if (inWindow.length === 0) return empty;

  const before = points.filter((pt) => pt.date < from);
  const priorBaseline = before[before.length - 1];
  const baseline = priorBaseline ?? inWindow[0]!;
  const partial = priorBaseline === undefined && baseline.date > from;
  const walk = priorBaseline === undefined ? inWindow.slice(1) : inWindow;

  let pages = 0;
  const breaks: PageBreak[] = [];
  let prev = baseline;
  for (const pt of walk) {
    const elapsed = Math.max(1, daysBetween(prev.date, pt.date));
    const cap = PRINTER_THRESHOLDS.maxPagesPerDay * elapsed;
    const diff = pt.lifeCount - prev.lifeCount;
    if (diff >= 0) {
      if (diff <= cap) pages += diff;
      else breaks.push({ kind: 'implausible_jump', on: pt.date });
    } else if (pt.lifeCount <= cap) {
      pages += pt.lifeCount;
      breaks.push({ kind: 'reset', on: pt.date });
    } else {
      breaks.push({ kind: 'implausible_jump', on: pt.date });
    }
    prev = pt;
  }

  const last = inWindow[inWindow.length - 1]!;
  return {
    pages,
    startCount: baseline.lifeCount,
    endCount: last.lifeCount,
    daysCovered: inWindow.length,
    spanDays: daysBetween(baseline.date, last.date),
    partial,
    firstReadingOn,
    breaks,
  };
}

export type PrinterState = 'not_monitored' | 'not_reporting' | 'no_supply_data' | 'critical' | 'low' | 'ok';

export function derivePrinterState(input: {
  hasEnrollment: boolean;
  hasPrinterData: boolean;
  collectionStatus: string | null;
  supplies: ReadonlyArray<{ percent: number | null; runsOutInDays: number | null }>;
  errors: readonly string[];
}): { state: PrinterState; reason: string | null } {
  const T = PRINTER_THRESHOLDS;
  if (!input.hasEnrollment) return { state: 'not_monitored', reason: null };
  if (input.collectionStatus === 'paused') {
    return input.hasPrinterData
      ? { state: 'not_reporting', reason: 'paused' }
      : { state: 'not_monitored', reason: 'paused' };
  }
  if (input.collectionStatus !== 'ok') {
    return { state: 'not_reporting', reason: input.collectionStatus };
  }
  if (input.supplies.length === 0) return { state: 'no_supply_data', reason: null };

  const anySupply = (test: (s: { percent: number | null; runsOutInDays: number | null }) => boolean) =>
    input.supplies.some(test);
  if (
    anySupply((s) => (s.percent !== null && s.percent <= T.criticalPercent)
      || (s.runsOutInDays !== null && s.runsOutInDays <= T.urgentDays))
    || input.errors.includes('noToner')
  ) return { state: 'critical', reason: null };
  if (
    anySupply((s) => (s.percent !== null && s.percent <= T.lowPercent)
      || (s.runsOutInDays !== null && s.runsOutInDays <= T.soonDays))
    || input.errors.includes('lowToner')
  ) return { state: 'low', reason: null };
  return { state: 'ok', reason: null };
}

/** True when the supply was last observed more than 24 hours before its printer. */
export function isRetiredSupply(supplyObservedAt: string | Date, printerObservedAt: string | Date): boolean {
  const supply = new Date(supplyObservedAt).getTime();
  const printer = new Date(printerObservedAt).getTime();
  return printer - supply > PRINTER_THRESHOLDS.retiredAfterHours * 3_600_000;
}
