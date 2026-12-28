import { describe, expect, it } from 'vitest';
import type { VolumeForecast } from '@breeze/shared';
import {
  CLEARED_FORECAST,
  ELIGIBILITY_MIN_DAYS,
  ELIGIBILITY_WINDOW_DAYS,
  FORECAST_DEVICE_CHUNK,
  isConnectionFailure,
  selectForecastVolumes,
  toStoredForecast,
  volumeForecastBasis,
  type CatalogVolume,
} from './volumeForecastRun';

const vol = (o: Partial<CatalogVolume> = {}): CatalogVolume => ({
  id: 'v-c',
  deviceId: 'd1',
  volumeKey: 'C:\\',
  mountPoint: 'C:',
  backingDevice: null,
  isOsVolume: true,
  firstRecordedOn: '2026-10-01',
  recordedDays30: 30,
  hasStoredForecast: false,
  ...o,
});
const WIN = { osType: 'windows', managed: true };
const MAC = { osType: 'macos', managed: true };

describe('constants (spec 8.4, plan decision 3)', () => {
  it('14 of the last 30 days, chunks of 50 devices', () => {
    expect(ELIGIBILITY_WINDOW_DAYS).toBe(30);
    expect(ELIGIBILITY_MIN_DAYS).toBe(14);
    expect(FORECAST_DEVICE_CHUNK).toBe(50);
  });
});

describe('selectForecastVolumes', () => {
  it('14 of the last 30 days qualifies; 13 does not', () => {
    expect(selectForecastVolumes(WIN, [vol({ recordedDays30: 14 })]).compute.map((v) => v.id)).toEqual(['v-c']);
    expect(selectForecastVolumes(WIN, [vol({ recordedDays30: 13 })]).compute).toEqual([]);
  });

  it('clears only ineligible volumes that hold a stored forecast', () => {
    const r = selectForecastVolumes(WIN, [
      vol({ id: 'a', volumeKey: 'D:\\', recordedDays30: 13, hasStoredForecast: true }),
      vol({ id: 'b', volumeKey: 'E:\\', recordedDays30: 2, hasStoredForecast: false }),
      vol({ id: 'c', recordedDays30: 30, hasStoredForecast: true }),
    ]);
    expect(r.compute.map((v) => v.id)).toEqual(['c']);
    expect(r.clear).toEqual(['a']);
  });

  it('keeps one volume per APFS container, the OS data volume', () => {
    const r = selectForecastVolumes(MAC, [
      vol({ id: 'root', volumeKey: '/', mountPoint: '/', backingDevice: 'disk3s1', isOsVolume: null, hasStoredForecast: true }),
      vol({ id: 'data', volumeKey: '/System/Volumes/Data', mountPoint: '/System/Volumes/Data', backingDevice: 'disk3s5', isOsVolume: null }),
      vol({ id: 'ext', volumeKey: '/Volumes/Backup', mountPoint: '/Volumes/Backup', backingDevice: 'disk5s1', isOsVolume: null }),
    ]);
    expect(r.compute.map((v) => v.id).sort()).toEqual(['data', 'ext']);
    expect(r.clear).toEqual(['root']);
  });

  it('a non-carrier is never stored, even when its carrier does not qualify', () => {
    const r = selectForecastVolumes(MAC, [
      vol({ id: 'root', volumeKey: '/', mountPoint: '/', backingDevice: 'disk3s1', isOsVolume: null, recordedDays30: 30, hasStoredForecast: true }),
      vol({ id: 'data', volumeKey: '/System/Volumes/Data', mountPoint: '/System/Volumes/Data', backingDevice: 'disk3s5', isOsVolume: null, recordedDays30: 13 }),
    ]);
    expect(r).toEqual({ compute: [], clear: ['root'] });
  });

  it('a parked or Quick Support device gets nothing and has every stored forecast cleared', () => {
    const r = selectForecastVolumes({ osType: 'windows', managed: false }, [
      vol({ hasStoredForecast: true }),
      vol({ id: 'v-d', volumeKey: 'D:\\', hasStoredForecast: false }),
    ]);
    expect(r).toEqual({ compute: [], clear: ['v-c'] });
  });

  it('a device with no catalog rows selects nothing', () => {
    expect(selectForecastVolumes(WIN, [])).toEqual({ compute: [], clear: [] });
  });
});

