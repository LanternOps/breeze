/**
 * `cronDue` — zoned-formatter memoisation (#4450).
 *
 * The cron FIELD maths are covered by `automationRuntime.cronExtended.test.ts`
 * (which re-exports this module); this file covers the one thing that suite
 * cannot see: `getZonedDateParts` used to build a fresh `Intl.DateTimeFormat`
 * per evaluated minute. Constructing one is expensive relative to formatting
 * with it — it resolves and validates the zone against the whole IANA database
 * — and the fixed 5-minute AI sweep tick walks a 24 h lookback ONE MINUTE AT A
 * TIME per schedule (`services/aiAgents/sweepOccurrence.ts`), so a single tick
 * over N schedules built up to 1441·N formatters and threw every one away.
 *
 * The assertions here are on the CONSTRUCTOR call count, not on timings: a
 * benchmark would be the only way to see the win otherwise, and a benchmark in
 * CI is noise. Correctness-under-sharing is asserted alongside, because a
 * cache keyed on anything other than the zone would return one zone's wall
 * clock for another — the failure mode this memoisation could introduce.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createCronLookback, cronScheduleFault, isCronDue as evaluate, resetCronDueFormatterCache } from './cronDue';

/** `isCronDue` for a known zone, and a RangeError for any other, so that a case can tell the two answers apart. */
function isCronDue(cron: string, zone: string, date: Date): boolean {
  if (cronScheduleFault(cron, zone) === 'unknown_time_zone') throw new RangeError('unknown time zone');
  return evaluate(cron, zone, date);
}

// A fixed instant so every case below is deterministic regardless of the CI
// machine's own zone. 2026-03-02T14:30:00Z is a Monday, 09:30 in New York.
const NOW = new Date('2026-03-02T14:30:00Z');

const minutesBack = (back: number): Date => new Date(NOW.getTime() - back * 60_000);

const RealDateTimeFormat = Intl.DateTimeFormat;

let formatterBuilds = 0;

/**
 * Counting stand-in for `Intl.DateTimeFormat`.
 *
 * `vi.spyOn(Intl, 'DateTimeFormat')` cannot be used here: vitest's spy wrapper
 * is not `new`-compatible for this built-in — `new spy(...)` yields `undefined`
 * and the module under test dies on `.formatToParts is not a function`. A plain
 * function that RETURNS a real formatter IS constructible (`new f()` adopts the
 * returned object), so the count is observed without changing what the caller
 * gets back.
 */
function countingDateTimeFormat(
  ...args: ConstructorParameters<typeof Intl.DateTimeFormat>
): Intl.DateTimeFormat {
  formatterBuilds++;
  return new RealDateTimeFormat(...args);
}

