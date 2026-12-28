import { describe, expect, it } from 'vitest';
import type { DeviceVolumeHistory } from '@breeze/shared';
import {
  STORAGE_RANGES,
  buildChartRows,
  forecastSentence,
  formatDay,
  formatForecastDay,
  formatPaceMonthly,
  parseDeviceVolumeHistoryResponse,
  projectionSegment,
  utcToday,
  volumeNow,
  type ForecastSentence,
} from './storageCardModel';
import { FIXTURE_TODAY as T, GiB, MAC_FIXTURE, WINDOWS_FIXTURE, withForecast } from './storageFixtures';

const [C, D] = WINDOWS_FIXTURE.data;
const [MAC_DATA, MAC_ROOT] = MAC_FIXTURE.data;
const ALL = [...WINDOWS_FIXTURE.data, ...MAC_FIXTURE.data];

function withoutKey<T extends object>(obj: T, key: keyof T): Partial<T> {
  const copy: Partial<T> = { ...obj };
  delete copy[key];
  return copy;
}

describe('parseDeviceVolumeHistoryResponse', () => {
  it('returns the exact C3 payload, every field kept', () => {
    for (const f of [WINDOWS_FIXTURE, MAC_FIXTURE]) {
      expect(parseDeviceVolumeHistoryResponse(JSON.parse(JSON.stringify(f)))).toEqual(f);
    }
    const extra = { ...WINDOWS_FIXTURE, data: [{ ...WINDOWS_FIXTURE.data[0], futureField: 1 }] };
    expect(parseDeviceVolumeHistoryResponse(extra).data[0]).toHaveProperty('futureField', 1);
  });

  it('returns the payload objects themselves, not rebuilt copies', () => {
    const payload = JSON.parse(JSON.stringify(WINDOWS_FIXTURE));
    const parsed = parseDeviceVolumeHistoryResponse(payload);
    expect(parsed).toBe(payload);
    expect(parsed.data[0]).toBe(payload.data[0]);
  });

  it.each([
    [{}],
    [{ data: 'x' }],
    [{ data: [{}], startDate: 'a', endDate: 'b' }],
    [{ data: [{ volumeId: 'v', series: 'x' }], startDate: 'a', endDate: 'b' }],
    [{ data: [null], startDate: 'a', endDate: 'b' }],
    [{ data: [], startDate: 1, endDate: 'b' }],
    // Fields the card reads at render time: a bad body must become the error line, not a render crash.
    [{ ...WINDOWS_FIXTURE, data: [withoutKey(WINDOWS_FIXTURE.data[0], 'forecast')] }],
    [{ ...WINDOWS_FIXTURE, data: [{ ...WINDOWS_FIXTURE.data[0], forecast: { state: 7 } }] }],
    [{ ...WINDOWS_FIXTURE, data: [withoutKey(WINDOWS_FIXTURE.data[0], 'mountPoint')] }],
    [{ ...WINDOWS_FIXTURE, data: [withoutKey(WINDOWS_FIXTURE.data[0], 'firstRecordedOn')] }],
    [{ ...WINDOWS_FIXTURE, data: [withoutKey(WINDOWS_FIXTURE.data[0], 'current')] }],
    [{ ...WINDOWS_FIXTURE, data: [{ ...WINDOWS_FIXTURE.data[0], current: { totalBytes: 'x', freeBytes: 1 } }] }],
    [{ ...WINDOWS_FIXTURE, data: [{ ...WINDOWS_FIXTURE.data[0], series: [{ freeBytes: 1, estimated: false }] }] }],
    [{ ...WINDOWS_FIXTURE, data: [{ ...WINDOWS_FIXTURE.data[0], series: [{ day: '2026-12-01', freeBytes: null }] }] }],
    [null],
    ['text'],
  ])('rejects %j', (bad) => {
    expect(() => parseDeviceVolumeHistoryResponse(bad)).toThrow();
  });
});

