import { describe, expect, it } from 'vitest';
import { getDueOccurrenceKey, isWithinBackupWindow, getNextRun, backupWindowCloseAt } from './helpers';

describe('backup schedule helpers', () => {
  it('returns an occurrence key for an exact scheduled minute', () => {
    expect(
      getDueOccurrenceKey(
        { frequency: 'daily', time: '02:00', timezone: 'UTC' },
        new Date('2026-03-31T02:00:15.000Z'),
        'UTC',
      ),
    ).toBe('2026-03-31T02:00');
  });

  it('catches up within the configured lookback window', () => {
    expect(
      getDueOccurrenceKey(
        { frequency: 'daily', time: '02:00', timezone: 'UTC' },
        new Date('2026-03-31T02:04:00.000Z'),
        'UTC',
        5,
      ),
    ).toBe('2026-03-31T02:00');
  });

  it('does not catch up once the lookback window has elapsed', () => {
    expect(
      getDueOccurrenceKey(
        { frequency: 'daily', time: '02:00', timezone: 'UTC' },
        new Date('2026-03-31T02:06:00.000Z'),
        'UTC',
        5,
      ),
    ).toBeNull();
  });

  it('can catch up across a date boundary', () => {
    expect(
      getDueOccurrenceKey(
        { frequency: 'daily', time: '23:58', timezone: 'UTC' },
        new Date('2026-04-01T00:02:00.000Z'),
        'UTC',
        5,
      ),
    ).toBe('2026-03-31T23:58');
  });
});

it('preserves the overnight schedule and its half-open local window', () => {
  const schedule = { frequency: 'daily' as const, time: '23:59', timezone: '', windowStart: '23:00', windowEnd: '01:00' };
  const zone = 'America/Denver';
  const now = new Date('2026-01-02T07:01:34Z');
  expect(getDueOccurrenceKey(schedule, now, zone, 5)).toBe('2026-01-01T23:59');
  expect(isWithinBackupWindow(schedule, new Date('2026-01-02T06:00Z'), zone)).toBe(true);
  expect(isWithinBackupWindow(schedule, now, zone)).toBe(true);
  expect(isWithinBackupWindow(schedule, new Date('2026-01-02T08:00Z'), zone)).toBe(false);
  expect(getNextRun({ ...schedule, time: '01:00' }, zone)).toBeNull();
});

it.each([
  ['2026-01-02T07:01:34Z', '23:00', '01:00', '2026-01-02T08:00:00.000Z'],
  ['2026-03-08T08:55:00Z', '01:00', '02:30', '2026-03-08T09:00:00.000Z'],
  ['2026-11-01T08:05:00Z', '01:00', '01:30', '2026-11-01T08:30:00.000Z'],
  ['2026-11-01T07:50:00Z', '01:45', '03:00', '2026-11-01T08:00:00.000Z'],
])('finds the first closed instant after %s including DST gaps and folds', (start, windowStart, windowEnd, end) => {
  expect(backupWindowCloseAt({windowStart, windowEnd}, new Date(start), 'America/Denver')?.toISOString()).toBe(end);
});

it('has no hard stop for an absent or all-day window', () => {
  expect(backupWindowCloseAt({}, new Date())).toBeNull();
  expect(backupWindowCloseAt({windowStart: '01:00', windowEnd: '01:00'}, new Date())).toBeNull();
});
