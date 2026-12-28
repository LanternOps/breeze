// Cron structural validation, shared by the API's `scheduleRegistry.ts`
// (operator env-var cron overrides) and the P2-2 scheduled-sweeps DTOs
// (`AiAgentScheduleDto.cron`). Moved verbatim from
// `apps/api/src/jobs/scheduleRegistry.ts` (P2-2 task 2) so the shared
// validator package can enforce the same structural rule the API's job
// scheduler already relied on — see `scheduleRegistry.ts`'s re-export for
// why this lives in `@breeze/shared` and not just the API.

/** The lowest and highest value of each field, by its position in a five-field expression. */
export const CRON_FIELD_RANGES: ReadonlyArray<readonly [number, number]> = [
  [0, 59], // minute
  [0, 23], // hour
  [1, 31], // day of month
  [1, 12], // month
  [0, 7], // day of week (7 == Sunday)
];

const MONTH_NAMES = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const DAY_NAMES = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];

/** Every `step`-th value from `from` up to `to`. */
export interface CronItem {
  from: number;
  to: number;
  step: number;
}

/**
 * One item of a field's comma list: `*`, a value or a range, each with an
 * optional step. `field` is the position in a five-field expression. A month
 * and a day of the week can be a name, in any letter case. `5/15` means "from
 * 5 to the end of the range, every 15"; a lone value with no step is just
 * itself. Null when the item does not parse.
 *
 * The one reader of cron items: the validation and the next occurrence below
 * use it, and so does the API's scheduler (`services/cronDue.ts`).
 */
export function readCronItem(item: string, field: number): CronItem | null {
  const [min, max] = CRON_FIELD_RANGES[field]!;
  const names = field === 3 ? MONTH_NAMES : field === 4 ? DAY_NAMES : [];

  const readValue = (token: string): number | null => {
    const named = names.indexOf(token.toLowerCase());
    // Month names are 1-based, day names 0-based.
    if (named >= 0) return field === 3 ? named + 1 : named;
    if (!/^\d+$/.test(token)) return null;
    const value = Number(token);
    return value >= min && value <= max ? value : null;
  };

  const [rangePart, stepPart, ...extra] = item.split('/');
  if (extra.length > 0) return null;
  if (stepPart !== undefined && !/^[1-9]\d*$/.test(stepPart)) return null;
  const step = stepPart === undefined ? 1 : Number(stepPart);
  if (rangePart === '*') return { from: min, to: max, step };
  const bounds = rangePart!.split('-');
  if (bounds.length > 2) return null;
  const from = readValue(bounds[0]!);
  const to = bounds.length === 2 ? readValue(bounds[1]!) : stepPart === undefined ? from : max;
  return from === null || to === null || from > to ? null : { from, to, step };
}

/** The two day fields take a lone `?`, another way to write `*`. */
const withStarForAnyDay = (field: string, index: number): string => (field === '?' && (index === 2 || index === 4) ? '*' : field);

/**
 * The most characters an expression can have. A list of every value in every
 * field is shorter. A scheduler reads each stored expression every minute.
 */
export const CRON_MAX_LENGTH = 500;

/** The five fields of an expression, a day field's `?` written as `*`; null when there are not five, or over the length limit. */
export function fiveCronFields(cron: string): string[] | null {
  const text = cron.trim();
  if (text.length > CRON_MAX_LENGTH) return null;
  const fields = text.split(/\s+/);
  return fields.length === 5 ? fields.map(withStarForAnyDay) : null;
}

const isValidCronField = (field: string, index: number): boolean =>
  withStarForAnyDay(field, index).split(',').every((item) => readCronItem(item, index) !== null);

/**
 * Structural validation of an operator-supplied cron pattern.
 *
 * Deliberately does NOT use `cron-parser` — that is a devDependency, and this
 * module is loaded by the production API. This checks field count and per-field
 * token/range validity, which is what catches the realistic operator mistake
 * (a two-field value such as star-slash-five, which looks fine and is not).
 * `scheduleRegistry.contract.test.ts`
 * cross-checks this function against the real parser over a corpus.
 */
export function isStructurallyValidCron(pattern: string): boolean {
  const fields = pattern.trim().split(/\s+/);
  // 6 fields = the optional leading seconds field BullMQ also accepts.
  if (fields.length !== 5 && fields.length !== 6) return false;
  const fiveFields = fields.length === 6 ? fields.slice(1) : fields;
  if (fields.length === 6 && !isValidCronField(fields[0]!, 0)) return false;
  return fiveFields.every((field, index) => isValidCronField(field, index));
}

// ---------------------------------------------------------------------------
// Next-occurrence evaluation
//
// AI patch agent W01 (#5747). Moved here from
// `apps/web/src/components/settings/AiAgentSchedulesSection.tsx`, unchanged in
// behaviour, because the agents LIST ROUTE now reports `nextOccurrenceAt` on
// every agent card: the card and the schedules drawer must evaluate ONE
// implementation or they will disagree about when an agent next fires.
//
// Deliberately still does NOT use `cron-parser` (an API devDependency, and
// this module ships to the browser). It evaluates exactly the grammar
// `isValidCronField` above accepts.
//
// TIMEZONE. The search runs on the schedule's OWN wall clock: "now" is read
// into that zone once, then a plain calendar walk finds the first matching
// minute. A DST transition is not modelled — an occurrence one hour off twice
// a year is the accepted cost of not shipping a tz library. The scheduler, not
// this function, decides when a run actually fires.
// ---------------------------------------------------------------------------

