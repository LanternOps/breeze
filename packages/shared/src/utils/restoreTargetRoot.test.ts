import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  classifyRestoreTarget,
  isVolumeRootRestoreTarget,
  measureRestoreTargetWork,
  type RestoreTargetClass,
  type RestoreTargetHost,
} from './restoreTargetRoot';

describe('isVolumeRootRestoreTarget (#12638)', () => {
  it.each([
    'C:\\', 'c:\\', 'C:', 'C:/', ' C:\\ ', 'C:\\.', 'C:\\Users\\..', 'C:\\ ', 'C:\\...',
    '/', '//', '/.', '/home/..', '/./',
    '\\\\?\\C:\\', '\\\\.\\C:\\', '//?/C:/', '\\??\\C:\\',
    '\\\\server\\share', '\\\\server\\share\\', '//server/share/',
    '\\\\?\\UNC\\server\\share\\',
    '\\\\?\\Volume{0b6f8f8e-1111-2222-3333-444455556666}\\',
    '\\\\?\\GLOBALROOT\\Device\\HarddiskVolume3\\',
    '\\\\?\\GLOBALROOT\\??\\C:\\', '\\\\?\\GLOBALROOT\\DosDevices\\C:\\', '\\\\.\\Global\\C:\\',
    '\\\\?\\GLOBALROOT\\Device\\Mup\\srv\\share\\',
    '\\\\?\\GLOBALROOT\\Device\\LanmanRedirector\\srv\\share\\restore',
    '\\\\.\\GLOBALROOT\\Device\\HarddiskVolume3\\..\\Mup\\srv\\share',
    '\\\\.\\x\\..\\C:\\', '\\\\?\\SomeOtherDevice\\restore',
    // The whole target is trimmed first: conservative for the forms (\\?\,
    // \??\) where a trailing space could name a real folder.
    '\\\\?\\C:\\ ',
    // A server with no share.
    '//server',
  ])('%j is a volume root', (target) => {
    expect(isVolumeRootRestoreTarget(target)).toBe(true);
  });

  it.each([
    '', '   ', '/...', '/a ', 'C:\\restore', 'D:\\Restored\\', 'C:/restore', '/var/restore', '/restore/.',
    '\\\\?\\C:\\restore', '\\\\server\\share\\restore',
    '\\\\?\\Volume{0b6f8f8e-1111-2222-3333-444455556666}\\restore',
    '\\\\?\\GLOBALROOT\\Device\\HarddiskVolume3\\restore',
    '\\\\?\\GLOBALROOT\\Device\\HarddiskVolumeShadowCopy2\\restore',
    'restore', 'C:restore',
  ])('%j is not a volume root', (target) => {
    expect(isVolumeRootRestoreTarget(target)).toBe(false);
  });
});

// #12747: on a device known to run Linux the macOS reading does not count.
describe('isVolumeRootRestoreTarget with the OS of the device (#12747)', () => {
  it.each([['linux', false], ['macos', true], ['windows', true], ['', true], [null, true], [undefined, true]])(
    '/Volumes/restore on %j', (osType, expected) => {
      for (const target of ['/Volumes/restore', '/volumes/restore/', '/System/Volumes/Data']) {
        expect(isVolumeRootRestoreTarget(target, osType)).toBe(expected);
      }
    },
  );

  it.each(['/', '//./', '/home/..', '/proc/1/root', 'C:\\', '//server/share', '\\\\?\\C:\\'])('%j needs it on Linux too', (target) => {
    expect(isVolumeRootRestoreTarget(target, 'linux')).toBe(true);
  });
});

