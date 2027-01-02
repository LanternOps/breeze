import { describe, expect, it, vi } from 'vitest';

vi.mock('../db', () => ({ db: {} }));

import { decideAutomaticScan, scanPathSpellings, volumeUsedPercent, type AutomaticScanFacts } from './filesystemAutomaticScan';

const NOW = Date.UTC(2026, 0, 15, 12);
const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

type Run = { id: string; hoursAgo: number; endedHoursAgo?: number; resumeAttempt?: unknown; volume?: string };
const run = (id: string, hoursAgo: number, over: Partial<Run> = {}): Run => ({ id, hoursAgo, resumeAttempt: 0, ...over });

/** The device's scan commands, newest first, as the facts tell them. */
function runs(...list: Run[]): Pick<AutomaticScanFacts, 'lastCommandAt' | 'lastCommandEndedAt' | 'volumeRuns'> {
  const at = (hoursAgo: number) => new Date(NOW - hoursAgo * HOUR);
  return {
    lastCommandAt: at(Math.min(...list.map((r) => r.hoursAgo))),
    lastCommandEndedAt: at(Math.min(...list.map((r) => r.endedHoursAgo ?? r.hoursAgo))),
    volumeRuns: list.filter((r) => !r.volume).slice(0, 2).map(({ id, resumeAttempt }) => ({ id, resumeAttempt })),
  };
}

/** A complete automatic scan of C: at 90 %, `hours` ago. */
function complete(hours: number, over: Partial<AutomaticScanFacts> = {}): AutomaticScanFacts {
  const at = new Date(NOW - hours * HOUR);
  return {
    lastSnapshotAt: at, volumeSnapshotAt: at, scanInFlight: false, hasCheckpoint: false,
    ...runs(run('applied', hours)), lastAppliedCommandId: 'applied',
    lastBaselineCompletedAt: at, lastDiskUsedPercent: 90,
    disks: [{ mountPoint: 'D:\\', usedPercent: 10 }, { mountPoint: 'c:', usedPercent: 90 }],
    ...over,
  };
}
const unfinished = (hours: number, over: Partial<AutomaticScanFacts> = {}) =>
  complete(hours, { hasCheckpoint: true, lastBaselineCompletedAt: null, ...over });
const usedNow = (usedPercent: number | null) => ({ disks: [{ mountPoint: 'D:\\', usedPercent: 10 }, { mountPoint: 'c:', usedPercent }] });

const decide = (facts: AutomaticScanFacts, over: Partial<Parameters<typeof decideAutomaticScan>[1]> = {}) =>
  decideAutomaticScan(facts, { osType: 'windows', scanPath: 'C:\\', now: NOW, intervalMs: DAY, maxResumeRuns: 200, ...over });

const NO = { due: false };
const FRESH = { due: true, resume: false, resumeAttempt: 0 };

describe('interval', () => {
  it('a device never scanned is due', () => {
    expect(decide({
      lastSnapshotAt: null, volumeSnapshotAt: null, scanInFlight: false, hasCheckpoint: false,
      lastCommandAt: null, lastCommandEndedAt: null, volumeRuns: [],
      lastAppliedCommandId: null, lastBaselineCompletedAt: null, lastDiskUsedPercent: null, disks: [],
    })).toEqual(FRESH);
  });

  it('one complete scan is enough for the interval', () => {
    expect(decide(complete(2))).toEqual(NO);
    expect(decide(complete(24))).toEqual(NO);
    expect(decide(complete(24.1))).toEqual(FRESH);
  });

  it('a snapshot alone or a command alone holds the interval', () => {
    expect(decide(complete(30, { lastSnapshotAt: new Date(NOW - 5 * HOUR) }))).toEqual(NO);
    expect(decide(complete(30, runs(run('failed', 5), run('applied', 30))))).toEqual(NO);
  });

  it('nothing starts while a scan of the device is queued or running, also after the interval', () => {
    expect(decide(complete(30, { scanInFlight: true }))).toEqual(NO);
    expect(decide(unfinished(3, { scanInFlight: true }))).toEqual(NO);
  });
});

