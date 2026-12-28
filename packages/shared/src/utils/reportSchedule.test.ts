import { describe, expect, it } from 'vitest';

import { formatNextOccurrence, isDue, lastOccurrenceKey, nextOccurrence, normalizeScheduleConfig, wallClockIn } from './reportSchedule';

describe('lastOccurrenceKey', () => {
  it('daily: before today\'s time uses yesterday', () => {
    const now = new Date('2026-07-01T09:00:00Z'); // 04:00 America/Chicago (CDT, UTC-5)
    const key = lastOccurrenceKey(now, 'daily', { time: '09:00' }, 'America/Chicago');
    expect(key).toBe(202606300900);
  });

  it('weekly: wednesday now, target monday', () => {
    const now = new Date('2026-07-01T14:00:00Z'); // Wednesday UTC
    expect(lastOccurrenceKey(now, 'weekly', { time: '09:00', day: 'monday' }, 'UTC')).toBe(202606290900);
  });

  it('monthly: clamps to month length', () => {
    const marchFirst = new Date('2026-03-01T12:00:00Z');
    const key = lastOccurrenceKey(marchFirst, 'monthly', { time: '09:00', date: '31' }, 'UTC');
    expect(key).toBe(202602280900); // Feb 2026 has 28 days
  });
});

describe('nextOccurrence', () => {
  it('daily: time later today stays on today', () => {
    const now = new Date('2026-07-01T14:00:00Z'); // 14:00 UTC
    const occ = nextOccurrence(now, 'daily', { time: '16:00' }, 'UTC');
    expect(occ).toEqual({ y: 2026, m: 7, d: 1, hh: 16, mm: 0 });
  });

  it('daily: time already passed today rolls to tomorrow', () => {
    const now = new Date('2026-07-01T14:00:00Z'); // 14:00 UTC
    const occ = nextOccurrence(now, 'daily', { time: '09:00' }, 'UTC');
    expect(occ).toEqual({ y: 2026, m: 7, d: 2, hh: 9, mm: 0 });
  });

  it('weekly: wraps forward to next target weekday', () => {
    const now = new Date('2026-07-01T14:00:00Z'); // Wednesday UTC
    const occ = nextOccurrence(now, 'weekly', { time: '09:00', day: 'monday' }, 'UTC');
    expect(occ).toEqual({ y: 2026, m: 7, d: 6, hh: 9, mm: 0 });
  });

  it('monthly: clamps date to month length', () => {
    const now = new Date('2026-06-15T12:00:00Z');
    const occ = nextOccurrence(now, 'monthly', { time: '09:00', date: '31' }, 'UTC');
    expect(occ).toEqual({ y: 2026, m: 6, d: 30, hh: 9, mm: 0 });
  });

  it('monthly: wraps into next year', () => {
    const now = new Date('2026-12-20T12:00:00Z');
    const occ = nextOccurrence(now, 'monthly', { time: '09:00', date: '1' }, 'UTC');
    expect(occ).toEqual({ y: 2027, m: 1, d: 1, hh: 9, mm: 0 });
  });
});

describe('formatNextOccurrence', () => {
  it('formats with weekday', () => {
    expect(formatNextOccurrence({ y: 2026, m: 7, d: 6, hh: 9, mm: 0 }, { weekday: true })).toBe(
      'Mon, Jul 6, 9:00 AM',
    );
  });

  it('formats without weekday by default', () => {
    expect(formatNextOccurrence({ y: 2026, m: 7, d: 6, hh: 9, mm: 0 })).toBe('Jul 6, 9:00 AM');
  });
});

describe('isDue', () => {
  it('is due when never generated', () => {
    const occurrence = lastOccurrenceKey(new Date('2026-07-01T09:00:00Z'), 'daily', { time: '09:00' }, 'UTC');
    expect(isDue(null, occurrence, 'UTC')).toBe(true);
  });

  it('is not due when generated at/after the occurrence', () => {
    const occurrence = lastOccurrenceKey(new Date('2026-07-01T09:00:00Z'), 'daily', { time: '09:00' }, 'UTC');
    expect(isDue(new Date('2026-07-01T09:00:00Z'), occurrence, 'UTC')).toBe(false);
  });
});

