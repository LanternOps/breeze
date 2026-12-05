import { describe, expect, it } from 'vitest';
import {
  TEST_RESTORE_COVERAGE_DAYS,
  TEST_RESTORE_CRITICAL_INTERVAL_DAYS,
  TEST_RESTORE_DISPATCH_WINDOW_MS,
  TEST_RESTORE_DUE_AFTER_DAYS,
  isTestRestoreDue,
  needsCriticalityCheck,
  selectTestRestoreTargets,
  standardDailyQuota,
  testRestoreDispatchDelayMs,
  type TestRestoreCandidate,
} from './testRestoreSampling';

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.UTC(2026, 11, 4, 3, 38);

function candidate(
  orgId: string,
  deviceId: string,
  lastTestRestoreAt: number | null,
  critical = false,
): TestRestoreCandidate {
  return { orgId, deviceId, backupJobId: `job-${deviceId}`, lastTestRestoreAt, critical };
}

function fleet(orgId: string, count: number, lastTestRestoreAt: number | null = null): TestRestoreCandidate[] {
  return Array.from({ length: count }, (_, i) => candidate(orgId, `${orgId}-dev-${String(i).padStart(4, '0')}`, lastTestRestoreAt));
}

describe('test restore cadence constants', () => {
  it('covers every device within the 30-day target the issue states', () => {
    expect(TEST_RESTORE_COVERAGE_DAYS).toBeLessThanOrEqual(30);
    expect(TEST_RESTORE_DUE_AFTER_DAYS).toBeLessThan(TEST_RESTORE_COVERAGE_DAYS);
    expect(TEST_RESTORE_CRITICAL_INTERVAL_DAYS).toBe(7);
  });

  it('spreads dispatch over less than one day, so a day never overlaps the next pass', () => {
    expect(TEST_RESTORE_DISPATCH_WINDOW_MS).toBeGreaterThan(0);
    expect(TEST_RESTORE_DISPATCH_WINDOW_MS).toBeLessThan(DAY);
  });
});

describe('isTestRestoreDue', () => {
  it('a device never test-restored is due', () => {
    expect(isTestRestoreDue(candidate('o', 'd', null), NOW)).toBe(true);
  });

  it('a standard device becomes due only after the due-after interval', () => {
    expect(isTestRestoreDue(candidate('o', 'd', NOW - (TEST_RESTORE_DUE_AFTER_DAYS - 1) * DAY), NOW)).toBe(false);
    expect(isTestRestoreDue(candidate('o', 'd', NOW - TEST_RESTORE_DUE_AFTER_DAYS * DAY), NOW)).toBe(true);
  });

  it('a critical device becomes due after a week', () => {
    expect(isTestRestoreDue(candidate('o', 'd', NOW - 6 * DAY, true), NOW)).toBe(false);
    expect(isTestRestoreDue(candidate('o', 'd', NOW - 7 * DAY, true), NOW)).toBe(true);
  });
});

describe('needsCriticalityCheck', () => {
  it('skips the lookup for a device tested inside the critical interval, which is due under no rule', () => {
    expect(needsCriticalityCheck(NOW - 3 * DAY, NOW)).toBe(false);
    expect(needsCriticalityCheck(NOW - 8 * DAY, NOW)).toBe(true);
    expect(needsCriticalityCheck(null, NOW)).toBe(true);
  });
});

describe('standardDailyQuota', () => {
  it('is sized so an organization is fully covered within the coverage interval', () => {
    expect(standardDailyQuota(0)).toBe(0);
    expect(standardDailyQuota(1)).toBe(1);
    expect(standardDailyQuota(TEST_RESTORE_COVERAGE_DAYS)).toBe(1);
    expect(standardDailyQuota(TEST_RESTORE_COVERAGE_DAYS + 1)).toBe(2);
    expect(standardDailyQuota(10_000)).toBe(Math.ceil(10_000 / TEST_RESTORE_COVERAGE_DAYS));
  });
});

