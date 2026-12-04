import { describe, expect, it } from 'vitest';
import {
  buildStorageSection,
  DAYS_PER_MONTH,
  FASTEST_GROWERS_CAP,
  formatPacePerMonth,
  formatStorageBytes,
  MAX_FORECAST_LAG_DAYS,
  STORAGE_LIST_CAP,
  storageFullDateLabel,
  type StoredVolumeForecast,
} from './hardwareLifecycleStorage';

const today = '2026-12-03';
const GIB = 2 ** 30;

let seq = 0;
function row(over: Partial<StoredVolumeForecast> = {}): StoredVolumeForecast {
  seq += 1;
  return {
    volumeId: `vol-${seq}`,
    deviceId: `dev-${seq}`,
    deviceName: `SRV-${String(seq).padStart(3, '0')}`,
    site: 'Main office',
    mountPoint: 'D:',
    forecastState: 'growing',
    paceBytesPerDay: 1e9,
    projectedFullOn: '2027-01-14',
    forecastUsesEstimated: false,
    forecastComputedFor: today,
    forecastTotalBytes: 256e9,
    forecastFreeBytes: 56e9,
    ...over,
  };
}

describe('buildStorageSection', () => {
  it('nothing stored: no day, empty lists, zero totals', () => {
    expect(buildStorageSection([], today)).toEqual({
      forecastsComputedFor: null,
      within90: [],
      within180: [],
      fastestGrowers: [],
      totals: { within90: 0, within180: 0, fastestGrowers: 0 },
      gatheringCount: 0,
    });
  });

  it('only insufficient_history rows: counts them as gathering and still states the day', () => {
    const rows = [1, 2, 3].map(() =>
      row({ forecastState: 'insufficient_history', paceBytesPerDay: null, projectedFullOn: null }),
    );
    const s = buildStorageSection(rows, today);
    expect(s.gatheringCount).toBe(3);
    expect(s.forecastsComputedFor).toBe(today);
    expect(s.within90).toEqual([]);
    expect(s.within180).toEqual([]);
    expect(s.fastestGrowers).toEqual([]);
  });

  it('bands growing rows at day 90 and day 180 with no row in two lists', () => {
    const r1 = row({ projectedFullOn: '2026-12-20' });
    const r2 = row({ projectedFullOn: '2027-03-03' }); // day 90
    const r3 = row({ projectedFullOn: '2027-03-04' }); // day 91
    const r4 = row({ projectedFullOn: '2027-06-01' }); // day 180
    const r5 = row({ projectedFullOn: '2027-06-02' }); // day 181
    const s = buildStorageSection([r5, r4, r3, r2, r1], today);
    expect(s.within90.map((r) => r.volumeId)).toEqual([r1.volumeId, r2.volumeId]);
    expect(s.within180.map((r) => r.volumeId)).toEqual([r3.volumeId, r4.volumeId]);
    expect(s.fastestGrowers.map((r) => r.volumeId)).toEqual([r5.volumeId]);
    const all = [...s.within90, ...s.within180, ...s.fastestGrowers].map((r) => r.volumeId);
    expect(new Set(all).size).toBe(all.length);
  });

  it('variable and stale rows are in no list; stable needs a positive pace beyond three years', () => {
    const variable = row({ forecastState: 'variable', projectedFullOn: null });
    const stale = row({ forecastState: 'stale', paceBytesPerDay: null, projectedFullOn: null });
    const stableZero = row({ forecastState: 'stable', paceBytesPerDay: 0, projectedFullOn: null });
    const stableNeg = row({ forecastState: 'stable', paceBytesPerDay: -1e8, projectedFullOn: null });
    // 56e9 free at 1e7 a day is 5600 days: beyond three years at the stored pace.
    const stableSlow = row({ forecastState: 'stable', paceBytesPerDay: 1e7, projectedFullOn: null });
    // 56e9 free at 1e9 a day is 56 days: a "stable" (noisy) drive whose median would
    // fill within three years. "beyond 3 years" would be false for it, so it is not listed.
    const stableNoisy = row({ forecastState: 'stable', paceBytesPerDay: 1e9, projectedFullOn: null });
    const s = buildStorageSection([variable, stale, stableZero, stableNeg, stableSlow, stableNoisy], today);
    expect(s.within90).toEqual([]);
    expect(s.within180).toEqual([]);
    expect(s.fastestGrowers.map((r) => r.volumeId)).toEqual([stableSlow.volumeId]);
    expect(s.fastestGrowers[0]!.projectedFullOn).toBeNull();
    expect(s.gatheringCount).toBe(0);
  });

  it('a stable row never carries a stored date into the report', () => {
    const s = buildStorageSection([row({ forecastState: 'stable', paceBytesPerDay: 1e7, projectedFullOn: '2027-01-14' })], today);
    expect(s.fastestGrowers).toHaveLength(1);
    expect(s.fastestGrowers[0]!.projectedFullOn).toBeNull();
    expect(s.within90).toEqual([]);
  });

  it('a stable row is listed only when it lasts beyond 1095 days at its pace', () => {
    const atHorizon = row({ forecastState: 'stable', paceBytesPerDay: 1e7, forecastFreeBytes: 1095 * 1e7, projectedFullOn: null });
    const beyond = row({ forecastState: 'stable', paceBytesPerDay: 1e7, forecastFreeBytes: 1096 * 1e7, projectedFullOn: null });
    const s = buildStorageSection([atHorizon, beyond], today);
    expect(s.fastestGrowers.map((r) => r.volumeId)).toEqual([beyond.volumeId]);
  });

  it('a growing row with no growth or no size is in no list and no total', () => {
    const s = buildStorageSection([
      row({ paceBytesPerDay: 0 }),
      row({ paceBytesPerDay: -1e8 }),
      row({ forecastTotalBytes: 0 }),
    ], today);
    expect([...s.within90, ...s.within180, ...s.fastestGrowers]).toEqual([]);
    expect(s.totals).toEqual({ within90: 0, within180: 0, fastestGrowers: 0 });
  });

  it('orders lists by projected date then device name, growers by pace descending', () => {
    const b = row({ deviceName: 'B-HOST', projectedFullOn: '2027-01-01' });
    const a = row({ deviceName: 'a-host', projectedFullOn: '2027-01-01' });
    const early = row({ deviceName: 'Z-HOST', projectedFullOn: '2026-12-10' });
    const slow = row({ projectedFullOn: '2028-01-01', paceBytesPerDay: 1e8, forecastFreeBytes: 1e12 });
    const fast = row({ projectedFullOn: '2028-06-01', paceBytesPerDay: 5e8, forecastFreeBytes: 1e12 });
    const s = buildStorageSection([b, slow, a, fast, early], today);
    expect(s.within90.map((r) => r.deviceName)).toEqual(['Z-HOST', 'a-host', 'B-HOST']);
    expect(s.fastestGrowers.map((r) => r.volumeId)).toEqual([fast.volumeId, slow.volumeId]);
  });

  it('caps each list and keeps the full count in totals', () => {
    const due = Array.from({ length: 30 }, () => row({ projectedFullOn: '2027-01-01' }));
    const growers = Array.from({ length: 12 }, () => row({ projectedFullOn: '2028-01-01' }));
    const s = buildStorageSection([...due, ...growers], today);
    expect(STORAGE_LIST_CAP).toBe(25);
    expect(FASTEST_GROWERS_CAP).toBe(10);
    expect(s.within90).toHaveLength(25);
    expect(s.totals.within90).toBe(30);
    expect(s.fastestGrowers).toHaveLength(10);
    expect(s.totals.fastestGrowers).toBe(12);
  });

  it('computes space in use and the one- and three-year need from the stored size', () => {
    const s = buildStorageSection(
      [row({ forecastTotalBytes: 256e9, forecastFreeBytes: 56e9, paceBytesPerDay: 1e9, forecastUsesEstimated: true })],
      today,
    );
    const r = s.within90[0]!;
    expect(r.inUseBytes).toBe(200e9);
    expect(r.totalBytes).toBe(256e9);
    expect(r.needBytes1y).toBe(565e9);
    expect(r.needBytes3y).toBe(1295e9);
    expect(r.estimated).toBe(true);
    const n = buildStorageSection([row({ forecastUsesEstimated: null })], today);
    expect(n.within90[0]!.estimated).toBe(false);
  });

  it('skips a growing row missing a value it needs instead of throwing', () => {
    const rows = [
      row({ forecastTotalBytes: null }),
      row({ forecastFreeBytes: null }),
      row({ paceBytesPerDay: null }),
      row({ projectedFullOn: null }),
      row({ paceBytesPerDay: Number.NaN }),
    ];
    const s = buildStorageSection(rows, today);
    expect(s.within90).toEqual([]);
    expect(s.totals).toEqual({ within90: 0, within180: 0, fastestGrowers: 0 });
  });

  it('forecastsComputedFor is the newest computed day across rows', () => {
    const s = buildStorageSection(
      [row({ forecastComputedFor: '2026-12-01' }), row({ forecastComputedFor: '2026-12-02' }), row({ forecastComputedFor: null })],
      today,
    );
    expect(s.forecastsComputedFor).toBe('2026-12-02');
  });

  it('leaves out a row more than seven days behind the newest, everywhere', () => {
    expect(MAX_FORECAST_LAG_DAYS).toBe(7);
    const fresh = row({ forecastComputedFor: '2026-12-03' });
    const threeBehind = row({ forecastComputedFor: '2026-11-30' });
    const sevenBehind = row({ forecastComputedFor: '2026-11-26' });
    const eightBehind = row({ forecastComputedFor: '2026-11-25' });
    const eightBehindGathering = row({ forecastState: 'insufficient_history', forecastComputedFor: '2026-11-25' });
    const eightBehindGrower = row({ forecastComputedFor: '2026-11-25', projectedFullOn: '2028-01-01' });
    const s = buildStorageSection([fresh, threeBehind, sevenBehind, eightBehind, eightBehindGathering, eightBehindGrower], today);
    const ids = s.within90.map((r) => r.volumeId);
    expect(ids).toContain(fresh.volumeId);
    expect(ids).toContain(threeBehind.volumeId);
    expect(ids).toContain(sevenBehind.volumeId);
    expect(ids).not.toContain(eightBehind.volumeId);
    expect(s.totals.within90).toBe(3);
    expect(s.fastestGrowers).toEqual([]);
    expect(s.totals.fastestGrowers).toBe(0);
    expect(s.gatheringCount).toBe(0);
  });

  it('when every row is old, still states their day and bands a past date as due', () => {
    const s = buildStorageSection([row({ forecastComputedFor: '2026-11-01', projectedFullOn: '2026-11-20' })], today);
    expect(s.forecastsComputedFor).toBe('2026-11-01');
    expect(s.within90).toHaveLength(1);
    expect(storageFullDateLabel(s.within90[0]!.projectedFullOn, today)).toBe('now');
  });

  it('serialises to finite JSON numbers and YYYY-MM-DD strings', () => {
    const s = buildStorageSection(
      [row(), row({ projectedFullOn: '2027-04-01' }), row({ projectedFullOn: '2028-04-01', forecastFreeBytes: 1e12 })],
      today,
    );
    const parsed = JSON.parse(JSON.stringify(s)) as typeof s;
    expect(parsed).toEqual(s);
    expect(parsed.forecastsComputedFor).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    for (const r of [...parsed.within90, ...parsed.within180, ...parsed.fastestGrowers]) {
      for (const k of ['totalBytes', 'inUseBytes', 'paceBytesPerDay', 'needBytes1y', 'needBytes3y'] as const) {
        expect(typeof r[k]).toBe('number');
        expect(Number.isFinite(r[k])).toBe(true);
      }
      if (r.projectedFullOn !== null) expect(r.projectedFullOn).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(typeof r.estimated).toBe('boolean');
    }
    for (const k of ['within90', 'within180', 'fastestGrowers'] as const) expect(typeof parsed.totals[k]).toBe('number');
    expect(typeof parsed.gatheringCount).toBe('number');
  });
});

