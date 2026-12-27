import { describe, expect, it } from 'vitest';
import { toRunHistoryRun } from './automationRunData';

const skippedOf = (run: Record<string, unknown>) =>
  toRunHistoryRun({ id: 'run-1', triggeredBy: 'manual', ...run }, { id: 'a-1', name: 'Nightly' }).devicesSkipped;

/** The API stores no skipped count; the row shows one, so it is derived (#15407). */
describe('toRunHistoryRun — skipped devices', () => {
  it.each([
    ['every device skipped', { status: 'completed', devicesTargeted: 3, devicesSucceeded: 0, devicesFailed: 0 }, 3],
    ['some skipped', { status: 'completed', devicesTargeted: 3, devicesSucceeded: 2, devicesFailed: 0 }, 1],
    ['skipped beside failed', { status: 'partial', devicesTargeted: 4, devicesSucceeded: 1, devicesFailed: 1, devicesCancelled: 1 }, 1],
    ['none skipped', { status: 'failed', devicesTargeted: 2, devicesSucceeded: 0, devicesFailed: 2 }, 0],
    ['counts above the target', { status: 'completed', devicesTargeted: 1, devicesSucceeded: 2, devicesFailed: 0 }, 0],
  ])('%s', (_name, run, expected) => {
    expect(skippedOf(run)).toBe(expected);
  });

  it.each(['running', 'cancelled', 'skipped'])('a %s run claims no skipped devices: the rest may be unfinished or never started', (status) => {
    expect(skippedOf({ status, devicesTargeted: 3, devicesSucceeded: 1, devicesFailed: 0 })).toBe(0);
  });
});
