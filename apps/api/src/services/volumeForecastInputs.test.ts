import { describe, expect, it } from 'vitest';
import { addDays, daysBetween, forecastVolume } from './volumeForecast';
import {
  apfsContainerOf,
  buildForecastInput,
  legacyFreeBytes,
  pickForecastCarriers,
  resolveSystemVolume,
} from './volumeForecastInputs';

const GiB = 2 ** 30;
const TODAY = '2026-12-03';

interface Vol {
  id: string;
  volumeKey: string;
  mountPoint: string;
  backingDevice: string | null;
  isOsVolume: boolean | null;
}

function v(volumeKey: string, isOsVolume: boolean | null, backingDevice: string | null = null, id = `id:${volumeKey}`): Vol {
  return { id, volumeKey, mountPoint: volumeKey, backingDevice, isOsVolume };
}

describe('resolveSystemVolume (spec §6.5)', () => {
  it('picks the flagged OS volume, else the OS root by key', () => {
    expect(resolveSystemVolume([v('D:\\', true), v('C:\\', null)], 'windows')?.volumeKey).toBe('D:\\');
    expect(resolveSystemVolume([v('D:\\', null), v('C:\\', null)], 'windows')?.volumeKey).toBe('C:\\');
    expect(resolveSystemVolume([v('/data', null), v('/', null)], 'linux')?.volumeKey).toBe('/');
    expect(resolveSystemVolume([v('/', null), v('/System/Volumes/Data', null)], 'macos')?.volumeKey).toBe('/System/Volumes/Data');
    expect(resolveSystemVolume([v('/', null)], 'macos')?.volumeKey).toBe('/');
    expect(resolveSystemVolume([v('D:\\', null)], 'windows')).toBeNull();
  });

  it('takes the first flagged volume in input order', () => {
    expect(resolveSystemVolume([v('E:\\', true), v('D:\\', true)], 'windows')?.volumeKey).toBe('E:\\');
  });

  it('a flag of false is not a flag of true, and an empty catalog has no system volume', () => {
    expect(resolveSystemVolume([v('C:\\', false)], 'windows')?.volumeKey).toBe('C:\\');
    expect(resolveSystemVolume([], 'windows')).toBeNull();
    expect(resolveSystemVolume([v('/data', null)], 'linux')).toBeNull();
  });

  it('an unknown OS type uses the POSIX root', () => {
    expect(resolveSystemVolume([v('C:\\', null), v('/', null)], null)?.volumeKey).toBe('/');
    expect(resolveSystemVolume([v('C:\\', null), v('/', null)], 'freebsd')?.volumeKey).toBe('/');
  });

  it('returns the caller\'s own object', () => {
    const vols = [v('C:\\', null)];
    expect(resolveSystemVolume(vols, 'windows')).toBe(vols[0]);
  });
});

describe('apfsContainerOf', () => {
  it.each([
    ['disk3s5', 'disk3'],
    ['/dev/disk3s1s1', 'disk3'],
    ['/dev/disk10s2', 'disk10'],
    ['disk3', null],
    ['/dev/sda1', null],
    ['', null],
    [null, null],
    ['/dev/disk3s', null],
    ['/Volumes/disk3s5', null],
    ['/dev/disk3s5 ', null],
  ] as Array<[string | null, string | null]>)('apfsContainerOf(%j) = %j', (input, out) => {
    expect(apfsContainerOf(input)).toBe(out);
  });
});