describe('selectTestRestoreTargets', () => {
  it('gives every organization with backups coverage, instead of one platform-wide sample', () => {
    // The old rule took 10 devices across the whole platform. 40 orgs with 5
    // devices each must each get at least one test restore in a pass.
    const candidates = Array.from({ length: 40 }, (_, i) => fleet(`org-${i}`, 5)).flat();
    const targets = selectTestRestoreTargets(candidates, NOW);
    const orgs = new Set(targets.map((t) => t.orgId));
    expect(orgs.size).toBe(40);
  });

  it('a large organization does not crowd out a small one', () => {
    const candidates = [...fleet('big', 2_800), ...fleet('small', 1)];
    const targets = selectTestRestoreTargets(candidates, NOW);
    expect(targets.filter((t) => t.orgId === 'small')).toHaveLength(1);
    expect(targets.filter((t) => t.orgId === 'big')).toHaveLength(standardDailyQuota(2_800));
  });

  it('caps an organization at its daily quota, so a 10,000-device fleet is spread over the coverage interval', () => {
    const targets = selectTestRestoreTargets(fleet('org', 10_000), NOW);
    expect(targets).toHaveLength(Math.ceil(10_000 / TEST_RESTORE_COVERAGE_DAYS));
  });

  it('takes the least recently tested devices first, never-tested before all', () => {
    const candidates = [
      candidate('org', 'recent-due', NOW - 22 * DAY),
      candidate('org', 'oldest', NOW - 60 * DAY),
      candidate('org', 'never', null),
      ...fleet('org', 25, NOW - 2 * DAY), // not due
      candidate('org', 'mid', NOW - 40 * DAY),
    ];
    // 29 devices -> quota 2
    const targets = selectTestRestoreTargets(candidates, NOW);
    expect(targets.map((t) => t.deviceId)).toEqual(['never', 'oldest']);
  });

  it('never selects a device that is not due', () => {
    const targets = selectTestRestoreTargets(fleet('org', 5, NOW - DAY), NOW);
    expect(targets).toEqual([]);
  });

  it('takes every due critical device ahead of the standard quota, and the quota still serves standard devices', () => {
    const candidates = [
      candidate('org', 'crit-a', NOW - 8 * DAY, true),
      candidate('org', 'crit-b', null, true),
      candidate('org', 'crit-fresh', NOW - 2 * DAY, true),
      candidate('org', 'std', null),
    ];
    const targets = selectTestRestoreTargets(candidates, NOW);
    expect(targets.map((t) => t.deviceId)).toEqual(['crit-b', 'crit-a', 'std']);
  });

  it('a critical device elsewhere no longer suppresses every other organization', () => {
    // The old rule tested ONLY critical devices whenever any existed platform-wide.
    const candidates = [candidate('org-a', 'crit', null, true), ...fleet('org-b', 3)];
    const targets = selectTestRestoreTargets(candidates, NOW);
    expect(targets.some((t) => t.orgId === 'org-b')).toBe(true);
  });

  it('a device whose dispatch keeps failing goes behind the other due devices instead of taking the slot every day', () => {
    // 5 devices -> quota 1. 'aaa-stuck' sorts first by id and never succeeds.
    const candidates = [
      { ...candidate('org', 'aaa-stuck', null), lastFailedAttemptAt: NOW - DAY },
      candidate('org', 'bbb', null),
      candidate('org', 'ccc', NOW - 30 * DAY),
    ];
    expect(selectTestRestoreTargets(candidates, NOW).map((t) => t.deviceId)).toEqual(['bbb']);
  });

  it('a failed attempt does not make a device not-due: once the others are covered it is retried', () => {
    const candidates = [
      { ...candidate('org', 'stuck', null), lastFailedAttemptAt: NOW - DAY },
      candidate('org', 'fresh', NOW - DAY),
    ];
    expect(selectTestRestoreTargets(candidates, NOW).map((t) => t.deviceId)).toEqual(['stuck']);
  });

  it('is deterministic for ties, so repeated passes agree', () => {
    const candidates = fleet('org', 60);
    const a = selectTestRestoreTargets([...candidates].reverse(), NOW).map((t) => t.deviceId);
    const b = selectTestRestoreTargets(candidates, NOW).map((t) => t.deviceId);
    expect(a).toEqual(b);
  });
});

describe('testRestoreDispatchDelayMs', () => {
  it('stays inside the dispatch window', () => {
    for (let i = 0; i < 500; i++) {
      const delay = testRestoreDispatchDelayMs(`device-${i}`, '2026-12-04');
      expect(delay).toBeGreaterThanOrEqual(0);
      expect(delay).toBeLessThan(TEST_RESTORE_DISPATCH_WINDOW_MS);
    }
  });

  it('is stable for a device and day, and moves between days so an always-off-at-one-hour device is still reached', () => {
    expect(testRestoreDispatchDelayMs('device-x', '2026-12-04')).toBe(testRestoreDispatchDelayMs('device-x', '2026-12-04'));
    const days = ['2026-12-04', '2026-12-05', '2026-12-06', '2026-12-07'].map((d) => testRestoreDispatchDelayMs('device-x', d));
    expect(new Set(days).size).toBeGreaterThan(1);
  });

  it('spreads a pass rather than bunching it', () => {
    const hours = new Set<number>();
    for (let i = 0; i < 400; i++) {
      hours.add(Math.floor(testRestoreDispatchDelayMs(`device-${i}`, '2026-12-04') / (60 * 60 * 1000)));
    }
    expect(hours.size).toBeGreaterThanOrEqual(Math.floor(TEST_RESTORE_DISPATCH_WINDOW_MS / (60 * 60 * 1000)) - 1);
  });
});