describe('unfinished scan', () => {
  it('is continued as the next run, not sooner than two hours after the last one', () => {
    const facts = (hours: number) => unfinished(hours, runs(run('applied', hours, { resumeAttempt: 4 })));
    expect(decide(facts(2 - 1 / 60))).toEqual(NO);
    expect(decide(facts(2))).toEqual({ due: true, resume: true, resumeAttempt: 5 });
  });

  it('counts the two hours from the end of the last run', () => {
    expect(decide(unfinished(5, runs(run('applied', 5, { endedHoursAgo: 1 }))))).toEqual(NO);
  });

  it('waits the whole interval when the chain used up its runs, then gets new ones', () => {
    const facts = (hours: number) => unfinished(hours, runs(run('applied', hours, { resumeAttempt: 200 })));
    expect(decide(facts(3))).toEqual(NO);
    expect(decide(facts(23))).toEqual(NO);
    expect(decide(facts(25))).toEqual({ due: true, resume: true, resumeAttempt: 0 });
    expect(decide(unfinished(3, runs(run('applied', 3, { resumeAttempt: 199 })))))
      .toEqual({ due: true, resume: true, resumeAttempt: 200 });
  });

  it('a checkpoint older than seven days is dropped, also when failed runs since then were newer', () => {
    const facts = (days: number) => unfinished(days * 24, runs(run('f2', 25), run('f1', 50)));
    expect(decide(facts(7))).toEqual({ due: true, resume: true, resumeAttempt: 0 });
    expect(decide(facts(7.01))).toEqual(FRESH);
    // Too old to continue early, and not a complete scan either.
    expect(decide(unfinished(24 * 8, {
      ...runs(run('failed', 3), run('applied', 24 * 8)), lastBaselineCompletedAt: new Date(NOW - 9 * DAY), ...usedNow(99),
    }))).toEqual(NO);
  });

  it.each([5, 30, 119])('waits the two hours also with an interval of %s minutes, then goes on', (minutes) => {
    const intervalMs = minutes * MINUTE;
    const facts = (hours: number, resumeAttempt = 4) => unfinished(hours, runs(run('applied', hours, { resumeAttempt })));
    expect(decide(facts((minutes + 1) / 60 - 0.02), { intervalMs })).toEqual(NO);
    expect(decide(facts(2 - 1 / 60), { intervalMs })).toEqual(NO);
    expect(decide(facts(2), { intervalMs })).toEqual({ due: true, resume: true, resumeAttempt: 0 });
    // From the end of the last scan, and also for a chain that used up its runs.
    expect(decide(unfinished(5, runs(run('applied', 5, { endedHoursAgo: 1 }))), { intervalMs })).toEqual(NO);
    expect(decide(facts(1.99, 200), { intervalMs })).toEqual(NO);
    expect(decide(facts(2, 200), { intervalMs })).toEqual({ due: true, resume: true, resumeAttempt: 0 });
  });

  it('a short interval holds for a scan from the root: no checkpoint, or one that is too old', () => {
    const intervalMs = 5 * MINUTE;
    expect(decide(complete(0.05), { intervalMs })).toEqual(NO);
    expect(decide(complete(0.1), { intervalMs })).toEqual(FRESH);
    expect(decide(unfinished(24 * 8, runs(run('failed', 0.1), run('applied', 24 * 8))), { intervalMs })).toEqual(FRESH);
  });

  it('is not continued because the disk moved: it is not a complete scan', () => {
    expect(decide(unfinished(1, usedNow(99)))).toEqual(NO);
  });

  it('a person\'s unfinished scan is continued too, from its own run number', () => {
    expect(decide(unfinished(3, runs(run('applied', 3, { resumeAttempt: undefined })))))
      .toEqual({ due: true, resume: true, resumeAttempt: 1 });
  });

  it('scans of another volume are no failed runs of this one, but the two hours count from them', () => {
    const facts = (d: number) => unfinished(9, runs(
      run('d3', d, { volume: 'D:\\', resumeAttempt: 200 }), run('d2', 5, { volume: 'D:\\' }), run('applied', 9, { resumeAttempt: 7 }),
    ));
    expect(decide(facts(1))).toEqual(NO);
    expect(decide(facts(3))).toEqual({ due: true, resume: true, resumeAttempt: 8 });
  });
});