describe('pickForecastCarriers (spec §8.4)', () => {
  it('one carrier per APFS container: the Data volume internally, the shortest mount point on an external disk', () => {
    const vols = [
      v('/System/Volumes/Data', null, '/dev/disk3s5', 'data'),
      v('/', null, '/dev/disk3s1s1', 'root'),
      v('/System/Volumes/VM', null, 'disk3s6', 'vm'),
      v('/Volumes/Backup 2', null, '/dev/disk5s2', 'backup2'),
      v('/Volumes/Backup', null, '/dev/disk5s1', 'backup'),
      v('/Volumes/USB', null, null, 'usb'),
    ];
    const m = pickForecastCarriers(vols, 'macos');
    expect(Object.fromEntries(m)).toEqual({
      data: 'data', root: 'data', vm: 'data',
      backup: 'backup', backup2: 'backup',
      usb: 'usb',
    });
  });

  it('a flagged OS volume carries its container on a Mac', () => {
    const vols = [
      v('/System/Volumes/Data', null, 'disk3s5', 'data'),
      v('/', true, 'disk3s1s1', 'root'),
    ];
    expect(Object.fromEntries(pickForecastCarriers(vols, 'macos'))).toEqual({ data: 'root', root: 'root' });
  });

  it('a single-volume Mac: / carries its container (P6)', () => {
    const vols = [v('/', null, 'disk1s1', 'root'), v('/System/Volumes/VM', null, 'disk1s4', 'vm')];
    expect(Object.fromEntries(pickForecastCarriers(vols, 'macos'))).toEqual({ root: 'root', vm: 'root' });
  });

  it('equal mount point lengths are settled by volume key', () => {
    const vols = [v('/Volumes/BBB', null, 'disk6s2', 'b'), v('/Volumes/AAA', null, 'disk6s1', 'a')];
    expect(Object.fromEntries(pickForecastCarriers(vols, 'macos'))).toEqual({ a: 'a', b: 'a' });
  });

  it('the carrier is chosen by mount point, not by volume key', () => {
    const long = { ...v('/a', null, 'disk7s1', 'long'), mountPoint: '/Volumes/LongName' };
    const short = { ...v('/zzzzzzzz', null, 'disk7s2', 'short'), mountPoint: '/Volumes/S' };
    expect(Object.fromEntries(pickForecastCarriers([long, short], 'macos'))).toEqual({ long: 'short', short: 'short' });
  });

  it('outside macOS every volume carries its own forecast', () => {
    const win = [v('C:\\', true, 'disk3s1', 'c'), v('D:\\', null, 'disk3s2', 'd')];
    expect(Object.fromEntries(pickForecastCarriers(win, 'windows'))).toEqual({ c: 'c', d: 'd' });
    const linux = [v('/', null, 'disk3s1', 'root'), v('/home', null, 'disk3s2', 'home')];
    expect(Object.fromEntries(pickForecastCarriers(linux, 'linux'))).toEqual({ root: 'root', home: 'home' });
    expect(pickForecastCarriers([], 'macos').size).toBe(0);
  });
});

/** Linear series over completed days ending yesterday, in bytes in use. */
function linear(days: number, start: number, slope: number): Array<{ day: string; inUse: number }> {
  return Array.from({ length: days }, (_, i) => ({
    day: addDays(TODAY, -(days - i)),
    inUse: Math.round((start + slope * i) * GiB),
  }));
}

function legacyThenRecorded(days: number, legacyDays: number) {
  const total = 238 * GiB;
  const s = linear(days, 120, 0.5);
  const legacy = s.slice(0, legacyDays).map((p) => ({ day: p.day, freeBytes: total - p.inUse }));
  const recorded = s.slice(legacyDays).map((p) => ({ day: p.day, totalBytes: total, freeBytes: total - p.inUse }));
  return { legacy, recorded, totalBytes: total, freeBytes: total - s[s.length - 1]!.inUse, today: TODAY };
}

