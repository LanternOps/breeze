import { describe, expect, it } from 'vitest';
import { DEFAULT_ADVISORY_THRESHOLDS } from './thresholds';
import { decideAdvisory, meetsFailureRate, type AdvisoryKeyEvidence } from './decide';

const T = DEFAULT_ADVISORY_THRESHOLDS;

/** `partners` partners, each with `attempted` devices of which `failed` failed for the version's fault. */
function failing(partners: number, failed: number, attempted: number): AdvisoryKeyEvidence {
  return {
    missingPartners: 0,
    failingPartners: partners,
    failingDevices: partners * failed,
    partnerAttempts: Array.from({ length: partners }, () => ({ failed, attempted })),
  };
}

describe('decideAdvisory (#14135, spec §9 thresholds)', () => {
  it('removes_app: 2 partners produce nothing and 3 do', () => {
    const base = { failingPartners: 0, failingDevices: 0, partnerAttempts: [] };
    expect(decideAdvisory({ ...base, missingPartners: 2 }, T)).toBeNull();
    expect(decideAdvisory({ ...base, missingPartners: 3 }, T)).toBe('removes_app');
  });

  it('fails_to_install needs at least 5 failing partners', () => {
    // 4 partners × 13 failed of 20 = 52 devices, 65 %: only the partner count is short.
    expect(decideAdvisory(failing(4, 13, 20), T)).toBeNull();
    expect(decideAdvisory(failing(5, 13, 20), T)).toBe('fails_to_install');
  });

  it('fails_to_install needs at least 50 failing devices', () => {
    const at49: AdvisoryKeyEvidence = { ...failing(5, 10, 20), failingDevices: 49 };
    const at50: AdvisoryKeyEvidence = { ...failing(5, 10, 20), failingDevices: 50 };
    expect(decideAdvisory(at49, T)).toBeNull();
    expect(decideAdvisory(at50, T)).toBe('fails_to_install');
  });

  it('fails_to_install needs 3 partners each at 30 % or more; 29 % is not enough', () => {
    // Every partner: 29 of 100 devices failed (29 %); 5 partners, 145 devices.
    expect(decideAdvisory(failing(5, 29, 100), T)).toBeNull();
    // 30 of 100 (30 %).
    expect(decideAdvisory(failing(5, 30, 100), T)).toBe('fails_to_install');
    // Only two partners at 30 %, three below it: not enough.
    const two: AdvisoryKeyEvidence = {
      missingPartners: 0, failingPartners: 5, failingDevices: 100,
      partnerAttempts: [
        { failed: 30, attempted: 100 }, { failed: 30, attempted: 100 },
        { failed: 14, attempted: 100 }, { failed: 13, attempted: 100 }, { failed: 13, attempted: 100 },
      ],
    };
    expect(decideAdvisory(two, T)).toBeNull();
    two.partnerAttempts[2] = { failed: 30, attempted: 100 };
    expect(decideAdvisory(two, T)).toBe('fails_to_install');
  });

  it('the rate is exact at the boundary (3 of 10 is 30 %)', () => {
    expect(meetsFailureRate({ failed: 3, attempted: 10 }, 0.3)).toBe(true);
    expect(meetsFailureRate({ failed: 29, attempted: 100 }, 0.3)).toBe(false);
    expect(meetsFailureRate({ failed: 0, attempted: 0 }, 0.3)).toBe(false);
    expect(meetsFailureRate({ failed: 1, attempted: 3 }, 1 / 3)).toBe(true);
  });

  it('removes_app wins when both hold', () => {
    expect(decideAdvisory({ ...failing(5, 13, 20), missingPartners: 3 }, T)).toBe('removes_app');
  });

  it('honours overridden thresholds', () => {
    const base = { failingPartners: 0, failingDevices: 0, partnerAttempts: [] };
    expect(decideAdvisory({ ...base, missingPartners: 3 }, { ...T, removesAppMinPartners: 4 })).toBeNull();
  });
});
