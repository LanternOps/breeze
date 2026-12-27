/**
 * The scheduler (`isCronDue`, one minute at a time) and the next occurrence that
 * lists and forms show (`nextCronOccurrence` in `@breeze/shared`) read an
 * expression the same way: every expression below runs through both over the
 * same span, and the minutes are compared.
 */
import { describe, expect, it } from 'vitest';
import { isStructurallyValidCron, nextCronOccurrence, nextCronOccurrenceAt, parseFiveFieldCron } from '@breeze/shared';

import { cronScheduleFault, isCronDue } from './cronDue';

const MINUTE = 60_000;
/** Two weeks across a month and a year end: each weekday twice, the 25th to the 31st and the 1st to the 7th. */
const FROM = Date.UTC(2027, 11, 25);
const TO = Date.UTC(2028, 0, 8);

const iso = (ms: number): string => new Date(ms).toISOString().slice(0, 16);

function scheduledMinutes(cron: string, zone = 'UTC'): string[] {
  const minutes: string[] = [];
  for (let at = FROM; at < TO; at += MINUTE) if (isCronDue(cron, zone, new Date(at))) minutes.push(iso(at));
  return minutes;
}

/** In UTC the shared helper's wall clock is the instant itself. */
function nextOccurrences(cron: string): string[] {
  const fields = parseFiveFieldCron(cron);
  const minutes: string[] = [];
  let at = fields && nextCronOccurrence(fields, FROM - MINUTE);
  while (at && at.getTime() < TO) {
    minutes.push(iso(at.getTime()));
    at = nextCronOccurrence(fields!, at.getTime());
  }
  return minutes;
}

const EXPRESSIONS = [
  // Numbers: values, lists, ranges, steps.
  '* * * * *', '0 0 * * *', '*/5 * * * *', '7/20 * * * *', '0,30 9-17 * * *', '10-40/15 */6 * * *', '0 6/6 * * *', '5,20-22,50/4 3 * * *',
  '59 23 31 12 *', '0 0 1 1 *', '0 0 */10 * *', '0 0 25/3 * *', '0 0 28-31 * *', '0 12 1 1,6,12 *', '0 12 * */11 *', '0 12 * 11-12 *',
  // Days of the week by number, with 7 as Sunday.
  '0 9 * * 0', '0 9 * * 7', '0 9 * * 1-5', '0 9 * * 5-7', '0 9 * * 0-7', '0 9 * * */2', '0 9 * * */3', '0 9 * * */7', '0 9 * * 1/2', '0 9 * * 7/1', '0 9 * * 0,6',
  // Names of days and months, in any letter case.
  '0 9 * * mon', '0 9 * * SUN', '0 9 * * Mon-Fri', '0 9 * * MON-FRI/2', '0 9 * * tue,THU,6', '0 9 * * fri-7', '0 9 * * 1-wed', '0 9 * * sat/1',
  '0 9 1 jan *', '0 9 * DEC *', '0 9 5 Jan-Mar *', '0 9 * nov-dec *', '0 9 * jan,JUN,12 mon', '30 8 * oct/2 *', '0 9 * 12 fri',
  // `?` for any day.
  '0 9 ? * MON', '0 9 1 * ?', '0 9 ? * ?', '0 9 ? jan ?',
  // Both day fields say something: a day that matches either. Only a lone `*` or `?` says nothing.
  '0 9 1 * mon', '0 9 26-28 dec sat,sun', '0 9 */2 * 1', '0 9 1 * */3', '0 9 30 2,12 fri',
];

describe('the scheduler and the shared next occurrence', () => {
  it.each(EXPRESSIONS)('give the same minutes for %s', (cron) => {
    const minutes = nextOccurrences(cron);
    expect(minutes.length).toBeGreaterThan(0);
    expect(scheduledMinutes(cron)).toEqual(minutes);
    expect(isStructurallyValidCron(cron)).toBe(true);
    expect(cronScheduleFault(cron, 'UTC')).toBeNull();
  });

  it.each(['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'].map((name, month) => [name, month] as const))(
    'read the month name %s', (name, month) => {
      const cron = `0 0 1 ${name} *`;
      const firsts = Array.from({ length: 12 }, (_, index) => new Date(Date.UTC(2028, index, 1)));
      expect(firsts.flatMap((first, index) => (isCronDue(cron, 'UTC', first) ? [index] : []))).toEqual([month]);
      expect(nextCronOccurrence(parseFiveFieldCron(cron)!, FROM)).toEqual(firsts[month]);
    },
  );

  it.each(['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'].map((name, day) => [name, day] as const))('read the day name %s', (name, day) => {
    const cron = `0 0 * * ${name}`;
    // 2028-01-02 is a Sunday.
    const week = Array.from({ length: 7 }, (_, index) => new Date(Date.UTC(2028, 0, 2 + index)));
    expect(week.flatMap((date, index) => (isCronDue(cron, 'UTC', date) ? [index] : []))).toEqual([day]);
    expect(nextCronOccurrence(parseFiveFieldCron(cron)!, week[0]!.getTime() - MINUTE)).toEqual(week[day]);
  });

  it.each(['America/New_York', 'Asia/Kolkata', 'Pacific/Kiritimati'])('agree in the zone %s', (zone) => {
    const [first] = scheduledMinutes('15 6 ? * MON-FRI', zone);
    expect(first).toBeDefined();
    expect(nextCronOccurrenceAt('15 6 ? * MON-FRI', zone, new Date(FROM - MINUTE))?.slice(0, 16)).toBe(first);
  });

  it.each(['0 9 * * monday', '0 9 * * fri-sun', '0 9 * january *', '0 9 * * jan', '0 9 * mon *', '? * * * *', '0 9 L * *', '0 9 * * x', '0 0 30 feb ?'])(
    'have no run for %s', (cron) => {
      expect(cronScheduleFault(cron, 'UTC')).toBe('invalid_cron');
      expect(scheduledMinutes(cron)).toEqual([]);
      expect(nextOccurrences(cron)).toEqual([]);
    },
  );
});

describe('a list with an item that does not parse', () => {
  // The next occurrence is unknown; the scheduler runs the rest of the list.
  it.each([
    ['0,75 9 * * *', '0 9 * * *'], ['0,,30 9 * * *', '0,30 9 * * *'], ['0 9 * * MON,', '0 9 * * 1'], ['0 9 * * mon,funday', '0 9 * * 1'],
    ['0 9,24 * * *', '0 9 * * *'], ['0 20-24 * * *', '0 20-23 * * *'], ['0 9 * dec,13 *', '0 9 * 12 *'], ['*/0 9 * * *', '* 9 * * *'],
  ])('%s runs as %s', (cron, same) => {
    expect(parseFiveFieldCron(cron)).toBeNull();
    expect(cronScheduleFault(cron, 'UTC')).toBeNull();
    const minutes = scheduledMinutes(cron);
    expect(minutes.length).toBeGreaterThan(0);
    expect(minutes).toEqual(nextOccurrences(same));
  });
});