describe('normalizeScheduleConfig', () => {
  it('keeps only the keys the cadence reads, in canonical spelling', () => {
    expect(normalizeScheduleConfig('daily', { time: '8:05', day: 'friday', date: '3' })).toEqual({ time: '08:05' });
    expect(normalizeScheduleConfig('weekly', { time: '08:05', day: 'Friday', date: '3' })).toEqual({ time: '08:05', day: 'friday' });
    expect(normalizeScheduleConfig('monthly', { time: '23:59', day: 'friday', date: '07' })).toEqual({ time: '23:59', date: '7' });
  });

  it('applies exactly the defaults and clamps lastOccurrenceKey applies', () => {
    expect(normalizeScheduleConfig('daily', {})).toEqual({ time: '09:00' });
    expect(normalizeScheduleConfig('daily', { time: '25:00' })).toEqual({ time: '09:00' });
    expect(normalizeScheduleConfig('weekly', {})).toEqual({ time: '09:00', day: 'monday' });
    expect(normalizeScheduleConfig('weekly', { day: 'someday' })).toEqual({ time: '09:00', day: 'monday' });
    expect(normalizeScheduleConfig('monthly', { date: '0' })).toEqual({ time: '09:00', date: '1' });
    expect(normalizeScheduleConfig('monthly', { date: '31' })).toEqual({ time: '09:00', date: '31' });
  });

  it('never changes when a report fires', () => {
    const configs = [
      {}, { time: '8:05' }, { time: '25:00' }, { day: 'Sunday' }, { day: 'nope' },
      { date: '31' }, { date: '0' }, { time: '23:59', day: 'saturday', date: '15' },
    ];
    const instants = ['2026-01-31T12:00:00Z', '2026-02-28T23:30:00Z', '2026-03-29T01:30:00Z', '2026-09-28T08:04:00Z'];
    for (const cadence of ['daily', 'weekly', 'monthly'] as const) {
      for (const cfg of configs) {
        for (const iso of instants) {
          for (const tz of ['UTC', 'Europe/Berlin', 'America/Los_Angeles']) {
            expect(lastOccurrenceKey(new Date(iso), cadence, normalizeScheduleConfig(cadence, cfg), tz))
              .toBe(lastOccurrenceKey(new Date(iso), cadence, cfg, tz));
          }
        }
      }
    }
  });
});

describe('wallClockIn', () => {
  it('reads an unknown zone as UTC, and says when the instant is no date', () => {
    const at = new Date('2026-07-01T14:00:00Z');
    expect(wallClockIn(at, 'Not/A_Zone')).toEqual(wallClockIn(at, 'UTC'));
    for (const zone of ['UTC', 'Europe/Berlin', 'Not/A_Zone']) {
      expect(() => wallClockIn(new Date(Number.NaN), zone)).toThrow('Invalid time value');
    }
  });
});

describe('a stored schedule whose values have another type', () => {
  const now = new Date('2026-07-01T14:00:00Z'); // Wednesday UTC
  // What JSON can hold in place of a string.
  const OTHER: unknown[][] = [5, 1e300, true, false, null, [], ['x', 'y'], {}, { toString: 1, valueOf: 1 }].map((value) => [value]);
  const stored = (cfg: Record<string, unknown>) => cfg as Parameters<typeof lastOccurrenceKey>[2];
  const all = (cadence: 'daily' | 'weekly' | 'monthly', cfg: Record<string, unknown>) => ({
    last: lastOccurrenceKey(now, cadence, stored(cfg), 'UTC'),
    next: nextOccurrence(now, cadence, stored(cfg), 'UTC'),
    normal: normalizeScheduleConfig(cadence, stored(cfg)),
  });

  it.each(OTHER)('day %j is monday, the default', (day) => {
    expect(all('weekly', { time: '09:00', day })).toEqual(all('weekly', { time: '09:00', day: 'monday' }));
  });

  it.each(['someday', 'constructor', '__proto__'])('day %j is monday, the default', (day) => {
    expect(all('weekly', { time: '09:00', day })).toEqual(all('weekly', { time: '09:00', day: 'monday' }));
  });

  it.each(OTHER)('time %j is 09:00, the default', (time) => {
    for (const cadence of ['daily', 'weekly', 'monthly'] as const) {
      expect(all(cadence, { time })).toEqual(all(cadence, { time: '09:00' }));
    }
  });

  it.each<[unknown]>([[{}], [{ toString: 1, valueOf: 1 }], [['x', 'y']], [[]], [null], [false], ['x']])('date %j is the 1st, the default', (date) => {
    expect(all('monthly', { time: '09:00', date })).toEqual(all('monthly', { time: '09:00', date: '1' }));
  });

  it('a value that is read today is read the same: a numeric date, one inside a list, a time inside a list', () => {
    expect(all('monthly', { time: '09:00', date: 15 })).toEqual(all('monthly', { time: '09:00', date: '15' }));
    expect(all('monthly', { time: '09:00', date: [15] })).toEqual(all('monthly', { time: '09:00', date: '15' }));
    expect(all('monthly', { time: '09:00', date: 99 })).toEqual(all('monthly', { time: '09:00', date: '31' }));
    expect(all('daily', { time: ['16:30'] })).toEqual(all('daily', { time: '16:30' }));
  });

  it.each<[unknown]>([[null], [5], ['text'], [true], [[]]])('a schedule that is %j has the defaults', (cfg) => {
    for (const cadence of ['daily', 'weekly', 'monthly'] as const) {
      expect(all(cadence, cfg as never)).toEqual(all(cadence, {}));
    }
  });
});
