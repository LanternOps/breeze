import { describe, expect, it } from 'vitest';
import type { VolumeForecastState } from '@breeze/shared';
import { addDays } from '../../volumeForecast';
import {
  DISK_RUNWAY_MAX_FORECAST_AGE_DAYS,
  DISK_RUNWAY_RESOLVE_MARGIN_DAYS,
  diskRunwayStatus,
  fillsInPhrase,
  type DiskRunwayForecastRow,
} from './rule';

const TODAY = '2027-03-01';

function row(o: {
  inDays?: number;
  forecastState?: VolumeForecastState | null;
  forecastUsesEstimated?: boolean | null;
  projectedFullOn?: string | null;
  forecastComputedFor?: string | null;
} = {}): DiskRunwayForecastRow {
  const computedFor = o.forecastComputedFor === undefined ? TODAY : o.forecastComputedFor;
  return {
    forecastState: o.forecastState === undefined ? 'growing' : o.forecastState,
    forecastUsesEstimated: o.forecastUsesEstimated === undefined ? false : o.forecastUsesEstimated,
    forecastComputedFor: computedFor,
    projectedFullOn: o.projectedFullOn !== undefined
      ? o.projectedFullOn
      : addDays(computedFor ?? TODAY, o.inDays ?? 21),
  };
}

describe('diskRunwayStatus on a forecast computed for today', () => {
  it.each([
    ['at the threshold', { inDays: 30 }, 'breaching', 30],
    ['one day past', { inDays: 31 }, 'unknown', 31],
    ['inside the margin, N+3', { inDays: 33 }, 'unknown', 33],
    ['margin edge, N+7', { inDays: 37 }, 'unknown', 37],
    ['past the margin, N+8', { inDays: 38 }, 'recovered', 38],
    ['projected on the computed day', { inDays: 0 }, 'breaching', 0],
    ['projected before the computed day', { inDays: -2 }, 'breaching', -2],
    ['estimated history within N', { inDays: 10, forecastUsesEstimated: true }, 'unknown', 10],
    ['estimated history inside the margin', { inDays: 35, forecastUsesEstimated: true }, 'unknown', 35],
    ['estimated history past N+7', { inDays: 60, forecastUsesEstimated: true }, 'recovered', 60],
  ] as const)('%s', (_name, o, status, days) => {
    expect(diskRunwayStatus(row(o), 30, TODAY)).toEqual({ status, daysUntilFull: days });
  });

  it.each(['variable', 'stable', 'stale', 'insufficient_history'] as const)('state %s never breaches and recovers', (s) => {
    expect(diskRunwayStatus(row({ forecastState: s, inDays: 5 }), 30, TODAY)).toEqual({ status: 'recovered', daysUntilFull: null });
  });

  it('a growing forecast without a projected date holds; a missing date never reads as recovered', () => {
    expect(diskRunwayStatus(row({ projectedFullOn: null }), 30, TODAY)).toEqual({ status: 'unknown', daysUntilFull: null });
  });

  it('the margin is seven days', () => {
    expect(DISK_RUNWAY_RESOLVE_MARGIN_DAYS).toBe(7);
    expect(diskRunwayStatus(row({ inDays: 9 }), 1, TODAY)?.status).toBe('recovered');
    expect(diskRunwayStatus(row({ inDays: 9 }), 2, TODAY)?.status).toBe('unknown');
  });
});

describe('diskRunwayStatus on a forecast that is not from today', () => {
  it('a forecast 1 to 7 days old is evaluated as stored, counted from today', () => {
    expect(DISK_RUNWAY_MAX_FORECAST_AGE_DAYS).toBe(7);
    // Computed yesterday for 30 days out: 29 days from today.
    expect(diskRunwayStatus(row({ forecastComputedFor: addDays(TODAY, -1), inDays: 30 }), 30, TODAY))
      .toEqual({ status: 'breaching', daysUntilFull: 29 });
    // Computed a week ago for 40 days out: 33 days from today, inside the margin.
    expect(diskRunwayStatus(row({ forecastComputedFor: addDays(TODAY, -7), inDays: 40 }), 30, TODAY))
      .toEqual({ status: 'unknown', daysUntilFull: 33 });
  });

  it('a forecast more than 7 days old counts as no stored forecast', () => {
    expect(diskRunwayStatus(row({ forecastComputedFor: addDays(TODAY, -8), inDays: 30 }), 30, TODAY)).toBeNull();
    expect(diskRunwayStatus(row({ forecastComputedFor: addDays(TODAY, -8), forecastState: 'stable' }), 30, TODAY)).toBeNull();
  });

  it('a cleared forecast, or a state without a computed day, counts as no stored forecast', () => {
    expect(diskRunwayStatus(row({ forecastState: null, forecastComputedFor: null, projectedFullOn: null }), 30, TODAY)).toBeNull();
    expect(diskRunwayStatus(row({ forecastComputedFor: null, projectedFullOn: '2027-03-20' }), 30, TODAY)).toBeNull();
  });

  it('a forecast newer than the job day is counted from its own day', () => {
    const tomorrow = addDays(TODAY, 1);
    expect(diskRunwayStatus(row({ forecastComputedFor: tomorrow, inDays: 30 }), 30, TODAY))
      .toEqual({ status: 'breaching', daysUntilFull: 30 });
  });
});

describe('diskRunwayStatus on a value that is not what the columns promise', () => {
  it('throws on a day that is not a calendar day', () => {
    expect(() => diskRunwayStatus(row({ projectedFullOn: '2027-02-30' }), 30, TODAY)).toThrow(RangeError);
    expect(() => diskRunwayStatus(row({ forecastComputedFor: '03/01/2027', projectedFullOn: '2027-03-20' }), 30, TODAY)).toThrow();
    expect(() => diskRunwayStatus(row(), 30, '2027-13-01')).toThrow(RangeError);
  });

  it('throws on a state it does not know', () => {
    expect(() => diskRunwayStatus(row({ forecastState: 'shrinking' as VolumeForecastState }), 30, TODAY)).toThrow(TypeError);
  });
});

it('fillsInPhrase', () => {
  expect([21, 1, 0, -2].map(fillsInPhrase)).toEqual(['in 21 days', 'in 1 day', 'today', 'today']);
});
