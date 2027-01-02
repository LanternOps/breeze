import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { TIME_ENTRY_CLOCK_DIFFERENCE_MS, TIME_ENTRY_MAX_MINUTES } from '@breeze/shared';
import { planTimes, timesDraftOf } from './entryTimes';

const NOW = new Date('2026-12-20T12:00:00Z');
const entry = { startedAt: '2026-06-08T09:00:41.250Z', endedAt: '2026-06-08T17:30:12.900Z' };
const plan = (change: Partial<ReturnType<typeof timesDraftOf>>, from = entry, now = NOW) =>
  planTimes(from, { ...timesDraftOf(from), ...change }, now);

// The browser's zone, set for each block (as timeEntryDay.test.ts does).
const inZone = (zone: string) => {
  const before = process.env.TZ;
  beforeEach(() => { process.env.TZ = zone; });
  afterEach(() => { if (before === undefined) delete process.env.TZ; else process.env.TZ = before; });
};

describe.each([
  ['UTC', { startDay: '2026-06-08', startClock: '09:00', endDay: '2026-06-08', endClock: '17:30' }],
  ['America/Denver', { startDay: '2026-06-08', startClock: '03:00', endDay: '2026-06-08', endClock: '11:30' }],
  ['Pacific/Auckland', { startDay: '2026-06-08', startClock: '21:00', endDay: '2026-06-09', endClock: '05:30' }],
  ['Asia/Kathmandu', { startDay: '2026-06-08', startClock: '14:45', endDay: '2026-06-08', endClock: '23:15' }],
])('with the browser in %s', (zone, shown) => {
  inZone(zone);

  it("shows day and time on the person's own clock", () => {
    expect(timesDraftOf(entry)).toEqual(shown);
  });

  it('an untouched form changes nothing', () => {
    expect(plan({})).toMatchObject({ changed: {}, problem: null, minutes: 509 });
  });

  it('a typed time is the person\'s time, without hidden seconds, and only the changed field is sent', () => {
    const [h, m] = shown.startClock.split(':').map(Number);
    const local = new Date(2026, 5, 8, h, m! + 5);
    const clock = `${String(local.getHours()).padStart(2, '0')}:${String(local.getMinutes()).padStart(2, '0')}`;
    expect(plan({ startClock: clock }).changed).toEqual({ startedAt: '2026-06-08T09:05:00.000Z' });
  });

  it('a new day keeps the seconds of a time that was not changed', () => {
    const back = (day: string) => new Date(Date.parse(`${day}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10);
    expect(plan({ startDay: back(shown.startDay), endDay: back(shown.endDay) }).changed)
      .toEqual({ startedAt: '2026-06-07T09:00:41.250Z', endedAt: '2026-06-07T17:30:12.900Z' });
  });
});

describe('the length is the one between the two times shown (#15546)', () => {
  inZone('UTC');
  const from = { startedAt: '2026-06-08T01:28:37.400Z', endedAt: '2026-06-08T01:40:05.000Z' };
  it.each([['01:50', 22], ['02:13', 45], ['01:29', 1]])('a typed end of %s', (endClock, minutes) => {
    expect(plan({ endClock }, from)).toMatchObject({ minutes, problem: null, changed: { startedAt: '2026-06-08T01:28:00.000Z' } });
  });
  it('a typed start: the seconds of the end do not count', () => {
    expect(plan({ startClock: '01:20' }, from)).toMatchObject({ minutes: 20, changed: { startedAt: '2026-06-08T01:20:00.000Z' } });
  });
  it('an end typed as the minute of the start is no length', () => {
    expect(plan({ endClock: '01:28' }, from).problem).toEqual({ field: 'end', reason: 'endNotAfterStart' });
  });
});

describe('west of UTC, in the evening', () => {
  inZone('America/Denver');
  it('18:00 is 18:00 in Denver', () => {
    const from = { startedAt: '2026-06-08T15:00:00.000Z', endedAt: '2026-06-09T03:00:00.000Z' };
    expect(timesDraftOf(from)).toEqual({ startDay: '2026-06-08', startClock: '09:00', endDay: '2026-06-08', endClock: '21:00' });
    expect(plan({ endClock: '18:00' }, from)).toMatchObject({ changed: { endedAt: '2026-06-09T00:00:00.000Z' }, minutes: 540, problem: null });
  });
  it('over local midnight', () => {
    const from = { startedAt: '2026-06-09T04:30:00.000Z', endedAt: '2026-06-09T07:00:00.000Z' };
    expect(timesDraftOf(from)).toEqual({ startDay: '2026-06-08', startClock: '22:30', endDay: '2026-06-09', endClock: '01:00' });
    expect(plan({ endClock: '02:15' }, from)).toMatchObject({ changed: { endedAt: '2026-06-09T08:15:00.000Z' }, minutes: 225, problem: null });
  });
});

describe('east of UTC, in the morning', () => {
  inZone('Pacific/Auckland');
  it('08:00 is 08:00 in Auckland, on the UTC day before', () => {
    const from = { startedAt: '2026-06-08T21:00:00.000Z', endedAt: '2026-06-08T23:00:00.000Z' };
    expect(timesDraftOf(from)).toEqual({ startDay: '2026-06-09', startClock: '09:00', endDay: '2026-06-09', endClock: '11:00' });
    expect(plan({ startClock: '08:00' }, from)).toMatchObject({ changed: { startedAt: '2026-06-08T20:00:00.000Z' }, minutes: 180, problem: null });
  });
});

describe('the nights of a clock change (Denver)', () => {
  inZone('America/Denver');

  it('summer time begins: the skipped hour is refused at either field, and the length is the time that passed', () => {
    // 01:30 MST to 03:30 MDT is one hour.
    const from = { startedAt: '2026-03-08T08:30:00.000Z', endedAt: '2026-03-08T10:00:00.000Z' };
    expect(timesDraftOf(from)).toEqual({ startDay: '2026-03-08', startClock: '01:30', endDay: '2026-03-08', endClock: '04:00' });
    expect(plan({ endClock: '03:30' }, from)).toMatchObject({ changed: { endedAt: '2026-03-08T09:30:00.000Z' }, minutes: 60, problem: null });
    expect(plan({ endClock: '02:30' }, from)).toMatchObject({ problem: { field: 'end', reason: 'skipped' }, changed: {}, minutes: null });
    expect(plan({ startClock: '02:00' }, from)).toMatchObject({ problem: { field: 'start', reason: 'skipped' }, changed: {}, minutes: null });
  });

  it('a new day on which the unchanged time does not exist is refused too', () => {
    const from = { startedAt: '2026-03-07T09:30:00.000Z', endedAt: '2026-03-07T11:00:00.000Z' };
    expect(plan({ startDay: '2026-03-08', endDay: '2026-03-08' }, from).problem).toEqual({ field: 'start', reason: 'skipped' });
  });

  it('summer time ends: a typed time that comes twice is the first', () => {
    const from = { startedAt: '2026-11-01T06:00:00.000Z', endedAt: '2026-11-01T10:00:00.000Z' };
    expect(plan({ endClock: '01:30' }, from)).toMatchObject({ changed: { endedAt: '2026-11-01T07:30:00.000Z' }, minutes: 90, problem: null });
    // Midnight to 03:00 is four hours that night.
    expect(plan({}, from).minutes).toBe(240);
  });

  it('an entry in the second of the two hours does not move while its time is not changed', () => {
    const from = { startedAt: '2026-11-01T08:15:20.500Z', endedAt: '2026-11-01T08:45:10.000Z' };
    expect(timesDraftOf(from)).toMatchObject({ startClock: '01:15', endClock: '01:45' });
    expect(plan({}, from)).toMatchObject({ changed: {}, problem: null, minutes: 29 });
    const longer = plan({ endClock: '02:30' }, from);
    expect(longer).toMatchObject({ problem: null, minutes: 75 });
    // Still the second 01:15, without its seconds.
    expect(longer.changed).toEqual({ startedAt: '2026-11-01T08:15:00.000Z', endedAt: '2026-11-01T09:30:00.000Z' });
  });
});

describe('a typed time in the hour that comes twice, for an entry that stood in it', () => {
  // [zone, day, the entry in the first of the two, in the second, typed end, its first and second instant]
  describe.each([
    ['America/Denver', ['2026-11-01T07:15:20.500Z', '2026-11-01T07:45:10.000Z'], ['2026-11-01T08:15:20.500Z', '2026-11-01T08:45:10.000Z'],
      '01:50', '2026-11-01T07:50:00.000Z', '2026-11-01T08:50:00.000Z'],
    // The clock goes back at midnight: 23:00 to 24:00 comes twice.
    ['America/Santiago', ['2026-04-05T02:10:00.000Z', '2026-04-05T02:40:00.000Z'], ['2026-04-05T03:10:00.000Z', '2026-04-05T03:40:00.000Z'],
      '23:50', '2026-04-05T02:50:00.000Z', '2026-04-05T03:50:00.000Z'],
    // The clock goes back by 30 minutes: 01:30 to 02:00 comes twice.
    ['Australia/Lord_Howe', ['2026-04-04T14:35:00.000Z', '2026-04-04T14:55:00.000Z'], ['2026-04-04T15:05:00.000Z', '2026-04-04T15:25:00.000Z'],
      '01:50', '2026-04-04T14:50:00.000Z', '2026-04-04T15:20:00.000Z'],
  ] as const)('%s', (zone, first, second, typed, early, late) => {
    inZone(zone);
    const of = ([startedAt, endedAt]: readonly [string, string]) => ({ startedAt, endedAt });

    it('in the second of the two: the second', () => {
      expect(plan({ endClock: typed }, of(second))).toMatchObject({ changed: { endedAt: late }, problem: null });
    });
    it('in the first of the two: the first', () => {
      expect(plan({ endClock: typed }, of(first))).toMatchObject({ changed: { endedAt: early }, problem: null });
    });
  });

  describe('each field goes by its own instant', () => {
    inZone('America/Denver');
    const from = { startedAt: '2026-11-01T06:30:00.000Z', endedAt: '2026-11-01T08:45:10.000Z' };
    it('the start stood before the change, the end in the second hour', () => {
      expect(plan({ startClock: '01:10', endClock: '01:20' }, from).changed)
        .toEqual({ startedAt: '2026-11-01T07:10:00.000Z', endedAt: '2026-11-01T08:20:00.000Z' });
    });
    it('a time or day that comes once is that one', () => {
      expect(plan({ endClock: '00:45' }, from).changed).toEqual({ endedAt: '2026-11-01T06:45:00.000Z' });
      expect(plan({ endClock: '02:15' }, from).changed).toEqual({ endedAt: '2026-11-01T09:15:00.000Z' });
      expect(plan({ startDay: '2026-10-31', endDay: '2026-10-31' }, from).changed)
        .toEqual({ startedAt: '2026-10-31T06:30:00.000Z', endedAt: '2026-10-31T07:45:10.000Z' });
    });
  });
});

describe('summer time that begins at midnight, or by 30 minutes', () => {
  it('Santiago: 00:30 is skipped; the length is the time that passed', () => {
    process.env.TZ = 'America/Santiago';
    const from = { startedAt: '2026-09-06T03:30:00.000Z', endedAt: '2026-09-06T05:00:00.000Z' };
    expect(timesDraftOf(from)).toEqual({ startDay: '2026-09-05', startClock: '23:30', endDay: '2026-09-06', endClock: '02:00' });
    expect(plan({ endClock: '00:30' }, from).problem).toEqual({ field: 'end', reason: 'skipped' });
    expect(plan({ endClock: '01:30' }, from)).toMatchObject({ changed: { endedAt: '2026-09-06T04:30:00.000Z' }, minutes: 60, problem: null });
  });
  it('Lord Howe: 02:15 is skipped, 02:45 is not', () => {
    process.env.TZ = 'Australia/Lord_Howe';
    const from = { startedAt: '2026-10-03T15:15:00.000Z', endedAt: '2026-10-03T17:00:00.000Z' };
    expect(timesDraftOf(from)).toMatchObject({ startClock: '01:45', endClock: '04:00' });
    expect(plan({ endClock: '02:15' }, from).problem).toEqual({ field: 'end', reason: 'skipped' });
    expect(plan({ endClock: '02:45' }, from)).toMatchObject({ changed: { endedAt: '2026-10-03T15:45:00.000Z' }, minutes: 30, problem: null });
  });
  inZone('UTC');
});

describe('an end in the future', () => {
  inZone('UTC');
  const now = new Date('2026-06-08T12:00:20Z');
  const from = { startedAt: '2026-06-08T09:00:00.000Z', endedAt: '2026-06-08T11:00:00.000Z' };
  it('is refused as in Log time: up to now, without a tolerance', () => {
    expect(plan({ endClock: '12:00' }, from, now).problem).toBeNull();
    expect(plan({ endClock: '12:01' }, from, now)).toMatchObject({ problem: { field: 'end', reason: 'endInFuture' }, changed: {} });
    // A mistyped year is that, not an entry that is too long.
    expect(plan({ endDay: '2062-06-08' }, from, now).problem).toEqual({ field: 'end', reason: 'endInFuture' });
  });
  it('is never refused when it was not changed', () => {
    const ahead = { ...from, endedAt: '2026-06-08T13:00:00.000Z' };
    expect(plan({ startClock: '10:00' }, ahead, now)).toMatchObject({ problem: null, changed: { startedAt: '2026-06-08T10:00:00.000Z' } });
    expect(plan({}, ahead, now).problem).toBeNull();
  });
});

describe('what the server refuses', () => {
  inZone('UTC');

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

  it.each(['America/Denver', 'Pacific/Auckland'])('a year of two digits is too early, not a time that does not exist (%s)', (zone) => {
    process.env.TZ = zone;
    expect(plan({ startDay: '0026-06-08' }).problem).toEqual({ field: 'start', reason: 'TIME_ENTRY_START_TOO_EARLY' });
  });
});
