/**
 * Pure cron-expression evaluation (5-field, zone-aware). Extracted from
 * automationRuntime.ts (#4141) so schedule-driven workers (discoveryWorker,
 * networkBaselineWorker via discovery, sensitiveDataJobs) can evaluate cron
 * windows without pulling in the automation runtime's import graph
 * (heavy, and it was what pinned them to socket-owner placement in the worker
 * registry). It imports nothing but `@breeze/shared`, which imports nothing of
 * the API, and reads an expression with the parser of the shared next
 * occurrence, so a list and the scheduler agree (cronDue.sharedReader.test.ts).
 */
import { CRON_FIELD_RANGES, fiveCronFields, readCronItem } from '@breeze/shared';

/**
 * Whether a field has the value, read by its leading numbers alone. The
 * scheduler uses it for a list item that the shared parser refuses (`20-24` in
 * the hours): the values it has still count.
 */
export function matchesCronField(
  field: string,
  value: number,
  min: number,
  max: number,
): boolean {
  const normalized = field.trim();

  if (normalized === '*') {
    return true;
  }

  const values = normalized.split(',');
  for (const segment of values) {
    const valueMatch = segment.trim();
    if (!valueMatch) continue;

    const stepParts = valueMatch.split('/');
    const base = stepParts[0] ?? '';
    const step = stepParts[1] ? Number.parseInt(stepParts[1], 10) : null;

    let rangeStart = min;
    let rangeEnd = max;

    if (base !== '*') {
      if (base.includes('-')) {
        const [startRaw, endRaw] = base.split('-');
        const parsedStart = Number.parseInt(startRaw ?? '', 10);
        const parsedEnd = Number.parseInt(endRaw ?? '', 10);
        if (Number.isNaN(parsedStart) || Number.isNaN(parsedEnd)) {
          continue;
        }
        rangeStart = parsedStart;
        rangeEnd = parsedEnd;
      } else {
        const parsedSingle = Number.parseInt(base, 10);
        if (Number.isNaN(parsedSingle)) {
          continue;
        }
        rangeStart = parsedSingle;
        rangeEnd = parsedSingle;
      }
    }

    if (value < rangeStart || value > rangeEnd) {
      continue;
    }

    if (!step || step <= 0) {
      return true;
    }

    if ((value - rangeStart) % step === 0) {
      return true;
    }
  }

  return false;
}

/**
 * One `Intl.DateTimeFormat` per zone, reused for the process lifetime (#4450).
 *
 * Constructing a formatter resolves and validates the zone against the whole
 * IANA database, which costs far more than formatting with it — and the fixed
 * 5-minute AI sweep tick asks `isCronDue` about EVERY candidate minute of a
 * 24 h lookback, per schedule (`services/aiAgents/sweepOccurrence.ts` walks
 * back one minute at a time). That is up to 1441 constructions per schedule
 * per tick, all for the same (zone, options) pair, so it grows with the
 * schedule count for no benefit. The options below depend on NOTHING but the
 * zone, and a formatter is immutable once built, so the zone is a complete
 * cache key.
 *
 * Bounded because the zone reaches here straight from a DB column: a row
 * carrying garbage must not be able to grow this without limit. Only
 * successfully constructed formatters are ever stored (an invalid zone throws
 * out of the constructor, exactly as before, and is retried rather than
 * remembered), and at the limit the map is dropped wholesale and rebuilt —
 * cheaper to reason about than an eviction order, and the pathological case it
 * protects against is one that degrades to the pre-memoisation behaviour, not
 * one that breaks.
 */
const FORMATTER_CACHE_LIMIT = 64;
const zonedFormatters = new Map<string, Intl.DateTimeFormat>();

/** Test seam (#4450): drop the memoised zone formatters. */
export function resetCronDueFormatterCache(): void {
  zonedFormatters.clear();
}

function zonedFormatter(timeZone: string): Intl.DateTimeFormat {
  const cached = zonedFormatters.get(timeZone);
  if (cached) return cached;

  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
    hour: 'numeric',
    minute: 'numeric',
    hourCycle: 'h23',
    weekday: 'short',
  });

  if (zonedFormatters.size >= FORMATTER_CACHE_LIMIT) zonedFormatters.clear();
  zonedFormatters.set(timeZone, formatter);
  return formatter;
}

function getZonedDateParts(date: Date, timeZone: string): {
  minute: number;
  hour: number;
  dayOfMonth: number;
  month: number;
  dayOfWeek: number;
} {
  const parts = zonedFormatter(timeZone).formatToParts(date);
  const lookup = new Map(parts.map((part) => [part.type, part.value]));

  const weekday = lookup.get('weekday') ?? 'Sun';
  const weekdayMap: Record<string, number> = {
    Sun: 0,
    Mon: 1,
    Tue: 2,
    Wed: 3,
    Thu: 4,
    Fri: 5,
    Sat: 6,
  };

  return {
    minute: Number.parseInt(lookup.get('minute') ?? '0', 10),
    hour: Number.parseInt(lookup.get('hour') ?? '0', 10),
    dayOfMonth: Number.parseInt(lookup.get('day') ?? '1', 10),
    month: Number.parseInt(lookup.get('month') ?? '1', 10),
    dayOfWeek: weekdayMap[weekday] ?? 0,
  };
}

