import { describe, expect, it } from 'vitest';
import { entrySpan, localDayOf, timesheetDayOf, timesheetWeekOf } from './timeEntryDay';

// Runs in whatever zone the process has; the checks run it under America/Denver,
// Pacific/Auckland and UTC. Expectations are stated as rules, never as hours.
const DAY_MS = 86_400_000;
/** Every day of two years: each zone's clock changes and both year ends. */
const YEARS = { from: Date.UTC(2025, 11, 1, 12), days: 760 };

function* days(): Generator<string> {
  for (let i = 0; i < YEARS.days; i++) yield new Date(YEARS.from + i * DAY_MS).toISOString().slice(0, 10);
}

describe('entrySpan for an earlier day', () => {
  const now = new Date('2028-06-15T18:00:00Z');

  it.each([1, 15, 60, 480, 720])('stands on the chosen day for the person and on the timesheet (%i min)', (minutes) => {
    for (const day of days()) {
      const { start, end } = entrySpan(day, minutes, now);
      expect([day, localDayOf(start)]).toEqual([day, day]);
      expect([day, timesheetDayOf(start.toISOString())]).toEqual([day, day]);
      expect(end.getTime() - start.getTime()).toBe(minutes * 60_000);
    }
  });

  it('starts at noon where noon is on the same timesheet day', () => {
    const { start } = entrySpan('2026-07-10', 30, now);
    const noon = new Date(2026, 6, 10, 12);
    if (timesheetDayOf(noon.toISOString()) === '2026-07-10') expect(start).toEqual(noon);
    else expect(start.getTime()).toBeGreaterThan(noon.getTime());
  });

  it('does not end in the future when yesterday is chosen shortly after midnight', () => {
    const justAfterMidnight = new Date(2026, 6, 11, 0, 5);
    const { start, end } = entrySpan('2026-07-10', 600, justAfterMidnight);
    expect(end.getTime()).toBeLessThanOrEqual(justAfterMidnight.getTime());
    expect(localDayOf(start)).toBe('2026-07-10');
    expect(timesheetDayOf(start.toISOString())).toBe('2026-07-10');
  });
});

describe('entrySpan for today', () => {
  it('ends now, as before', () => {
    const now = new Date(2026, 6, 10, 15, 20);
    const { start, end } = entrySpan(localDayOf(now), 45, now);
    expect(end).toEqual(now);
    expect(start).toEqual(new Date(2026, 6, 10, 14, 35));
  });

  it('keeps an entry longer than the day has lasted as it is: it was worked up to now', () => {
    const now = new Date(2026, 6, 10, 0, 20);
    expect(entrySpan(localDayOf(now), 45, now).end).toEqual(now);
  });
});

describe('the week of a timesheet day', () => {
  it('is its Monday', () => {
    expect(timesheetWeekOf('2026-06-08')).toBe('2026-06-08');
    expect(timesheetWeekOf('2026-06-14')).toBe('2026-06-08');
    expect(timesheetWeekOf('2026-01-01')).toBe('2025-12-29');
  });
});
