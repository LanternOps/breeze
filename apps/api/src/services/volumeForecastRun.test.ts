import { describe, expect, it } from 'vitest';
import type { VolumeForecast } from '@breeze/shared';
import {
  CLEARED_FORECAST,
  ELIGIBILITY_MIN_DAYS,
  ELIGIBILITY_WINDOW_DAYS,
  FORECAST_DEVICE_CHUNK,
  selectForecastVolumes,
  toStoredForecast,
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