describe('dates and sizes', () => {
  it('the four ranges in order', () => {
    expect(STORAGE_RANGES).toEqual(['30d', '90d', '1y', 'all']);
  });

  it('today is the UTC day', () => {
    expect(utcToday(new Date('2026-12-03T23:30:00-07:00'))).toBe('2026-12-04');
    expect(utcToday(new Date('2026-12-03T00:10:00Z'))).toBe('2026-12-03');
  });

  it('forecast dates: to the month beyond 90 days, to the day within', () => {
    expect(formatForecastDay('2027-12-02', T)).toMatch(/^Dec 2027$/); // 364 days out
    expect(formatForecastDay('2027-03-04', T)).toMatch(/^Mar 2027$/); // 91 days out
    expect(formatForecastDay('2027-03-03', T)).toMatch(/^Mar 3, 2027$/); // exactly 90 days out
    expect(formatForecastDay('2027-01-15', T)).toMatch(/^Jan 15, 2027$/); // 43 days out
  });

  it('plain days are always to the day', () => {
    expect(formatDay('2027-12-02')).toMatch(/^Dec 2, 2027$/);
  });

  it('pace a month is pace a day × 30.4375, signed only when asked', () => {
    expect(formatPaceMonthly(0.14 * GiB, false)).toBe('4.3 GB');
    expect(formatPaceMonthly(-0.5 * GiB, true)).toBe('-15.2 GB');
    expect(formatPaceMonthly(0.5 * GiB, true)).toBe('+15.2 GB');
    expect(formatPaceMonthly(-0.5 * GiB, false)).toBe('15.2 GB');
  });
});

describe('buildChartRows', () => {
  it("estimated points use today's capacity and carry no capacity value", () => {
    const rows = buildChartRows(C, T);
    const est = rows.find((r) => r.x === Date.UTC(2026, 10, 17))!;
    expect(est).toEqual({ x: Date.UTC(2026, 10, 17), estimatedGb: 178 }); // 238 − 60
    const rec = rows.find((r) => r.x === Date.UTC(2026, 10, 20))!;
    expect(rec).toEqual({ x: Date.UTC(2026, 10, 20), usedGb: 185, capacityGb: 238 }); // 238 − 53
  });

  it('series rows come first in series order, then the two projection rows', () => {
    const rows = buildChartRows(C, T);
    expect(rows).toHaveLength(C.series.length + 2);
    expect(rows.slice(-2)).toEqual([
      { x: Date.UTC(2026, 11, 3), projectionGb: 187 },
      { x: Date.UTC(2027, 11, 2), projectionGb: 238 },
    ]);
  });

  it('a volume with no current row takes capacity from its latest recorded point', () => {
    const noCurrent: DeviceVolumeHistory = {
      ...C,
      current: null,
      series: [
        { day: '2026-11-19', totalBytes: null, usedBytes: null, freeBytes: 40 * GiB, estimated: true },
        { day: '2026-11-20', totalBytes: 200 * GiB, usedBytes: 150 * GiB, freeBytes: 50 * GiB, estimated: false },
        { day: '2026-11-21', totalBytes: 250 * GiB, usedBytes: 150 * GiB, freeBytes: 100 * GiB, estimated: false },
      ],
    };
    const rows = buildChartRows(noCurrent, T);
    expect(rows[0]).toEqual({ x: Date.UTC(2026, 10, 19), estimatedGb: 210 }); // 250 − 40
    expect(rows[1].capacityGb).toBe(200); // a resize shows: capacity per recorded day
    expect(rows[2].capacityGb).toBe(250);
  });

  it('with no capacity known at all, estimated points are left out of the chart values', () => {
    const unknown: DeviceVolumeHistory = {
      ...C,
      current: null,
      forecast: null,
      series: [{ day: '2026-11-19', totalBytes: null, usedBytes: null, freeBytes: 40 * GiB, estimated: true }],
    };
    expect(buildChartRows(unknown, T)).toEqual([{ x: Date.UTC(2026, 10, 19) }]);
  });

  it('space in use never goes below zero when a report has free above total', () => {
    const odd: DeviceVolumeHistory = {
      ...D,
      current: { totalBytes: 100 * GiB, usedBytes: 0, freeBytes: 101 * GiB },
      series: [{ day: '2026-12-03', totalBytes: 100 * GiB, usedBytes: 0, freeBytes: 101 * GiB, estimated: false }],
    };
    expect(volumeNow(odd)).toEqual({ inUseBytes: 0, capacityBytes: 100 * GiB, asOf: null });
    expect(buildChartRows(odd, T)[0].usedGb).toBe(0);
  });

  it('values are rounded to two decimals', () => {
    const v: DeviceVolumeHistory = {
      ...D,
      series: [{ day: '2026-12-03', totalBytes: 1843 * GiB, usedBytes: 0, freeBytes: 1433.123456 * GiB, estimated: false }],
    };
    expect(buildChartRows(v, T)[0].usedGb).toBe(409.88);
  });
});