// Strix on #12654: the trailing dot/space trim was an end-anchored regex that
// retried at every offset, quadratic on a long run followed by another character.
describe('isVolumeRootRestoreTarget cost (#12654)', () => {
  const cases: Array<[string, (n: number) => string]> = [
    ['spaces then a letter', (n) => `C:\\${' '.repeat(n)}x`],
    ['dots then a letter', (n) => `C:\\${'.'.repeat(n)}x`],
    ['mixed dots and spaces', (n) => `C:\\${'. '.repeat(n / 2)}x`],
    ['device-path win32 form', (n) => `\\\\.\\C:\\${' '.repeat(n)}x`],
    // #12671: the separator-insensitive device prefix, the POSIX reading
    // (split on / only), share and device-volume forms and the macOS rule.
    ['NT prefix with forward slashes', (n) => `/??/C:/${'a/'.repeat(n / 2)}x`],
    ['long run of separators', (n) => `/${'/'.repeat(n)}x`],
    ['long chain of parents', (n) => `/x${'/..'.repeat(n / 3)}/y`],
    ['backslashes in a POSIX name', (n) => `/x${'\\'.repeat(n)}/..`],
    ['device prefix then a long tail', (n) => `//./${'.\\'.repeat(n / 2)}x`],
    ['share then a long tail', (n) => `\\\\srv\\share${'\\. '.repeat(n / 3)}x`],
    ['GLOBALROOT then parents', (n) => `\\\\?\\GLOBALROOT\\Device\\HarddiskVolume3${'\\x\\..'.repeat(n / 5)}`],
    ['data volume prefix then a long tail', (n) => `/System/Volumes/Data/${'a/'.repeat(n / 2)}x`],
    ['mount points within mount points', (n) => `/Volumes/x${'/Volumes/x'.repeat(n / 10)}/y`],
    ['data volume paths within mount points', (n) => `${'/Volumes/x/System/Volumes/Data'.repeat(n / 30)}/y`],
    ['colons after a drive', (n) => `C:\\${'a:'.repeat(n / 2)}x`],
    // The trim loop scans the whole run only when the segment is not the last.
    ['dots then a segment', (n) => `C:\\${'.'.repeat(n)}\\x`],
    ['spaces then a segment', (n) => `C:\\${' '.repeat(n)}\\x`],
    ['whitespace around a target', (n) => `${' '.repeat(n / 2)}C:\\x${' '.repeat(n / 2)}`],
    ['a long tail under /proc', (n) => `/proc/self/root/${'a/'.repeat(n / 2)}x`],
  ];

  // Counts the work the classifier does (path segments resolved, characters
  // scanned by the trailing trim) instead of timing it, so a busy runner
  // cannot change the result (#14422).
  it.each(cases)('%s scales linearly', (_name, build) => {
    const small = measureRestoreTargetWork(build(50_000));
    const large = measureRestoreTargetWork(build(200_000));
    expect(small).toBeGreaterThan(0);
    // At 4x the input, linear work is about 4x; quadratic work is about 16x.
    expect(large, `work units: 50k=${small}, 200k=${large}`).toBeLessThanOrEqual(small * 6);
    // And bounded per character, whatever the shape.
    expect(large, `work units at 200k=${large}`).toBeLessThanOrEqual(200_000 * 4);
  });

  // The counts above only see the work the meter counts. This is the coarse
  // end-to-end guard on each exported entry point: one call on the largest
  // input must finish under a ceiling far above any observed time (200
  // calls per case under load: min 0.05 ms, median 2.4 ms, max 23.5 ms), so
  // only a catastrophic regression, counted or not, can trip it. No ratios
  // between sizes: those were the flaky part (#14422).
  const CEILING_MS = 2000;
  it.each(cases)('%s: exported functions finish under the ceiling at 200k', (_name, build) => {
    const input = build(200_000);
    for (const run of [() => isVolumeRootRestoreTarget(input), () => classifyRestoreTarget(input)]) {
      const start = performance.now();
      run();
      expect(performance.now() - start).toBeLessThan(CEILING_MS);
    }
  });

  it.each(['.', ' '])('trim scans every character of a %j run', (ch) => {
    const work = measureRestoreTargetWork(`C:\\${ch.repeat(50_000)}\\x`);
    expect(work).toBeGreaterThanOrEqual(50_000);
  });

  it('pins the meter to a known count', () => {
    // Segments '', a, b: 3 scanned for colons, 3 resolved, 2 trim steps.
    expect(measureRestoreTargetWork('C:\\a\\b', 'windows')).toBe(8);
  });

  it('still classifies long runs correctly', () => {
    expect(isVolumeRootRestoreTarget(`C:\\${' '.repeat(200_000)}`)).toBe(true);
    expect(isVolumeRootRestoreTarget(`C:\\${' '.repeat(200_000)}x`)).toBe(false);
  });
});


type VectorCase = {
  target: string;
  expect: Record<RestoreTargetHost, RestoreTargetClass>;
  note: string;
};

// #12671: the cases the backup helper's guard is tested against too
// (agent/internal/backup/restore_target_vectors_test.go).
const vectors: VectorCase[] = JSON.parse(
  readFileSync(join(__dirname, '../fixtures/restore-target-root-vectors.json'), 'utf8'),
).cases;
const RANK: Record<RestoreTargetClass, number> = { 'not-root': 0, 'needs-confirmation': 1, root: 2 };
const HOSTS: RestoreTargetHost[] = ['windows', 'posix', 'darwin'];

describe('classifyRestoreTarget shared vectors (#12671)', () => {
  it('has the shared cases', () => {
    expect(vectors.length).toBeGreaterThan(100);
    for (const host of HOSTS) {
      for (const cls of ['root', 'not-root'] as const) {
        expect(vectors.some((v) => v.expect[host] === cls)).toBe(true);
      }
    }
  });

  it.each(vectors.map((v) => [v.target, v] as const))('%j', (_target, v) => {
    for (const host of HOSTS) {
      expect({ host, cls: classifyRestoreTarget(v.target, host) }).toEqual({ host, cls: v.expect[host] });
    }
    // With the device unknown (every caller today), the strictest reading.
    const strictest = HOSTS.map((h) => v.expect[h]).reduce((a, b) => (RANK[a] >= RANK[b] ? a : b));
    expect(classifyRestoreTarget(v.target)).toBe(strictest);
    expect(isVolumeRootRestoreTarget(v.target)).toBe(strictest !== 'not-root');
  });

  it('accepts every ordinary folder in the cases without confirmation', () => {
    const folders = vectors.filter((v) => HOSTS.every((h) => v.expect[h] === 'not-root'));
    expect(folders.length).toBeGreaterThan(20);
    for (const v of folders) expect(isVolumeRootRestoreTarget(v.target)).toBe(false);
  });
});
