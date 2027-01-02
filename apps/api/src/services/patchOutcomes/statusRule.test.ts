import { describe, expect, it } from 'vitest';
import { applyOutcomeToPatchStatus } from './statusRule';

describe('applyOutcomeToPatchStatus (spec §7.3)', () => {
  it.each([
    ['installed', 'missing', 'failed'],
    ['skipped', 'missing', 'failed'],
    ['failed', 'missing', 'failed'],
    ['installed', 'updated', 'installed'],
    ['skipped', 'updated', 'installed'],
    ['failed', 'updated', 'installed'],
    ['installed', undefined, 'installed'],
    ['skipped', undefined, 'skipped'],
    ['failed', undefined, 'failed'],
  ] as const)('winget %s + outcome %s → %s', (status, outcome, expected) => {
    expect(applyOutcomeToPatchStatus(status, outcome)).toBe(expected);
  });

  it.each(['unchanged', 'other', 'unverified'] as const)('%s leaves every status as it is', (outcome) => {
    for (const status of ['installed', 'skipped', 'failed'] as const) {
      expect(applyOutcomeToPatchStatus(status, outcome)).toBe(status);
    }
  });
});
