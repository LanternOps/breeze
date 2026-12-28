import { describe, expect, it } from 'vitest';
import { CRON_MAX_LENGTH, fiveCronFields, isStructurallyValidCron, nextCronOccurrence, nextCronOccurrenceAt, parseFiveFieldCron, readCronItem } from './cron';
describe('isStructurallyValidCron', () => {
  it.each(['0 6 * * 1-5', '*/15 * * * *', '0 0 6 * * *'])('accepts %s', (p) => expect(isStructurallyValidCron(p)).toBe(true));
  it.each(['', '0 6 * *', 'every morning', '60 6 * * *'])('rejects %s', (p) => expect(isStructurallyValidCron(p)).toBe(false));
});

describe('a `?` in a day field', () => {
  it.each(['0 9 ? * 1', '0 9 1 * ?', '0 9 ? * ?', '0 0 9 ? * MON'])('is accepted: %s', (p) => expect(isStructurallyValidCron(p)).toBe(true));
  it.each(['? 9 * * *', '0 ? * * *', '0 9 * ? *', '? 0 9 * * *', '0 9 1,? * *', '0 9 ?/2 * *', '0 9 * * ?-3'])(
    'is refused anywhere else, and as a part of a field: %s', (p) => {
      expect(isStructurallyValidCron(p)).toBe(false);
      expect(parseFiveFieldCron(p)).toBeNull();
    });
  it.each([['0 9 ? * 1', '0 9 * * 1'], ['0 9 1 * ?', '0 9 1 * *'], ['0 9 ? * ?', '0 9 * * *']])('%s is %s', (p, star) => {
    expect(parseFiveFieldCron(p)).toEqual(parseFiveFieldCron(star));
    expect(parseFiveFieldCron(p)).not.toBeNull();
  });
});

describe('fiveCronFields', () => {
  it('splits on any white space and writes a day field `?` as `*`', () => {
    expect(fiveCronFields('  0\t9  ? * ? ')).toEqual(['0', '9', '*', '*', '*']);
    expect(fiveCronFields('? ? 1 ? 1')).toEqual(['?', '?', '1', '?', '1']);
  });
  it.each(['', '0 9 * *', '0 0 9 * * *'])('is null when there are not five: "%s"', (p) => expect(fiveCronFields(p)).toBeNull());
});

describe('readCronItem', () => {
  it.each([
    ['*', 0, { from: 0, to: 59, step: 1 }], ['*/15', 0, { from: 0, to: 59, step: 15 }], ['5', 1, { from: 5, to: 5, step: 1 }],
    ['5/15', 0, { from: 5, to: 59, step: 15 }], ['8-18/2', 1, { from: 8, to: 18, step: 2 }],
    ['JAN', 3, { from: 1, to: 1, step: 1 }], ['mar-Oct/3', 3, { from: 3, to: 10, step: 3 }],
    ['SUN', 4, { from: 0, to: 0, step: 1 }], ['Mon-FRI', 4, { from: 1, to: 5, step: 1 }], ['fri-7', 4, { from: 5, to: 7, step: 1 }],
  ] as const)('%s in field %i', (item, field, read) => expect(readCronItem(item, field)).toEqual(read));

  it.each([['', 0], ['60', 0], ['mon', 3], ['jan', 4], ['mon', 2], ['monday', 4], ['5-1', 0], ['fri-sun', 4], ['*/0', 0], ['1-2-3', 0], ['1/2/3', 0], ['*-3', 0], ['?', 4]] as const)(
    'refuses "%s" in field %i', (item, field) => expect(readCronItem(item, field)).toBeNull());
});

