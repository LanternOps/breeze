/**
 * Report schedule occurrence math. Shared between the API's report-schedule
 * worker (which needs the *last* due occurrence to decide whether to enqueue
 * a run) and the web UI (which needs the *next* occurrence to show "Next: ...").
 */

// ─── Occurrence math ─────────────────────────────────────────────────────────
// All comparisons happen in wall-clock space for the report's timezone, encoded
// as a sortable number (YYYYMMDDHHmm). This avoids DST/offset conversions: a
// "daily at 09:00" report is due once the org's local clock passes 09:00,
// whatever UTC instant that is.

export type ScheduleCadence = 'daily' | 'weekly' | 'monthly';

export type ScheduleConfig = {
  /** 24h "HH:MM"; defaults to 09:00 (the builder's default). */
  time?: string;
  /** Weekly: lowercase weekday name; defaults to monday. */
  day?: string;
  /** Monthly: day-of-month "1".."31" (clamped to month length); defaults to 1. */
  date?: string;
};

const DAY_INDEX: Record<string, number> = {
  sunday: 0, monday: 1, tuesday: 2, wednesday: 3, thursday: 4, friday: 5, saturday: 6,
};

const WEEKDAY_SHORT_INDEX: Record<string, number> = {
  Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6,
};

type WallClock = { y: number; m: number; d: number; hh: number; mm: number; weekday: number };

/** Decompose a UTC instant into wall-clock parts for a timezone. */
export function wallClockIn(instant: Date, timeZone: string): WallClock {
  let parts: Intl.DateTimeFormatPart[];
  try {
    parts = new Intl.DateTimeFormat('en-US', {
      timeZone,
      year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
      weekday: 'short',
    }).formatToParts(instant);
  } catch (err) {
    // Not the zone: the instant itself is no date.
    if (timeZone === 'UTC') throw err;
    // Bad/unknown zone string in stored settings — fall back to UTC.
    return wallClockIn(instant, 'UTC');
  }
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? '';
  return {
    y: Number(get('year')),
    m: Number(get('month')),
    d: Number(get('day')),
    hh: Number(get('hour')),
    mm: Number(get('minute')),
    weekday: WEEKDAY_SHORT_INDEX[get('weekday')] ?? 0,
  };
}

const keyOf = (y: number, m: number, d: number, hh: number, mm: number): number =>
  ((y * 100 + m) * 100 + d) * 10000 + hh * 100 + mm;

/** Pure calendar arithmetic (timezone-free): shift a Y/M/D by whole days. */
function shiftDays(y: number, m: number, d: number, days: number): { y: number; m: number; d: number } {
  const t = new Date(Date.UTC(y, m - 1, d + days));
  return { y: t.getUTCFullYear(), m: t.getUTCMonth() + 1, d: t.getUTCDate() };
}

const daysInMonth = (y: number, m: number): number => new Date(Date.UTC(y, m, 0)).getUTCDate();

// A schedule is read from a stored JSON document, so any value can have any
// type. One that cannot be read as what its field holds is the field's default,
// like a text that names no time or day.

function storedNumber(value: unknown): number {
  try {
    return Number(value);
  } catch {
    return Number.NaN; // an object with no primitive form
  }
}

function parseTime(time: unknown): { hh: number; mm: number } {
  let match: RegExpExecArray | null = null;
  try {
    match = /^(\d{1,2}):(\d{2})$/.exec(String(time ?? ''));
  } catch {
    // An object with no text form.
  }
  const hh = match ? Number(match[1]) : 9;
  const mm = match ? Number(match[2]) : 0;
  if (!match || hh > 23 || mm > 59) return { hh: 9, mm: 0 };
  return { hh, mm };
}

/** Weekday index of a stored `day` (0 = sunday); monday when it names none. */
function weekdayIndexOf(day: unknown): number {
  const name = typeof day === 'string' ? day.toLowerCase() : 'monday';
  return Object.hasOwn(DAY_INDEX, name) ? DAY_INDEX[name]! : 1;
}

/** Day-of-month of a stored `date`, clamped to 1..31; the 1st when it is no number. */
const dayOfMonthOf = (date: unknown): number => Math.max(1, Math.min(31, storedNumber(date) || 1));

/**
 * The most recent scheduled occurrence at or before `now`, as a wall-clock key
 * in `timeZone`. A report is due when its lastGeneratedAt (in the same
 * wall-clock space) predates this key.
 */