describe('projectionSegment', () => {
  it('ends at the full date within a year, else one year out, and only when growing', () => {
    expect(projectionSegment(C, T)!.start).toEqual({ day: T, bytes: 187 * GiB });
    expect(projectionSegment(C, T)!.end).toEqual({ day: '2027-12-02', bytes: 238 * GiB });
    const far = withForecast(C, { projectedFullOn: '2028-06-01' });
    expect(projectionSegment(far, T)!.end.day).toBe('2027-12-03');
    expect(projectionSegment(far, T)!.end.bytes).toBeCloseTo((187 + 0.14 * 365) * GiB, -6);
    expect(projectionSegment(withForecast(C, { state: 'stable' }), T)).toBeNull();
    expect(projectionSegment(withForecast(C, { projectedFullOn: T }), T)).toBeNull();
    expect(projectionSegment(withForecast(C, { paceBytesPerDay: 0 }), T)).toBeNull();
    expect(projectionSegment({ ...C, current: null, series: [] }, T)).toBeNull();
    expect(projectionSegment(MAC_ROOT, T)).toBeNull();
  });
});

const growingBase = withForecast(C, { usesEstimatedHistory: false });
const SENTENCE_CASES: Array<{ name: string; volume: DeviceVolumeHistory; expected: ForecastSentence }> = [
  {
    name: 'growingRange (C:\\)',
    volume: C,
    expected: {
      kind: 'growingRange',
      values: {
        pace: '4.3 GB',
        date: formatForecastDay('2027-12-02', T),
        earliest: formatForecastDay('2027-09-20', T),
        latest: formatForecastDay('2028-04-10', T),
      },
    },
  },
  {
    name: 'growing (narrow range)',
    volume: withForecast(growingBase, { earliestFullOn: '2027-11-20', latestFullOn: '2027-12-10' }),
    expected: { kind: 'growing', values: { pace: '4.3 GB', date: 'Dec 2027' } },
  },
  {
    name: 'growingEarliest (slow pace never fills)',
    volume: withForecast(growingBase, { latestFullOn: null }),
    expected: { kind: 'growingEarliest', values: { pace: '4.3 GB', date: 'Dec 2027', earliest: 'Sep 2027' } },
  },
  {
    name: 'growing (no latest, earliest equals projected)',
    volume: withForecast(growingBase, { latestFullOn: null, earliestFullOn: '2027-12-02' }),
    expected: { kind: 'growing', values: { pace: '4.3 GB', date: 'Dec 2027' } },
  },
  {
    name: 'fullNow',
    volume: withForecast(growingBase, { projectedFullOn: T }),
    expected: { kind: 'fullNow', values: { pace: '4.3 GB' } },
  },
  {
    name: 'variable',
    volume: withForecast(C, { state: 'variable', projectedFullOn: null, earliestFullOn: null, latestFullOn: null }),
    expected: { kind: 'variable', values: {} },
  },
  {
    name: 'variableEarliest',
    volume: withForecast(C, { state: 'variable', projectedFullOn: null, earliestFullOn: '2027-01-15', latestFullOn: null }),
    expected: { kind: 'variableEarliest', values: { earliest: 'Jan 15, 2027' } },
  },
  {
    name: 'stable at −0.5 GiB/day',
    volume: MAC_DATA,
    expected: { kind: 'stable', values: { pace: '-15.2 GB' } },
  },
  {
    name: 'stableNoChange at 0',
    volume: withForecast(MAC_DATA, { paceBytesPerDay: 0 }),
    expected: { kind: 'stableNoChange', values: {} },
  },
  {
    name: 'stale',
    volume: withForecast(C, { state: 'stale', paceBytesPerDay: null, projectedFullOn: null }),
    expected: { kind: 'stale', values: { date: 'Nov 22, 2026' } },
  },
  {
    name: 'insufficientWeeks (D:\\, 19 days)',
    volume: D,
    expected: { kind: 'insufficientWeeks', values: { since: 'Dec 3, 2026', count: 3 } },
  },
  {
    name: 'insufficientDays (9 days)',
    volume: withForecast(D, { daysUntilTrend: 9 }),
    expected: { kind: 'insufficientDays', values: { since: 'Dec 3, 2026', count: 9 } },
  },
  {
    name: 'insufficientWeeks (unknown wait falls back to 19 days)',
    volume: withForecast(D, { daysUntilTrend: null }),
    expected: { kind: 'insufficientWeeks', values: { since: 'Dec 3, 2026', count: 3 } },
  },
  {
    name: 'sharesCapacity',
    volume: MAC_ROOT,
    expected: { kind: 'sharesCapacity', values: { mountPoint: '/System/Volumes/Data' } },
  },
  {
    name: 'sharesCapacityUnknown',
    volume: { ...MAC_ROOT, sharesCapacityWith: 'vol-not-in-response' },
    expected: { kind: 'sharesCapacityUnknown', values: {} },
  },
];