// AI patch agent W01 (#5747) — these three moved here from
// `apps/web/.../AiAgentSchedulesSection.tsx` so the agents LIST ROUTE and the
// schedules drawer evaluate one implementation and can never disagree about
// when an agent next fires.
describe('parseFiveFieldCron', () => {
  it('expands lists, ranges, steps and day names', () => {
    const fields = parseFiveFieldCron('0,30 1-3 * * mon');
    expect(fields).not.toBeNull();
    expect([...fields!.minutes]).toEqual([0, 30]);
    expect([...fields!.hours]).toEqual([1, 2, 3]);
    expect([...fields!.daysOfWeek]).toEqual([1]);
    expect(fields!.dowRestricted).toBe(true);
    expect(fields!.domRestricted).toBe(false);
  });
  it('folds day 7 onto Sunday', () => {
    expect([...parseFiveFieldCron('0 3 * * 7')!.daysOfWeek]).toEqual([0]);
  });
  it('returns null for a non-five-field or unparseable pattern', () => {
    expect(parseFiveFieldCron('0 3 * *')).toBeNull();
    expect(parseFiveFieldCron('0 3 * * nope')).toBeNull();
  });
});

describe('nextCronOccurrence', () => {
  const at = (iso: string) => Date.parse(iso);
  const next = (cron: string, fromIso: string) => {
    const fields = parseFiveFieldCron(cron);
    return fields ? nextCronOccurrence(fields, at(fromIso))?.toISOString() ?? null : null;
  };
  it('finds the next daily occurrence strictly after "now"', () => {
    expect(next('0 2 * * *', '2026-09-14T02:00:00Z')).toBe('2026-09-15T02:00:00.000Z');
    expect(next('0 2 * * *', '2026-09-14T01:59:00Z')).toBe('2026-09-14T02:00:00.000Z');
  });
  it('honours the Vixie either-or day rule when both day fields are restricted', () => {
    // 2026-09-15 is a Tuesday; day-of-month 20 also matches.
    expect(next('0 2 20 * 2', '2026-09-14T03:00:00Z')).toBe('2026-09-15T02:00:00.000Z');
  });
  it('returns null for a pattern that never fires', () => {
    expect(next('0 0 30 2 *', '2026-09-14T00:00:00Z')).toBeNull();
  });
});

describe('nextCronOccurrenceAt', () => {
  const now = new Date('2026-09-14T12:00:00Z');
  it('returns an ISO instant in the schedule timezone', () => {
    // 02:00 America/New_York on 2026-09-15 == 06:00Z (EDT, UTC-4).
    expect(nextCronOccurrenceAt('0 2 * * *', 'America/New_York', now)).toBe('2026-09-15T06:00:00.000Z');
  });
  it('treats UTC schedules as plain UTC', () => {
    expect(nextCronOccurrenceAt('0 2 * * *', 'UTC', now)).toBe('2026-09-15T02:00:00.000Z');
  });
  it('returns null rather than throwing for an unparseable cron', () => {
    expect(nextCronOccurrenceAt('every night', 'UTC', now)).toBeNull();
  });
  it('returns null for a pattern that never fires', () => {
    expect(nextCronOccurrenceAt('0 0 30 2 *', 'UTC', now)).toBeNull();
  });
  it('falls back to UTC for an unknown timezone rather than throwing', () => {
    expect(nextCronOccurrenceAt('0 2 * * *', 'Mars/Olympus', now)).toBe('2026-09-15T02:00:00.000Z');
  });
});

describe('the length of an expression', () => {
  const list = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => from + i).join(',');

  it('leaves room for a list of every value in every field', () => {
    const all = [list(0, 59), list(0, 23), list(1, 31), list(1, 12), list(0, 7)].join(' ');
    expect(fiveCronFields(all)).toHaveLength(5);
  });

  it('is limited, without counting the space around it', () => {
    const longest = `${'0,'.repeat((CRON_MAX_LENGTH - 9) / 2)}0 * * * *`;
    expect(longest.length).toBeLessThanOrEqual(CRON_MAX_LENGTH);
    expect(fiveCronFields(`  ${longest}  `)).toHaveLength(5);
    const over = `${'0,'.repeat(CRON_MAX_LENGTH)}0 * * * *`;
    expect(fiveCronFields(over)).toBeNull();
    expect(parseFiveFieldCron(over)).toBeNull();
  });
});
