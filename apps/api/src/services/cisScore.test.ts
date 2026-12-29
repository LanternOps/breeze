import { describe, it, expect } from 'vitest';
import { averageCisScore, cisDeviceScore, cisScanFailure } from './cisScore';

describe('averageCisScore (#9606 — one definition for the page and the posture report)', () => {
  it('rounds the mean of the stored per-device scores', () => {
    expect(averageCisScore([79, 80, 79])).toBe(79);
    expect(averageCisScore([79, 80])).toBe(80); // 79.5 rounds up
  });

  it('returns null when nothing was scanned', () => {
    expect(averageCisScore([])).toBeNull();
  });
});

describe('cisScanFailure — a scan that measured nothing', () => {
  const failed = { score: 0, passedChecks: 0, totalChecks: 1 };

  it('names why a command did not complete, and gives no score', () => {
    const row = { ...failed, summary: { commandStatus: 'timeout', error: 'command timed out', stderr: null } };
    expect(cisScanFailure(row)).toEqual({ kind: 'failed', reason: 'command timed out' });
    expect(cisDeviceScore(row)).toBeNull();
    expect(cisScanFailure({ ...failed, summary: { commandStatus: 'failed', error: null, stderr: 'access denied' } }))
      .toEqual({ kind: 'failed', reason: 'access denied' });
    expect(cisScanFailure({ ...failed, summary: { commandStatus: 'failed' } })).toEqual({ kind: 'failed', reason: null });
  });

  it('names an output that could not be read', () => {
    const row = { ...failed, summary: { commandStatus: 'completed', parseError: 'Collector output was empty' } };
    expect(cisScanFailure(row)).toEqual({ kind: 'failed', reason: 'Collector output was empty' });
    expect(cisDeviceScore(row)).toBeNull();
  });

  it('tells a scan that evaluated no check from one that found only failures', () => {
    expect(cisScanFailure({ totalChecks: 0, summary: { commandStatus: 'completed' } })).toEqual({ kind: 'nothing_evaluated', reason: null });
    expect(cisScanFailure({ totalChecks: 4, summary: { commandStatus: 'completed' } })).toBeNull();
    expect(cisScanFailure({ totalChecks: 4, summary: null })).toBeNull();
    expect(cisDeviceScore({ score: 0, passedChecks: 0, totalChecks: 4, summary: {} })).toBe(0);
  });
});

describe('cisDeviceScore — never NaN', () => {
  it('uses the stored numeric score when present', () => {
    expect(cisDeviceScore({ score: 83, passedChecks: 1, totalChecks: 2 })).toBe(83);
  });

  it('derives from passed/total (rounded once) when the stored score is missing or non-numeric', () => {
    expect(cisDeviceScore({ passedChecks: 80, totalChecks: 100 })).toBe(80);
    expect(cisDeviceScore({ score: undefined, passedChecks: 2, totalChecks: 3 })).toBe(67);
    expect(cisDeviceScore({ score: null, passedChecks: 1, totalChecks: 8 })).toBe(13); // 12.5 rounds up
    expect(cisDeviceScore({ score: Number.NaN, passedChecks: 60, totalChecks: 100 })).toBe(60);
  });

  it('is null (not assessed) when nothing was evaluated', () => {
    expect(cisDeviceScore({ score: 100, passedChecks: 0, totalChecks: 0 })).toBeNull();
    expect(cisDeviceScore({ passedChecks: 0, totalChecks: 0 })).toBeNull();
  });
});