describe('isCronDue — zoned formatter memoisation (#4450)', () => {
  beforeEach(() => {
    formatterBuilds = 0;
    resetCronDueFormatterCache();
    // Only `DateTimeFormat` is overridden; every other Intl member is read
    // through, so nothing else in the process observes the stub.
    vi.stubGlobal('Intl', new Proxy(Intl, {
      get: (target, prop, receiver) =>
        prop === 'DateTimeFormat' ? countingDateTimeFormat : Reflect.get(target, prop, receiver),
    }));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    resetCronDueFormatterCache();
  });

  it('builds ONE formatter for a walk of 60 candidate minutes in the same zone', () => {
    // This is the sweeper's inner loop, shrunk: `latestCronOccurrence` calls
    // `isCronDue` once per minute of its lookback for the SAME (cron, zone).
    for (let back = 0; back < 60; back++) {
      isCronDue('30 14 * * *', 'UTC', minutesBack(back));
    }
    expect(formatterBuilds).toBe(1);
  });

  it('reuses the same formatter across separate calls and separate expressions', () => {
    // 14:30Z is 09:30 in New York (EST — the 2026 US DST start is 8 March).
    expect(isCronDue('30 9 * * *', 'America/New_York', NOW)).toBe(true);
    expect(isCronDue('0 9 * * *', 'America/New_York', NOW)).toBe(false);
    expect(isCronDue('*/15 * * * *', 'America/New_York', NOW)).toBe(true);
    expect(formatterBuilds).toBe(1);
  });

  it('keys the cache on the ZONE — two zones interleaved still resolve their own wall clock', () => {
    // A cache that ignored its key would answer New York's question with UTC's
    // decomposition: 14:30Z is 09:30 in New York, so `30 14 * * *` is due in
    // UTC and NOT due in New York, and `30 9 * * *` is the mirror image.
    expect(isCronDue('30 14 * * *', 'UTC', NOW)).toBe(true);
    expect(isCronDue('30 14 * * *', 'America/New_York', NOW)).toBe(false);
    expect(isCronDue('30 9 * * *', 'America/New_York', NOW)).toBe(true);
    expect(isCronDue('30 9 * * *', 'UTC', NOW)).toBe(false);
    expect(formatterBuilds).toBe(2);
  });

  it('does not cache an invalid zone — every call still raises, exactly as before', () => {
    // `processSweepTick`'s per-baseline error boundary exists for precisely
    // this throw; memoising a failure would turn one bad row into a silently
    // cached one.
    expect(() => isCronDue('30 14 * * *', 'Not/AZone', NOW)).toThrow(RangeError);
    expect(() => isCronDue('30 14 * * *', 'Not/AZone', NOW)).toThrow(RangeError);
    expect(formatterBuilds).toBe(2);
  });

  it('stays correct through zone churn past the cache bound', () => {
    // The zone arrives from a DB column, so the cache is BOUNDED rather than
    // "one entry per string ever seen". Every zone the runtime supports is far
    // more than any bound worth setting, so this churns straight through it.
    const allZones = Intl.supportedValuesOf('timeZone');
    expect(allZones.length).toBeGreaterThan(200);
    for (const zone of allZones) {
      isCronDue('* * * * *', zone, NOW);
    }
    // Exactly one build per distinct zone: the bound evicts, it does not
    // thrash into rebuilding a zone twice inside one pass.
    expect(formatterBuilds).toBe(allZones.length);

    // The most recently used zone is still memoised …
    const lastZone = allZones[allZones.length - 1]!;
    expect(isCronDue('* * * * *', lastZone, NOW)).toBe(true);
    expect(formatterBuilds).toBe(allZones.length);

    // … and a zone the churn evicted is REBUILT, never served from another
    // zone's entry: 14:30Z is 23:30 in Tokyo and 15:30 in Berlin (CET).
    expect(isCronDue('30 23 * * *', 'Asia/Tokyo', NOW)).toBe(true);
    expect(isCronDue('29 23 * * *', 'Asia/Tokyo', NOW)).toBe(false);
    expect(isCronDue('30 15 * * *', 'Europe/Berlin', NOW)).toBe(true);
    expect(isCronDue('30 14 * * *', 'Europe/Berlin', NOW)).toBe(false);
  });
});