describe('buildForecastInput (spec §6.5, §8.1)', () => {
  it('60 legacy days + 5 recorded days: legacy fills in and the forecast is flagged estimated (§8.5)', () => {
    const args = legacyThenRecorded(65, 60);
    const fi = buildForecastInput(args);
    expect(fi.points).toHaveLength(65);
    expect(fi.points.filter((p) => p.estimated)).toHaveLength(60);
    const f = forecastVolume(fi);
    expect(f).toMatchObject({ state: 'growing', usesEstimatedHistory: true, basisDays: 65 });
    expect(f.paceBytesPerDay! / GiB).toBeCloseTo(0.5, 6);
    expect(Math.abs(daysBetween('2027-05-24', f.projectedFullOn!))).toBeLessThanOrEqual(1);
  });

  it('60 legacy days + 30 recorded days: legacy is ignored (§8.5)', () => {
    const args = legacyThenRecorded(90, 60);
    const fi = buildForecastInput(args);
    expect(fi.points).toHaveLength(30);
    expect(fi.points.every((p) => !p.estimated)).toBe(true);
    const f = forecastVolume(fi);
    expect(f).toMatchObject({ state: 'growing', usesEstimatedHistory: false, basisDays: 30 });
    expect(f.paceBytesPerDay! / GiB).toBeCloseTo(0.5, 6);
    expect(Math.abs(daysBetween('2027-04-29', f.projectedFullOn!))).toBeLessThanOrEqual(1);
  });

  it('a legacy day on or after the first recorded day is dropped, and legacy in-use uses today\'s capacity', () => {
    const fi = buildForecastInput({
      recorded: [
        { day: '2026-11-30', totalBytes: 250 * GiB, freeBytes: 50 * GiB },
        { day: '2026-11-28', totalBytes: 250 * GiB, freeBytes: 60 * GiB },
      ],
      legacy: [
        { day: '2026-11-29', freeBytes: 1 * GiB },   // after the first recorded day: dropped
        { day: '2026-11-28', freeBytes: 2 * GiB },   // on the first recorded day: dropped
        { day: '2026-11-27', freeBytes: 310 * GiB },
        { day: '2026-11-26', freeBytes: 320 * GiB },
      ],
      totalBytes: 500 * GiB,                          // the drive was replaced: legacy uses this
      freeBytes: 300 * GiB,
      today: TODAY,
    });
    expect(fi).toEqual({
      points: [
        { day: '2026-11-26', inUseBytes: 180 * GiB, estimated: true },
        { day: '2026-11-27', inUseBytes: 190 * GiB, estimated: true },
        { day: '2026-11-28', inUseBytes: 190 * GiB, estimated: false },
        { day: '2026-11-30', inUseBytes: 200 * GiB, estimated: false },
      ],
      totalBytes: 500 * GiB,
      freeBytes: 300 * GiB,
      today: TODAY,
    });
  });

  it('drops a legacy day whose estimated free space exceeds today\'s capacity, rather than feeding negative in-use space', () => {
    // The disk was replaced by a smaller one (or the estimate is off): 120 GiB free on a 100 GiB drive
    // would read as −20 GiB in use. Dropped, not clamped: a zero would read as a real observation.
    const fi = buildForecastInput({
      recorded: [],
      legacy: [
        { day: '2026-11-01', freeBytes: 120 * GiB },
        { day: '2026-11-02', freeBytes: 100 * GiB },   // exactly the capacity: 0 in use, kept
        { day: '2026-11-03', freeBytes: 100 * GiB + 1 }, // one byte over: dropped
        { day: '2026-11-04', freeBytes: 30 * GiB },
      ],
      totalBytes: 100 * GiB, freeBytes: 20 * GiB, today: TODAY,
    });
    expect(fi.points).toEqual([
      { day: '2026-11-02', inUseBytes: 0, estimated: true },
      { day: '2026-11-04', inUseBytes: 70 * GiB, estimated: true },
    ]);
    expect(fi.points.every((p) => p.inUseBytes >= 0)).toBe(true);
  });

  it('a smaller replacement disk does not bend the pace through negative legacy days', () => {
    // 60 legacy days of a 500 GiB disk with 400+ GiB free, then a 238 GiB disk: every legacy day
    // estimates more free space than today's capacity, so none joins the forecast.
    const recorded = Array.from({ length: 5 }, (_, i) => ({
      day: addDays(TODAY, -(5 - i)), totalBytes: 238 * GiB, freeBytes: (100 - i) * GiB,
    }));
    const legacy = Array.from({ length: 60 }, (_, i) => ({ day: addDays(TODAY, -(65 - i)), freeBytes: (450 - i) * GiB }));
    const fi = buildForecastInput({ recorded, legacy, totalBytes: 238 * GiB, freeBytes: 95 * GiB, today: TODAY });
    expect(fi.points.some((p) => p.estimated)).toBe(false);
    expect(forecastVolume(fi).state).toBe('insufficient_history');
  });

  it('with no recorded days, every legacy day is used', () => {
    const fi = buildForecastInput({
      recorded: [],
      legacy: [{ day: '2026-11-02', freeBytes: 10 * GiB }, { day: '2026-11-01', freeBytes: 20 * GiB }],
      totalBytes: 100 * GiB, freeBytes: 5 * GiB, today: TODAY,
    });
    expect(fi.points).toEqual([
      { day: '2026-11-01', inUseBytes: 80 * GiB, estimated: true },
      { day: '2026-11-02', inUseBytes: 90 * GiB, estimated: true },
    ]);
  });

  it('legacy is added at 13 recorded weekly differences and ignored at 14', () => {
    // Consecutive days pair from a gap of 5 (7 − 2): 18 recorded days give 13 weekly differences, 19 give 14.
    const at13 = buildForecastInput(legacyThenRecorded(78, 60));
    expect(at13.points.some((p) => p.estimated)).toBe(true);
    const at14 = buildForecastInput(legacyThenRecorded(79, 60));
    expect(at14.points.some((p) => p.estimated)).toBe(false);
    expect(at14.points).toHaveLength(19);
  });

  it('a recorded row dated today does not count towards the weekly differences', () => {
    // 19 completed days would be enough; 18 completed plus today is not.
    const args = legacyThenRecorded(78, 60);
    const withToday = {
      ...args,
      recorded: [...args.recorded, { day: TODAY, totalBytes: 238 * GiB, freeBytes: 10 * GiB }],
    };
    expect(buildForecastInput(withToday).points.some((p) => p.estimated)).toBe(true);
  });
});

describe('legacyFreeBytes (spec §6.5)', () => {
  it.each([
    [100, 50, 100 * GiB],
    [100, 80, 25 * GiB],
    [100, 100, 0],
    [100, 1, 9900 * GiB],
    [100, 0.5, null],
    [0, 50, null],
    [-5, 50, null],
    [100, 101, null],
    [NaN, 50, null],
    [100, NaN, null],
    [Infinity, 50, null],
  ] as Array<[number, number, number | null]>)('legacyFreeBytes(%s, %s) = %s', (used, pct, out) => {
    expect(legacyFreeBytes(used, pct)).toBe(out);
  });

  it('returns whole bytes', () => {
    expect(Number.isInteger(legacyFreeBytes(1.234, 33.3))).toBe(true);
  });
});