describe('toStoredForecast', () => {
  const base: VolumeForecast = {
    state: 'growing',
    paceBytesPerDay: 1073741824,
    projectedFullOn: '2027-01-14',
    earliestFullOn: '2027-01-02',
    latestFullOn: '2027-02-01',
    basisDays: 83,
    usesEstimatedHistory: false,
    needBytes1y: 1,
    needBytes3y: 2,
    daysUntilTrend: null,
  };

  it('maps every field and stamps the day and the current values', () => {
    expect(toStoredForecast(base, { totalBytes: 2e12, freeBytes: 45e9 }, '2026-12-03')).toEqual({
      forecastState: 'growing',
      paceBytesPerDay: 1073741824,
      projectedFullOn: '2027-01-14',
      earliestFullOn: '2027-01-02',
      forecastBasisDays: 83,
      forecastUsesEstimated: false,
      forecastComputedFor: '2026-12-03',
      forecastTotalBytes: 2e12,
      forecastFreeBytes: 45e9,
    });
  });

  it('an insufficient_history forecast stores its state with null pace and dates', () => {
    const f: VolumeForecast = {
      ...base,
      state: 'insufficient_history',
      paceBytesPerDay: null,
      projectedFullOn: null,
      earliestFullOn: null,
      latestFullOn: null,
      basisDays: 6,
      usesEstimatedHistory: true,
      needBytes1y: null,
      needBytes3y: null,
      daysUntilTrend: 9,
    };
    expect(toStoredForecast(f, { totalBytes: 100, freeBytes: 40 }, '2026-12-03')).toEqual({
      forecastState: 'insufficient_history',
      paceBytesPerDay: null,
      projectedFullOn: null,
      earliestFullOn: null,
      forecastBasisDays: 6,
      forecastUsesEstimated: true,
      forecastComputedFor: '2026-12-03',
      forecastTotalBytes: 100,
      forecastFreeBytes: 40,
    });
  });

  it('CLEARED_FORECAST nulls all nine columns', () => {
    expect(Object.keys(CLEARED_FORECAST).sort()).toEqual(Object.keys(toStoredForecast(base, { totalBytes: 1, freeBytes: 1 }, '2026-12-03')).sort());
    expect(Object.values(CLEARED_FORECAST).every((v) => v === null)).toBe(true);
  });
});

describe('volumeForecastBasis (the device page\'s recorded input and current size)', () => {
  const T = '2026-12-03';
  const row = (day: unknown, totalBytes: unknown = 100, freeBytes: unknown = 40) => ({ day, totalBytes, freeBytes });

  it('current is the matched device_disks size when there is one', () => {
    const r = volumeForecastBasis([row('2026-12-02'), row(T, 100, 30)], { totalBytes: 200, freeBytes: 90 }, T);
    expect(r.current).toEqual({ totalBytes: 200, freeBytes: 90 });
  });

  it('else the latest row, today\'s included, whatever order the rows come in', () => {
    const r = volumeForecastBasis([row(T, 100, 30), row('2026-12-02', 100, 35)], undefined, T);
    expect(r.current).toEqual({ totalBytes: 100, freeBytes: 30 });
  });

  it('else zero', () => {
    expect(volumeForecastBasis([], undefined, T)).toEqual({ recorded: [], current: { totalBytes: 0, freeBytes: 0 } });
  });

  it('records completed days inside the lookback only, ascending', () => {
    const r = volumeForecastBasis([row(T), row('2026-12-01'), row('2026-09-04'), row('2026-09-03')], undefined, T);
    expect(r.recorded.map((x) => x.day)).toEqual(['2026-09-04', '2026-12-01']);
  });

  it.each([
    ['a Date day', row(new Date('2026-12-01T00:00:00Z'))],
    ['a malformed day', row('2026-12-1')],
    ['bigint bytes as a string', row('2026-12-01', '100')],
    ['non-finite free bytes', row('2026-12-01', 100, Number.NaN)],
    ['null total bytes', row('2026-12-01', null)],
  ])('throws on %s', (_what, bad) => {
    expect(() => volumeForecastBasis([row('2026-12-02'), bad], undefined, T)).toThrow(TypeError);
  });
});

describe('isConnectionFailure (a database that is down fails the org, not one volume)', () => {
  const withCode = (code: string) => Object.assign(new Error('x'), { code });
  it.each([['08006'], ['08001'], ['57P01'], ['53300'], ['CONNECTION_CLOSED'], ['CONNECT_TIMEOUT'], ['ECONNREFUSED']])(
    '%s is a connection failure', (code) => {
      expect(isConnectionFailure(withCode(code))).toBe(true);
    },
  );
  it('looks through a query error to its cause', () => {
    expect(isConnectionFailure(new Error('Failed query', { cause: withCode('57P01') }))).toBe(true);
  });
  it.each([['23505'], ['P0001'], ['55P03'], ['57014'], ['42P01']])('%s is one statement\'s failure', (code) => {
    expect(isConnectionFailure(withCode(code))).toBe(false);
  });
  it('an error with no code is not', () => {
    expect(isConnectionFailure(new TypeError('bad value'))).toBe(false);
    expect(isConnectionFailure('string')).toBe(false);
  });
});
