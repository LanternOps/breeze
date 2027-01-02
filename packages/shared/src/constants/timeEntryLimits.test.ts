import { describe, expect, it } from 'vitest';
import {
  TIME_ENTRY_CLOCK_DIFFERENCE_MS,
  TIME_ENTRY_MAX_MINUTES,
  timeEntryChangeProblem,
  timeEntryLengthProblem,
  timeEntryStartProblem,
} from './timeEntryLimits';

const HOUR = 3_600_000;
const at = (iso: string) => new Date(iso);
const NOW = at('2026-06-20T12:00:00Z');
const hoursAgo = (h: number) => new Date(NOW.getTime() - h * HOUR);

describe('the length of a time entry', () => {
  const start = at('2026-06-11T09:00:00Z');

  it('is 24 hours at most, to the second', () => {
    expect(TIME_ENTRY_MAX_MINUTES).toBe(1440);
    expect(timeEntryLengthProblem(start, at('2026-06-12T09:00:00Z'))).toBeNull();
    expect(timeEntryLengthProblem(start, at('2026-06-12T09:00:01Z'))?.code).toBe('TIME_ENTRY_TOO_LONG');
  });

  it('counts elapsed hours, so a clock change does not move the limit', () => {
    // New York, clocks back on 1 November 2026: that day has 25 hours.
    const autumn = at('2026-11-01T00:00:00-04:00');
    expect(timeEntryLengthProblem(autumn, at('2026-11-01T23:00:00-05:00'))).toBeNull();
    expect(timeEntryLengthProblem(autumn, at('2026-11-02T00:00:00-05:00'))?.code).toBe('TIME_ENTRY_TOO_LONG');
    // Clocks forward on 8 March 2026: from midnight to midnight is 23 hours.
    const spring = at('2026-03-08T00:00:00-05:00');
    expect(timeEntryLengthProblem(spring, at('2026-03-09T01:00:00-04:00'))).toBeNull();
    expect(timeEntryLengthProblem(spring, at('2026-03-09T01:00:01-04:00'))?.code).toBe('TIME_ENTRY_TOO_LONG');
  });
});

describe('the start of a time entry', () => {
  it('is not in the future, with five minutes for clocks that differ', () => {
    const edge = NOW.getTime() + TIME_ENTRY_CLOCK_DIFFERENCE_MS;
    expect(TIME_ENTRY_CLOCK_DIFFERENCE_MS).toBe(5 * 60_000);
    expect(timeEntryStartProblem(new Date(edge), NOW)).toBeNull();
    expect(timeEntryStartProblem(new Date(edge + 1000), NOW)?.code).toBe('TIME_ENTRY_START_IN_FUTURE');
  });

  it('is not before the year 2000', () => {
    expect(timeEntryStartProblem(at('2000-01-01T00:00:00Z'), NOW)).toBeNull();
    expect(timeEntryStartProblem(at('1999-12-31T23:59:59Z'), NOW)?.code).toBe('TIME_ENTRY_START_TOO_EARLY');
  });
});

describe('a change to the times of an entry that exists', () => {
  const problem = (
    before: { startedAt: Date; endedAt: Date | null },
    change: { startedAt?: Date; endedAt?: Date },
  ) => timeEntryChangeProblem(before, { ...before, ...change }, NOW)?.code ?? null;

  it('follows the same limits as a new entry', () => {
    const before = { startedAt: hoursAgo(30), endedAt: hoursAgo(29) };
    expect(problem(before, { endedAt: hoursAgo(6) })).toBeNull(); // 24:00:00
    expect(problem(before, { endedAt: new Date(hoursAgo(6).getTime() + 1000) })).toBe('TIME_ENTRY_TOO_LONG');
    expect(problem(before, { startedAt: at('1970-01-01T00:00:00Z') })).toBe('TIME_ENTRY_START_TOO_EARLY');
    expect(problem(before, { startedAt: hoursAgo(-1), endedAt: hoursAgo(-2) })).toBe('TIME_ENTRY_START_IN_FUTURE');
  });

  it('does not judge times that stay as they are', () => {
    // A start a mistyped year put in 1970, sent back unchanged with a new description.
    const old = { startedAt: at('1970-01-01T00:00:00Z'), endedAt: hoursAgo(29) };
    expect(problem(old, {})).toBeNull();
    expect(problem(old, { ...old })).toBeNull();
  });

  it('lets an entry that is longer already become shorter, never longer', () => {
    const before = { startedAt: hoursAgo(100), endedAt: hoursAgo(20) }; // 80 h
    expect(problem(before, { endedAt: hoursAgo(50) })).toBeNull(); // 50 h
    expect(problem(before, { startedAt: hoursAgo(28) })).toBeNull(); // 8 h
    expect(problem(before, { endedAt: hoursAgo(10) })).toBe('TIME_ENTRY_ONLY_SHORTER');
    expect(problem(before, { startedAt: hoursAgo(101) })).toBe('TIME_ENTRY_ONLY_SHORTER');
  });

  it('accepts the end of a timer that ran longer, however long ago it started', () => {
    const running = { startedAt: hoursAgo(2000), endedAt: null };
    expect(problem(running, { endedAt: hoursAgo(1900) })).toBeNull();
    expect(problem(running, { endedAt: NOW })).toBeNull();
    // The timer is over 24 hours only by the clock of the phone.
    const day = { startedAt: hoursAgo(24), endedAt: null };
    expect(problem(day, { endedAt: new Date(NOW.getTime() + TIME_ENTRY_CLOCK_DIFFERENCE_MS) })).toBeNull();
  });

  it('refuses an end beyond now that makes a timer longer than 24 hours', () => {
    const running = { startedAt: hoursAgo(3), endedAt: null };
    expect(problem(running, { endedAt: at('2062-06-20T12:00:00Z') })).toBe('TIME_ENTRY_TOO_LONG');
    expect(problem({ startedAt: hoursAgo(50), endedAt: null }, { endedAt: hoursAgo(-1) })).toBe('TIME_ENTRY_ONLY_SHORTER');
  });

  it('refuses a start that makes a running timer longer than 24 hours', () => {
    const running = { startedAt: hoursAgo(3), endedAt: null };
    expect(problem(running, { startedAt: hoursAgo(24) })).toBeNull();
    expect(problem(running, { startedAt: at('2016-06-20T09:00:00Z') })).toBe('TIME_ENTRY_TOO_LONG');
  });

  it('accepts a repeated stop although the clocks of phone and server differ a little', () => {
    // The server took the stop, the answer was lost, the phone sends its own time.
    const stopped = { startedAt: hoursAgo(55), endedAt: hoursAgo(2) };
    expect(problem(stopped, { endedAt: hoursAgo(2) })).toBeNull();
    expect(problem(stopped, { endedAt: new Date(hoursAgo(2).getTime() + 90_000) })).toBeNull();
    // Never a way for an entry of 24 hours to pass the limit.
    const full = { startedAt: hoursAgo(26), endedAt: hoursAgo(2) };
    expect(problem(full, { endedAt: new Date(hoursAgo(2).getTime() + 1000) })).toBe('TIME_ENTRY_TOO_LONG');
  });
});