export function lastOccurrenceKey(
  now: Date,
  cadence: ScheduleCadence,
  cfg: ScheduleConfig,
  timeZone: string,
): number {
  const nowWc = wallClockIn(now, timeZone);
  const nowKey = keyOf(nowWc.y, nowWc.m, nowWc.d, nowWc.hh, nowWc.mm);
  const { hh, mm } = parseTime(cfg?.time);

  if (cadence === 'daily') {
    let day = { y: nowWc.y, m: nowWc.m, d: nowWc.d };
    if (keyOf(day.y, day.m, day.d, hh, mm) > nowKey) day = shiftDays(day.y, day.m, day.d, -1);
    return keyOf(day.y, day.m, day.d, hh, mm);
  }

  if (cadence === 'weekly') {
    const target = weekdayIndexOf(cfg?.day);
    const delta = (nowWc.weekday - target + 7) % 7;
    let day = shiftDays(nowWc.y, nowWc.m, nowWc.d, -delta);
    if (keyOf(day.y, day.m, day.d, hh, mm) > nowKey) day = shiftDays(day.y, day.m, day.d, -7);
    return keyOf(day.y, day.m, day.d, hh, mm);
  }

  // monthly
  const wanted = dayOfMonthOf(cfg?.date);
  let y = nowWc.y;
  let m = nowWc.m;
  let d = Math.min(wanted, daysInMonth(y, m));
  if (keyOf(y, m, d, hh, mm) > nowKey) {
    m -= 1;
    if (m === 0) { m = 12; y -= 1; }
    d = Math.min(wanted, daysInMonth(y, m));
  }
  return keyOf(y, m, d, hh, mm);
}

/** Weekday names in DAY_INDEX order (sunday = 0), so DAY_NAMES[i] round-trips. */
const DAY_NAMES = Object.keys(DAY_INDEX);

/**
 * The canonical form of a cadence's schedule detail: only the keys that
 * cadence reads, spelled the one way, with EXACTLY the defaults and clamps
 * `lastOccurrenceKey` applies (09:00; monday; day 1; day-of-month clamped to
 * 1..31). Used by the multi-org Combine key (series W04) so two reports group
 * iff they fire at the same moments — `reportSchedule.test.ts` proves the
 * normalization never changes `lastOccurrenceKey`.
 */
export function normalizeScheduleConfig(cadence: ScheduleCadence, cfg: ScheduleConfig): ScheduleConfig {
  const { hh, mm } = parseTime(cfg?.time);
  const time = `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}`;
  if (cadence === 'daily') return { time };
  if (cadence === 'weekly') {
    const index = weekdayIndexOf(cfg?.day);
    return { time, day: DAY_NAMES[index] };
  }
  return { time, date: String(dayOfMonthOf(cfg?.date)) };
}

/** Due when the report has never run, or last ran before the latest occurrence. */
export function isDue(
  lastGeneratedAt: Date | null,
  occurrenceKey: number,
  timeZone: string,
): boolean {
  if (!lastGeneratedAt) return true;
  const wc = wallClockIn(lastGeneratedAt, timeZone);
  return keyOf(wc.y, wc.m, wc.d, wc.hh, wc.mm) < occurrenceKey;
}

/**
 * The next scheduled occurrence strictly after `now`, as wall-clock parts in
 * `timeZone`. Forward mirror of lastOccurrenceKey — used by the web to show
 * "Next: Mon, Jul 6, 9:00 AM" without inverse-timezone math (the parts are
 * formatted directly, never converted back to an instant).
 */
export function nextOccurrence(
  now: Date,
  cadence: ScheduleCadence,
  cfg: ScheduleConfig,
  timeZone: string,
): { y: number; m: number; d: number; hh: number; mm: number } {
  const nowWc = wallClockIn(now, timeZone);
  const nowKey = keyOf(nowWc.y, nowWc.m, nowWc.d, nowWc.hh, nowWc.mm);
  const { hh, mm } = parseTime(cfg?.time);

  if (cadence === 'daily') {
    let day = { y: nowWc.y, m: nowWc.m, d: nowWc.d };
    if (keyOf(day.y, day.m, day.d, hh, mm) <= nowKey) day = shiftDays(day.y, day.m, day.d, 1);
    return { ...day, hh, mm };
  }

  if (cadence === 'weekly') {
    const target = weekdayIndexOf(cfg?.day);
    const delta = (target - nowWc.weekday + 7) % 7;
    let day = shiftDays(nowWc.y, nowWc.m, nowWc.d, delta);
    if (keyOf(day.y, day.m, day.d, hh, mm) <= nowKey) day = shiftDays(day.y, day.m, day.d, 7);
    return { ...day, hh, mm };
  }

  // monthly
  const wanted = dayOfMonthOf(cfg?.date);
  let y = nowWc.y;
  let m = nowWc.m;
  let d = Math.min(wanted, daysInMonth(y, m));
  if (keyOf(y, m, d, hh, mm) <= nowKey) {
    m += 1;
    if (m === 13) { m = 1; y += 1; }
    d = Math.min(wanted, daysInMonth(y, m));
  }
  return { y, m, d, hh, mm };
}

/** Format wall-clock occurrence parts as a display label ("Mon, Jul 6, 9:00 AM").
 * The parts are already in the schedule's timezone, so format them as UTC to
 * avoid any further conversion. */
export function formatNextOccurrence(
  occ: { y: number; m: number; d: number; hh: number; mm: number },
  opts?: { weekday?: boolean },
): string {
  const instant = new Date(Date.UTC(occ.y, occ.m - 1, occ.d, occ.hh, occ.mm));
  return new Intl.DateTimeFormat('en-US', {
    timeZone: 'UTC',
    ...(opts?.weekday ? { weekday: 'short' } : {}),
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  }).format(instant);
}
