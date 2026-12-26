import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { TIME_ENTRY_CLOCK_DIFFERENCE_MS, TIME_ENTRY_MAX_MINUTES } from '@breeze/shared';
import { planTimes, timesDraftOf } from './entryTimes';

const NOW = new Date('2026-12-20T12:00:00Z');
const entry = { startedAt: '2026-06-08T09:00:41.250Z', endedAt: '2026-06-08T17:30:12.900Z' };
const plan = (change: Partial<ReturnType<typeof timesDraftOf>>, from = entry, now = NOW) =>
  planTimes(from, { ...timesDraftOf(from), ...change }, now);

// The browser's zone must not matter: the timesheet's days are UTC days.
describe.each(['UTC', 'America/Denver', 'Pacific/Auckland', 'Asia/Kathmandu'])('with the browser in %s', (zone) => {
  const before = process.env.TZ;
  beforeEach(() => { process.env.TZ = zone; });
  afterEach(() => { if (before === undefined) delete process.env.TZ; else process.env.TZ = before; });

  it('shows day and time as the timesheet counts them', () => {
    expect(timesDraftOf(entry)).toEqual({ startDay: '2026-06-08', startClock: '09:00', endDay: '2026-06-08', endClock: '17:30' });
  });

  it('an untouched form changes nothing', () => {
    expect(plan({})).toMatchObject({ changed: {}, problem: null, minutes: 509 });
  });

  it('sends only the field that was changed; a typed time has no hidden seconds', () => {
    expect(plan({ endClock: '10:15' }).changed).toEqual({ endedAt: '2026-06-08T10:15:00.000Z' });
    expect(plan({ startClock: '08:00' }).changed).toEqual({ startedAt: '2026-06-08T08:00:00.000Z' });
  });

  it('a new day keeps the time to the millisecond, because the time was not changed', () => {
    expect(plan({ startDay: '2026-06-07', endDay: '2026-06-07' }).changed)
      .toEqual({ startedAt: '2026-06-07T09:00:41.250Z', endedAt: '2026-06-07T17:30:12.900Z' });
  });

  it('an entry over midnight', () => {
    const overnight = { startedAt: '2026-06-08T22:30:00.000Z', endedAt: '2026-06-09T01:00:00.000Z' };
    expect(timesDraftOf(overnight)).toEqual({ startDay: '2026-06-08', startClock: '22:30', endDay: '2026-06-09', endClock: '01:00' });
    expect(plan({ endClock: '02:15' }, overnight)).toMatchObject({ changed: { endedAt: '2026-06-09T02:15:00.000Z' }, minutes: 225, problem: null });
  });

  // Denver: 8 March 02:00 to 03:00 does not exist, 1 November 01:00 to 02:00 comes twice.
  it.each(['2026-03-08', '2026-11-01'])('the day of a clock change (%s): every hour is itself, and the length is the time that passed', (day) => {
    for (let hour = 0; hour < 23; hour++) {
      const hh = String(hour).padStart(2, '0');
      const from = { startedAt: `${day}T${hh}:10:00.000Z`, endedAt: `${day}T${hh}:20:00.000Z` };
      expect(timesDraftOf(from).startClock).toBe(`${hh}:10`);
      expect(plan({ endClock: `${hh}:50` }, from)).toMatchObject({ changed: { endedAt: `${day}T${hh}:50:00.000Z` }, minutes: 40 });
    }
  });
});

describe('what the server refuses', () => {
  it('an end that is not after the start', () => {
    const from = { startedAt: '2026-06-08T09:00:00.000Z', endedAt: '2026-06-08T10:00:00.000Z' };
    expect(plan({ endClock: '09:00' }, from).problem).toEqual({ field: 'end', reason: 'endNotAfterStart' });
    expect(plan({ endClock: '09:01' }, from).problem).toBeNull();
  });

  it('a start in the future, with the clock difference the server allows', () => {
    const now = new Date('2026-06-08T09:00:00Z');
    const allowed = new Date(now.getTime() + TIME_ENTRY_CLOCK_DIFFERENCE_MS).toISOString().slice(11, 16);
    const later = new Date(now.getTime() + TIME_ENTRY_CLOCK_DIFFERENCE_MS + 60_000).toISOString().slice(11, 16);
    const from = { startedAt: '2026-06-08T08:00:00.000Z', endedAt: '2026-06-08T10:00:00.000Z' };
    expect(plan({ startClock: allowed }, from, now).problem).toBeNull();
    expect(plan({ startClock: later }, from, now).problem).toEqual({ field: 'start', reason: 'TIME_ENTRY_START_IN_FUTURE' });
    // A mistyped year is named as that, not as an end before the start.
    expect(plan({ startDay: '2062-06-08' }, from, now).problem).toEqual({ field: 'start', reason: 'TIME_ENTRY_START_IN_FUTURE' });
  });

  it('a start before 2000', () => {
    expect(plan({ startDay: '0206-06-08' }).problem).toEqual({ field: 'start', reason: 'TIME_ENTRY_START_TOO_EARLY' });
  });

  it('an entry longer than the limit', () => {
    const start = '2026-06-08T09:00:00.000Z';
    const from = { startedAt: start, endedAt: '2026-06-08T10:00:00.000Z' };
    const longest = new Date(Date.parse(start) + TIME_ENTRY_MAX_MINUTES * 60_000).toISOString();
    expect(plan({ endDay: longest.slice(0, 10), endClock: longest.slice(11, 16) }, from).problem).toBeNull();
    expect(plan({ endDay: longest.slice(0, 10), endClock: '09:01' }, from).problem).toEqual({ field: 'end', reason: 'TIME_ENTRY_TOO_LONG' });
  });

  it('an entry that is too long already may become shorter, not longer', () => {
    const forgotten = { startedAt: '2026-06-05T09:00:00.000Z', endedAt: '2026-06-08T09:00:00.000Z' };
    expect(plan({}, forgotten).problem).toBeNull();
    expect(plan({ endDay: '2026-06-07' }, forgotten).problem).toBeNull();
    expect(plan({ endDay: '2026-06-09' }, forgotten).problem).toEqual({ field: 'end', reason: 'TIME_ENTRY_ONLY_SHORTER' });
  });

  it.each([
    [{ startDay: '' }, 'start'], [{ startClock: '' }, 'start'], [{ endDay: '' }, 'end'], [{ endClock: '' }, 'end'],
    [{ endDay: '20266-06-08' }, 'end'],
  ] as const)('an empty or half typed field is never a value (%o)', (change, field) => {
    expect(plan(change)).toMatchObject({ problem: { field, reason: 'missing' }, changed: {}, minutes: null });
  });
});