describe('forecastSentence', () => {
  it.each(SENTENCE_CASES)('sentence for $name', ({ volume, expected }) => {
    expect(forecastSentence(volume, ALL, T)).toEqual(expected);
  });

  it('covers every sentence kind', () => {
    const kinds = new Set(SENTENCE_CASES.map((c) => c.expected.kind));
    expect([...kinds].sort()).toEqual(
      [
        'growing', 'growingRange', 'growingEarliest', 'fullNow', 'variable', 'variableEarliest', 'stable',
        'stableNoChange', 'stale', 'insufficientDays', 'insufficientWeeks', 'sharesCapacity', 'sharesCapacityUnknown',
      ].sort(),
    );
  });

  it('a growing forecast with no projected date never invents one from the pace', () => {
    const s = forecastSentence(withForecast(C, { projectedFullOn: null, earliestFullOn: null }), ALL, T);
    expect(s.kind).toBe('variable');
  });
});

describe('volumeNow', () => {
  it("figures from `current` carry no date; figures from a recorded point carry that point's own day", () => {
    expect(volumeNow(C)).toEqual({ inUseBytes: 187 * GiB, capacityBytes: 238 * GiB, asOf: null });
    // Stale: no current row. The latest recorded point in the window is 2026-11-22, whatever lastRecordedOn says.
    const stale: DeviceVolumeHistory = { ...C, current: null, lastRecordedOn: '2026-11-30' };
    expect(volumeNow(stale)).toEqual({ inUseBytes: 187 * GiB, capacityBytes: 238 * GiB, asOf: '2026-11-22' });
    // Nothing recorded in the window: no figures at all.
    expect(volumeNow({ ...stale, series: stale.series.filter((p) => p.estimated) })).toBeNull();
  });
});