/** Why a stored schedule cannot be evaluated at any time. */
export type CronScheduleFault = 'unknown_time_zone' | 'invalid_cron';

/** Null for a stored value that is no text, and for an expression without five fields or over the length limit. */
function cronFields(cronExpression: string): string[] | null {
  return typeof cronExpression === 'string' ? fiveCronFields(cronExpression) : null;
}

function isKnownZone(timeZone: string): boolean {
  try {
    zonedFormatter(timeZone);
    return true;
  } catch {
    return false;
  }
}

/** The position of each field, as `readCronItem` counts them. */
const MINUTE = 0;
const HOUR = 1;
const DAY_OF_MONTH = 2;
const MONTH = 3;
const DAY_OF_WEEK = 4;

function fieldHas(fields: readonly string[], field: number, value: number): boolean {
  return fields[field]!.split(',').some((listItem) => {
    const item = readCronItem(listItem, field);
    if (!item) return matchesCronField(listItem, value, ...CRON_FIELD_RANGES[field]!);
    return value >= item.from && value <= item.to && (value - item.from) % item.step === 0;
  });
}

/** `dayOfWeek`: 0 (Sunday) to 6. Sunday is 0 and 7 in an expression. */
function weekdayMatches(fields: readonly string[], dayOfWeek: number): boolean {
  return fieldHas(fields, DAY_OF_WEEK, dayOfWeek) || (dayOfWeek === 0 && fieldHas(fields, DAY_OF_WEEK, 7));
}

/** With a `*` in one day field the other decides; without one, either does. */
function dayMatches(fields: readonly string[], byMonthDay: boolean, byWeekday: boolean): boolean {
  return fields[DAY_OF_MONTH] === '*' || fields[DAY_OF_WEEK] === '*' ? byMonthDay && byWeekday : byMonthDay || byWeekday;
}

/** The most days each month can have. */
const MONTH_DAYS = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

function someInRange(min: number, max: number, matches: (value: number) => boolean): boolean {
  for (let value = min; value <= max; value += 1) if (matches(value)) return true;
  return false;
}

/** Whether the fields match any minute of any year; `isCronDue` decides one minute by the same rules. */
function cronCanMatch(fields: readonly string[]): boolean {
  const months = MONTH_DAYS.flatMap((days, index) => (fieldHas(fields, MONTH, index + 1) ? [days] : []));
  if (
    months.length === 0
    || !someInRange(0, 59, (value) => fieldHas(fields, MINUTE, value))
    || !someInRange(0, 23, (value) => fieldHas(fields, HOUR, value))
  ) return false;
  return dayMatches(
    fields,
    someInRange(1, Math.max(...months), (value) => fieldHas(fields, DAY_OF_MONTH, value)),
    someInRange(0, 6, (value) => weekdayMatches(fields, value)),
  );
}

/**
 * Why this schedule cannot be evaluated, or null when it can. `isCronDue`
 * answers false for both "not due" and "cannot be evaluated"; a caller that
 * must tell them apart (to report the row) asks this first. See
 * `scheduleIsEvaluable` (unevaluableScheduleReport.ts) for a loop over stored
 * schedules.
 */
export function cronScheduleFault(cronExpression: string, timeZone: string): CronScheduleFault | null {
  const fields = cronFields(cronExpression);
  if (!fields || !cronCanMatch(fields)) return 'invalid_cron';
  return isKnownZone(timeZone) ? null : 'unknown_time_zone';
}

/** A schedule that cannot be evaluated is never due (`cronScheduleFault` says why). */
export function isCronDue(cronExpression: string, timeZone: string, date: Date = new Date()): boolean {
  const fields = cronFields(cronExpression);
  if (!fields || !isKnownZone(timeZone)) return false;
  return cronMatches(fields, getZonedDateParts(date, timeZone));
}

type ZonedParts = ReturnType<typeof getZonedDateParts>;

function cronMatches(fields: readonly string[], zoned: ZonedParts): boolean {
  return fieldHas(fields, MINUTE, zoned.minute)
    && fieldHas(fields, HOUR, zoned.hour)
    && fieldHas(fields, MONTH, zoned.month)
    && dayMatches(fields, fieldHas(fields, DAY_OF_MONTH, zoned.dayOfMonth), weekdayMatches(fields, zoned.dayOfWeek));
}

/**
 * Reads the latest minute in `[end - minutes, end]` at which a schedule is due
 * (null when there is none, or the schedule cannot be evaluated). The zoned
 * time of each minute is worked out once per zone, so asking for many
 * schedules costs one string match per minute.
 */
export function createCronLookback(end: Date, minutes: number): (cronExpression: string, timeZone: string) => Date | null {
  const newest = Math.floor(end.getTime() / 60_000);
  const partsByZone = new Map<string, Array<ZonedParts | undefined>>();
  return (cronExpression, timeZone) => {
    const fields = cronFields(cronExpression);
    if (!fields || !isKnownZone(timeZone)) return null;
    const parts = partsByZone.get(timeZone) ?? [];
    partsByZone.set(timeZone, parts);
    for (let back = 0; back <= minutes; back += 1) {
      const minute = new Date((newest - back) * 60_000);
      if (cronMatches(fields, (parts[back] ??= getZonedDateParts(minute, timeZone)))) return minute;
    }
    return null;
  };
}