/** Every value one cron field matches, or null when the field does not parse. */
function expandCronField(field: string, index: number): Set<number> | null {
  const values = new Set<number>();
  for (const listItem of field.split(',')) {
    const item = readCronItem(listItem, index);
    if (!item) return null;
    for (let value = item.from; value <= item.to; value += item.step) values.add(value);
  }
  return values;
}

export interface CronFields {
  minutes: Set<number>;
  hours: Set<number>;
  daysOfMonth: Set<number>;
  months: Set<number>;
  daysOfWeek: Set<number>;
  domRestricted: boolean;
  dowRestricted: boolean;
}

export function parseFiveFieldCron(cron: string): CronFields | null {
  const parts = fiveCronFields(cron);
  if (!parts) return null;
  const [minutes, hours, daysOfMonth, months, rawDaysOfWeek] = parts.map(expandCronField);
  if (!minutes || !hours || !daysOfMonth || !months || !rawDaysOfWeek) return null;
  return {
    minutes,
    hours,
    daysOfMonth,
    months,
    // 7 and 0 are both Sunday.
    daysOfWeek: new Set([...rawDaysOfWeek].map((day) => (day === 7 ? 0 : day))),
    domRestricted: parts[2] !== '*',
    dowRestricted: parts[4] !== '*',
  };
}

/**
 * First matching wall-clock minute strictly after `fromMs`, expressed as a
 * floating instant (the Y-M-D H:M read as if it were UTC). Null when nothing
 * matches inside a year — `0 0 30 2 *` is structurally valid and never fires.
 */
export function nextCronOccurrence(fields: CronFields, fromMs: number): Date | null {
  const cursor = new Date(Math.floor(fromMs / 60000) * 60000 + 60000);
  for (let day = 0; day < 400; day += 1) {
    if (fields.months.has(cursor.getUTCMonth() + 1)) {
      const domHit = fields.daysOfMonth.has(cursor.getUTCDate());
      const dowHit = fields.daysOfWeek.has(cursor.getUTCDay());
      // Vixie cron: when BOTH day fields are restricted the day matches if
      // EITHER does; otherwise the unrestricted one is a no-op `*`.
      const dayHit = fields.domRestricted && fields.dowRestricted ? domHit || dowHit : domHit && dowHit;
      if (dayHit) {
        const fromHour = cursor.getUTCHours();
        for (let hour = fromHour; hour < 24; hour += 1) {
          if (!fields.hours.has(hour)) continue;
          const fromMinute = hour === fromHour ? cursor.getUTCMinutes() : 0;
          for (let minute = fromMinute; minute < 60; minute += 1) {
            if (!fields.minutes.has(minute)) continue;
            return new Date(Date.UTC(
              cursor.getUTCFullYear(),
              cursor.getUTCMonth(),
              cursor.getUTCDate(),
              hour,
              minute,
            ));
          }
        }
      }
    }
    cursor.setUTCDate(cursor.getUTCDate() + 1);
    cursor.setUTCHours(0, 0, 0, 0);
  }
  return null;
}

/** "Now" as a floating instant on `timezone`'s wall clock. */
export function wallClockNow(timezone: string, now: Date): number {
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: timezone,
      hour12: false,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
    }).formatToParts(now);
    const read = (type: string) => Number(parts.find((part) => part.type === type)?.value);
    const year = read('year');
    if (!Number.isFinite(year)) throw new Error('unreadable parts');
    // `hour12: false` renders midnight as 24 in some ICU versions.
    return Date.UTC(year, read('month') - 1, read('day'), read('hour') % 24, read('minute'));
  } catch {
    // An unknown zone must not blank the whole row — fall back to UTC and
    // keep the label, which names the zone the schedule actually stores.
    return Date.UTC(
      now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), now.getUTCHours(), now.getUTCMinutes(),
    );
  }
}

/**
 * The next firing of `cron` in `timezone` as a REAL ISO-8601 instant, or null
 * when the pattern does not parse or never fires.
 *
 * `nextCronOccurrence` returns a floating wall-clock instant; this converts it
 * back to an absolute time by measuring the zone's offset at that wall clock,
 * which is what an API response needs (the drawer renders the floating value
 * directly beside the zone's name instead).
 */
export function nextCronOccurrenceAt(cron: string, timezone: string, now: Date = new Date()): string | null {
  const fields = parseFiveFieldCron(cron);
  if (!fields) return null;
  const floating = nextCronOccurrence(fields, wallClockNow(timezone, now));
  if (!floating) return null;
  // Offset at the target wall clock: read the floating instant back out of the
  // zone and take the difference. One pass is enough for every non-DST-boundary
  // case, which is the same accuracy bound the drawer accepts.
  const offsetMs = floating.getTime() - wallClockNow(timezone, floating);
  return new Date(floating.getTime() + offsetMs).toISOString();
}
