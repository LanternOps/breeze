import { describe, expect, it, vi } from 'vitest';

vi.mock('../db', () => ({ db: {} }));

import { decideAutomaticScan, volumeUsedPercent, type AutomaticScanFacts } from './filesystemAutomaticScan';

const NOW = Date.UTC(2026, 0, 15, 12);
const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

const run = (id: string, hoursAgo: number, over: Partial<AutomaticScanFacts['recentCommands'][number]> = {}) => ({
  id, path: 'C:\\', resumeAttempt: 0, createdAtMs: NOW - hoursAgo * HOUR, completedAtMs: NOW - hoursAgo * HOUR, ...over,
});

/** A complete automatic scan of C: at 90 %, `hours` ago. */
function complete(hours: number, over: Partial<AutomaticScanFacts> = {}): AutomaticScanFacts {
  const at = new Date(NOW - hours * HOUR);
  return {
    lastSnapshotAt: at, volumeSnapshotAt: at, scanInFlight: false, hasCheckpoint: false,
    recentCommands: [run('applied', hours)], lastAppliedCommandId: 'applied',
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
      lastSnapshotAt: null, volumeSnapshotAt: null, scanInFlight: false, hasCheckpoint: false, recentCommands: [],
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
    expect(decide(complete(30, { recentCommands: [run('failed', 5), run('applied', 30)] }))).toEqual(NO);
  });

  it('nothing starts while a scan of the device is queued or running, also after the interval', () => {
    expect(decide(complete(30, { scanInFlight: true }))).toEqual(NO);
    expect(decide(unfinished(3, { scanInFlight: true }))).toEqual(NO);
  });
});

describe('unfinished scan', () => {
  it('is continued as the next run, not sooner than two hours after the last one', () => {
    const facts = (hours: number) => unfinished(hours, { recentCommands: [run('applied', hours, { resumeAttempt: 4 })] });
    expect(decide(facts(2 - 1 / 60))).toEqual(NO);
    expect(decide(facts(2))).toEqual({ due: true, resume: true, resumeAttempt: 5 });
  });

  it('counts the two hours from the end of the last run', () => {
    const recentCommands = [run('applied', 5, { completedAtMs: NOW - HOUR })];
    expect(decide(unfinished(5, { recentCommands }))).toEqual(NO);
  });

  it('waits the whole interval when the chain used up its runs, then gets new ones', () => {
    const facts = (hours: number) => unfinished(hours, { recentCommands: [run('applied', hours, { resumeAttempt: 200 })] });
    expect(decide(facts(3))).toEqual(NO);
    expect(decide(facts(23))).toEqual(NO);
    expect(decide(facts(25))).toEqual({ due: true, resume: true, resumeAttempt: 0 });
    expect(decide(unfinished(3, { recentCommands: [run('applied', 3, { resumeAttempt: 199 })] })))
      .toEqual({ due: true, resume: true, resumeAttempt: 200 });
  });

  it('a checkpoint older than seven days is dropped, also when failed runs since then were newer', () => {
    const facts = (days: number) => unfinished(days * 24, { recentCommands: [run('f2', 25), run('f1', 50)] });
    expect(decide(facts(7))).toEqual({ due: true, resume: true, resumeAttempt: 0 });
    expect(decide(facts(7.01))).toEqual(FRESH);
    // Too old to continue early, and not a complete scan either.
    expect(decide(unfinished(24 * 8, {
      recentCommands: [run('failed', 3), run('applied', 24 * 8)], lastBaselineCompletedAt: new Date(NOW - 9 * DAY), ...usedNow(99),
    }))).toEqual(NO);
  });

  it('is not continued because the disk moved: it is not a complete scan', () => {
    expect(decide(unfinished(1, usedNow(99)))).toEqual(NO);
  });

  it('a person\'s unfinished scan is continued too, from its own run number', () => {
    expect(decide(unfinished(3, { recentCommands: [run('applied', 3, { resumeAttempt: undefined, path: 'c:/' })] })))
      .toEqual({ due: true, resume: true, resumeAttempt: 1 });
  });

  it('takes the run number from the scanned volume, not from a scan of another one', () => {
    const recentCommands = [run('other', 3, { path: 'D:\\', resumeAttempt: 200 }), run('applied', 4, { resumeAttempt: 7 })];
    expect(decide(unfinished(4, { recentCommands }))).toEqual({ due: true, resume: true, resumeAttempt: 8 });
  });
});

describe('failed runs', () => {
  it.each([
    ['continuation', (hours: number, over: Partial<AutomaticScanFacts>) => unfinished(hours, over), { due: true, resume: true, resumeAttempt: 4 }],
    ['early scan', (hours: number, over: Partial<AutomaticScanFacts>) => complete(hours, { ...usedNow(95), ...over }), FRESH],
  ])('%s: one failure is tried again after two hours, two in a row wait for the interval', (_label, facts, again) => {
    const failed = (id: string, hours: number) => run(id, hours, { resumeAttempt: 3 });
    expect(decide(facts(6, { recentCommands: [failed('f1', 1), run('applied', 6)] }))).toEqual(NO);
    expect(decide(facts(6, { recentCommands: [failed('f1', 3), run('applied', 6)] }))).toEqual(again);
    expect(decide(facts(6, { recentCommands: [failed('f2', 3), failed('f1', 5)] }))).toEqual(NO);
    expect(decide(facts(30, { recentCommands: [failed('f2', 25), failed('f1', 28)] }))).toMatchObject({ due: true });
  });

  it('a device whose scans never gave a result is tried once per interval', () => {
    const never = { lastSnapshotAt: null, volumeSnapshotAt: null, lastAppliedCommandId: null, lastBaselineCompletedAt: null, lastDiskUsedPercent: null };
    expect(decide(complete(0, { ...never, recentCommands: [run('f1', 3)] }))).toEqual(NO);
    expect(decide(complete(0, { ...never, recentCommands: [run('f1', 25)] }))).toEqual(FRESH);
  });
});

describe('disk moved since the last complete scan', () => {
  it.each([
    [93, true], [87, true], [92.9, false], [87.1, false], [90, false], [99, true],
  ])('90 %% then, %s %% now: early scan %s', (now, due) => {
    expect(decide(complete(3, usedNow(now))).due).toBe(due);
  });

  it('exactly 3 points count although they are a hair less in floating point', () => {
    expect(64.02 - 61.02).toBeLessThan(3);
    expect(decide(complete(3, { lastDiskUsedPercent: 61.02, ...usedNow(64.02) }))).toEqual(FRESH);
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

  it('another volume does not count', () => {
    expect(decide(complete(3, { disks: [{ mountPoint: 'D:\\', usedPercent: 99 }] }))).toEqual(NO);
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