describe('formatters', () => {
  it('formatStorageBytes: binary GB, TB above 1024 GB, one decimal, no trailing .0', () => {
    expect(formatStorageBytes(238 * GIB)).toBe('238 GB');
    expect(formatStorageBytes(8e12)).toBe('7.3 TB');
    expect(formatStorageBytes(2 * 1024 * GIB)).toBe('2 TB');
    expect(formatStorageBytes(1023 * GIB)).toBe('1023 GB');
    expect(formatStorageBytes(1.5 * GIB)).toBe('1.5 GB');
  });

  it('formatPacePerMonth', () => {
    expect(DAYS_PER_MONTH).toBe(30.4375);
    expect(formatPacePerMonth((4.2 * GIB) / DAYS_PER_MONTH)).toBe('+4.2 GB/month');
    expect(formatPacePerMonth((2.5 * 1024 * GIB) / DAYS_PER_MONTH)).toBe('+2.5 TB/month');
  });

  it('storageFullDateLabel', () => {
    expect(storageFullDateLabel('2027-01-14', today)).toBe('14 Jan 2027 (in 42 days)');
    expect(storageFullDateLabel('2026-12-04', today)).toBe('4 Dec 2026 (in 1 day)');
    expect(storageFullDateLabel('2027-03-03', today)).toBe('3 Mar 2027 (in 90 days)');
    expect(storageFullDateLabel('2027-03-04', today)).toBe('Mar 2027');
    expect(storageFullDateLabel('2027-09-01', today)).toBe('Sep 2027');
    expect(storageFullDateLabel('2026-11-30', today)).toBe('now');
    expect(storageFullDateLabel('2026-12-03', today)).toBe('now');
    expect(storageFullDateLabel(null, today)).toBe('beyond 3 years');
    // A corrupt stored value is shown as stored, never as a reassurance.
    expect(storageFullDateLabel('2027-02-30', today)).toBe('2027-02-30');
  });

  it('buildStorageSection refuses a today that is not a real day', () => {
    expect(() => buildStorageSection([], '')).toThrow(RangeError);
    expect(() => buildStorageSection([], '2026-02-30')).toThrow(RangeError);
  });
});