describe('failed runs', () => {
  it.each([
    ['continuation', (hours: number, over: Partial<AutomaticScanFacts>) => unfinished(hours, over), { due: true, resume: true, resumeAttempt: 4 }],
    ['early scan', (hours: number, over: Partial<AutomaticScanFacts>) => complete(hours, { ...usedNow(95), ...over }), FRESH],
  ])('%s: one failure is tried again after two hours, two in a row wait for the interval', (_label, facts, again) => {
    const failed = (id: string, hours: number) => run(id, hours, { resumeAttempt: 3 });
    expect(decide(facts(6, runs(failed('f1', 1), run('applied', 6))))).toEqual(NO);
    expect(decide(facts(6, runs(failed('f1', 3), run('applied', 6))))).toEqual(again);
    expect(decide(facts(6, runs(failed('f2', 3), failed('f1', 5))))).toEqual(NO);
    expect(decide(facts(30, runs(failed('f2', 25), failed('f1', 28))))).toMatchObject({ due: true });
  });

  it('a device whose scans never gave a result is tried once per interval', () => {
    const never = { lastSnapshotAt: null, volumeSnapshotAt: null, lastAppliedCommandId: null, lastBaselineCompletedAt: null, lastDiskUsedPercent: null };
    expect(decide(complete(0, { ...never, ...runs(run('f1', 3)) }))).toEqual(NO);
    expect(decide(complete(0, { ...never, ...runs(run('f1', 25)) }))).toEqual(FRESH);
  });
});

describe('disk moved since the last complete scan', () => {
  it.each([
    [93, true], [87, true], [92.9, false], [87.1, false], [90, false], [99, true],
  ])('90 percent then, %s percent now: early scan %s', (now, due) => {
    expect(decide(complete(3, usedNow(now))).due).toBe(due);
  });

  it('exactly 3 points count although they are a hair less in floating point', () => {
    expect(64.02 - 61.02).toBeLessThan(3);
    expect(decide(complete(3, { lastDiskUsedPercent: 61.02, ...usedNow(64.02) }))).toEqual(FRESH);
  });

  it.each([
    [90, 92.996], [90, 87.004], [90, 92.9999], [10, 12.9999],
  ])('%s percent then, %s percent now is less than 3 points', (then, now) => {
    expect(decide(complete(3, { lastDiskUsedPercent: then, ...usedNow(now) }))).toEqual(NO);
  });

  it('3 points stay 3 points when both figures went through a `real` column', () => {
    for (let hundredths = 0; hundredths <= 9_700; hundredths += 1) {
      const then = Math.fround(hundredths / 100);
      const now = Math.fround((hundredths + 300) / 100);
      expect(decide(complete(3, { lastDiskUsedPercent: then, ...usedNow(now) })).due, `${then} -> ${now}`).toBe(true);
    }
  });

  it('not before two hours have passed', () => {
    expect(decide(complete(1.9, usedNow(99)))).toEqual(NO);
    expect(decide(complete(2, usedNow(99)))).toEqual(FRESH);
  });

  it('no figure on either side means no early scan', () => {
    expect(decide(complete(3, usedNow(null)))).toEqual(NO);
    expect(decide(complete(3, { disks: [] }))).toEqual(NO);
    expect(decide(complete(3, { lastDiskUsedPercent: null, ...usedNow(99) }))).toEqual(NO);
  });

  it('a volume that never had a complete scan gets no early one', () => {
    expect(decide(complete(3, { lastBaselineCompletedAt: null, ...usedNow(99) }))).toEqual(NO);
  });

  it('another volume does not count', () => {
    expect(decide(complete(3, { disks: [{ mountPoint: 'D:\\', usedPercent: 99 }] }))).toEqual(NO);
  });
});

describe('scanPathSpellings', () => {
  it('lists how a command can have written the volume, and nothing that is another path', () => {
    expect(scanPathSpellings('windows', 'C:\\').sort()).toEqual(
      ['', 'C:', 'C:/', 'C://', 'C:\\', 'C:\\\\', 'c:', 'c:/', 'c://', 'c:\\', 'c:\\\\'].sort(),
    );
    // Without a path it is the system volume, never another one.
    expect(scanPathSpellings('windows', 'D:\\')).not.toContain('');
    expect(scanPathSpellings('linux', '/').sort()).toEqual(['', '/', '//']);
    expect(scanPathSpellings('linux', '/data').sort()).toEqual(['/data', '/data/', '/data//']);
    expect(scanPathSpellings('windows', 'C:\\Users\\a')).toEqual(expect.arrayContaining(['C:\\Users\\a', 'c:/Users/a/']));
  });
});

describe('volumeUsedPercent', () => {
  it('finds the volume by its normalised path', () => {
    const disks = [{ mountPoint: 'D:\\', usedPercent: 5 }, { mountPoint: 'c:/', usedPercent: 80 }];
    expect(volumeUsedPercent('windows', 'C:\\', disks)).toBe(80);
    expect(volumeUsedPercent('windows', 'E:\\', disks)).toBeNull();
    expect(volumeUsedPercent('linux', '/', [{ mountPoint: '/data', usedPercent: 5 }, { mountPoint: '/', usedPercent: 91 }])).toBe(91);
  });
});