describe('a schedule that cannot be evaluated', () => {
  it('is never due, and cronScheduleFault says why', () => {
    expect(evaluate('* * * * *', 'Not/AZone', NOW)).toBe(false);
    expect(cronScheduleFault('* * * * *', 'Not/AZone')).toBe('unknown_time_zone');
    expect(evaluate('* * * * *', '', NOW)).toBe(false);
    expect(cronScheduleFault('* * * * *', '')).toBe('unknown_time_zone');
    expect(evaluate('0 * * * * *', 'UTC', NOW)).toBe(false);
    expect(cronScheduleFault('0 * * * * *', 'UTC')).toBe('invalid_cron');
    expect(cronScheduleFault('', 'UTC')).toBe('invalid_cron');
  });

  it('is told apart from one that is not due', () => {
    expect(evaluate('0 3 * * *', 'UTC', NOW)).toBe(false);
    expect(cronScheduleFault('0 3 * * *', 'UTC')).toBeNull();
  });

  it.each([
    '99 99 * * *', 'a b c d e', '60 * * * *', '* 24 * * *', '* * 0 * *', '* * 32 * *', '* * * 13 *', '* * * * 8',
    '* * * JANUARY *', '50-40 * * * *', ', * * * *', '0 0 30 2 *', '0 0 31 4,6,9,11 *',
  ])('five fields that never match are an invalid cron: %s', (cron) => {
    expect(cronScheduleFault(cron, 'UTC')).toBe('invalid_cron');
    expect(evaluate(cron, 'UTC', NOW)).toBe(false);
  });

  it.each([
    '* * * * *', '*/5 * * * *', '59 23 31 12 *', '0 0 29 2 *', '0 0 31 4,5 *', '0 0 * * 0', '0 0 * * 7', '0 0 * * 1-5',
    '99,30 14 * * *', '0-10/3 0 1 1 *',
    // A day of the month or a weekday: the weekday alone makes this one run.
    '0 0 30 2 1', '0 0 * * 9,3', '0 0 99 * 1',
  ])('a cron that matches some minute is not: %s', (cron) => {
    expect(cronScheduleFault(cron, 'UTC')).toBeNull();
  });

  it.each([null, undefined, 5, ['* * * * *'], {}])('a stored cron that is %j is an invalid cron, and never due', (cron) => {
    expect(cronScheduleFault(cron as never, 'UTC')).toBe('invalid_cron');
    expect(evaluate(cron as never, 'UTC', NOW)).toBe(false);
  });

  it.each(['US/Mountain', 'Etc/GMT+7', 'utc', 'Asia/Calcutta'])('evaluates the alias %s', (zone) => {
    expect(cronScheduleFault('* * * * *', zone)).toBeNull();
    expect(evaluate('* * * * *', zone, NOW)).toBe(true);
  });

  it('an expression over the length limit is an invalid cron, and never due', () => {
    const over = `* * * * ${'*,'.repeat(1_000)}*`;
    expect(cronScheduleFault(over, 'UTC')).toBe('invalid_cron');
    expect(evaluate(over, 'UTC', NOW)).toBe(false);
  });
});

describe('createCronLookback', () => {
  const at = (iso: string) => new Date(iso);

  it('answers with the latest due minute of the window, its own minute included', () => {
    const latest = createCronLookback(at('2026-03-02T14:30:42Z'), 15);
    expect(latest('30 14 * * *', 'UTC')).toEqual(at('2026-03-02T14:30:00Z'));
    expect(latest('* * * * *', 'UTC')).toEqual(at('2026-03-02T14:30:00Z'));
    expect(latest('20 14 * * *', 'UTC')).toEqual(at('2026-03-02T14:20:00Z'));
    expect(latest('15 14 * * *', 'UTC')).toEqual(at('2026-03-02T14:15:00Z'));
    expect(latest('14 14 * * *', 'UTC')).toBeNull();
    expect(latest('31 14 * * *', 'UTC')).toBeNull();
  });

  it('reads each schedule in its own zone', () => {
    const latest = createCronLookback(at('2026-03-02T14:30:00Z'), 15);
    expect(latest('25 9 * * *', 'America/New_York')).toEqual(at('2026-03-02T14:25:00Z'));
    expect(latest('25 9 * * *', 'UTC')).toBeNull();
    expect(latest('25 15 * * *', 'Europe/Berlin')).toEqual(at('2026-03-02T14:25:00Z'));
  });

  it('agrees with isCronDue for every minute of a daylight saving change', () => {
    const end = at('2026-03-29T01:10:00Z');
    const latest = createCronLookback(end, 15);
    for (const cron of ['5 3 * * *', '30 2 * * *', '55 1 * * *', '*/7 * * * *']) {
      const expected = Array.from({ length: 16 }, (_, back) => new Date(end.getTime() - back * 60_000))
        .find((minute) => isCronDue(cron, 'Europe/Berlin', minute)) ?? null;
      expect(latest(cron, 'Europe/Berlin')).toEqual(expected);
    }
  });

  it('answers null for a schedule that cannot be evaluated', () => {
    const latest = createCronLookback(at('2026-03-02T14:30:00Z'), 15);
    expect(latest('* * * * *', 'Not/AZone')).toBeNull();
    expect(latest('* * * *', 'UTC')).toBeNull();
  });
});
