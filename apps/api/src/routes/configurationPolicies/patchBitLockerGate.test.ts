import { describe, expect, it, vi } from 'vitest';

const { mfaState } = vi.hoisted(() => ({ mfaState: { satisfied: true } }));

vi.mock('../../middleware/auth', () => ({
  hasSatisfiedMfa: vi.fn(() => mfaState.satisfied),
}));

import {
  checkPatchBitLockerArmAllowed,
  mayArmPatchBitLocker,
  overrideDeleteArmsPatchBitLocker,
  patchBitLockerPreviousForWrite,
  policyArmsPatchBitLocker,
} from './patchBitLockerGate';

const auth = { token: { mfa: true } } as any;
const perms = (grants: Array<{ resource: string; action: string }>) => ({ permissions: grants } as any);
const EXECUTE = [{ resource: 'devices', action: 'execute' }];
const WRITE_ONLY = [{ resource: 'devices', action: 'write' }];

const ON = { rebootPolicy: 'always', rebootSuspendBitLocker: true };
const OFF = { rebootPolicy: 'always', rebootSuspendBitLocker: false };
const link = (inlineSettings: unknown) => ({ featureType: 'patch', inlineSettings });
// Another feature type with the same key never counts.
const other = { featureType: 'maintenance', inlineSettings: ON };

describe('checkPatchBitLockerArmAllowed', () => {
  it('allows devices.execute with MFA', () => {
    mfaState.satisfied = true;
    expect(checkPatchBitLockerArmAllowed(auth, perms(EXECUTE))).toEqual({ allowed: true });
    expect(mayArmPatchBitLocker(auth, perms(EXECUTE))).toBe(true);
  });

  it('denies devices.write only, and unresolved permissions, with its own code', () => {
    mfaState.satisfied = true;
    expect(checkPatchBitLockerArmAllowed(auth, perms(WRITE_ONLY)))
      .toMatchObject({ allowed: false, body: { code: 'patch_bitlocker_execute_required', error: expect.stringMatching(/BitLocker/) } });
    expect(checkPatchBitLockerArmAllowed(auth, undefined)).toMatchObject({ allowed: false, body: { code: 'patch_bitlocker_execute_required' } });
    expect(mayArmPatchBitLocker(auth, undefined)).toBe(false);
  });

  it('denies execute without MFA with MFA_REQUIRED', () => {
    mfaState.satisfied = false;
    expect(checkPatchBitLockerArmAllowed(auth, perms(EXECUTE))).toMatchObject({ allowed: false, body: { code: 'MFA_REQUIRED' } });
    expect(mayArmPatchBitLocker(auth, perms(EXECUTE))).toBe(false);
    mfaState.satisfied = true;
  });
});

describe('policyArmsPatchBitLocker (the patch link in effect: own, else inherited whole)', () => {
  it('reads the own link first, whatever the parent says', () => {
    expect(policyArmsPatchBitLocker({ featureLinks: [link(ON)] })).toBe(true);
    expect(policyArmsPatchBitLocker({ parentPolicyId: 'p', featureLinks: [link(OFF)], parentPolicy: { featureLinks: [link(ON)] } })).toBe(false);
  });

  it('inherits the parent link when the policy has none', () => {
    expect(policyArmsPatchBitLocker({ parentPolicyId: 'p', featureLinks: [other], parentPolicy: { featureLinks: [link(ON)] } })).toBe(true);
    expect(policyArmsPatchBitLocker({ parentPolicyId: 'p', featureLinks: [], parentPolicy: { featureLinks: [link(OFF)] } })).toBe(false);
  });

  it('no patch link anywhere is off; another feature type never counts', () => {
    expect(policyArmsPatchBitLocker({ featureLinks: [other] })).toBe(false);
    expect(policyArmsPatchBitLocker({})).toBe(false);
  });

  it('an unresolvable parent fails closed', () => {
    expect(policyArmsPatchBitLocker({ parentPolicyId: 'p', featureLinks: [], parentPolicy: null })).toBe(true);
    // An own link means the parent is never consulted.
    expect(policyArmsPatchBitLocker({ parentPolicyId: 'p', featureLinks: [link(OFF)], parentPolicy: null })).toBe(false);
  });
});

describe('overrideDeleteArmsPatchBitLocker', () => {
  it('reverting from an override that has it off to a parent that has it on turns it on', () => {
    expect(overrideDeleteArmsPatchBitLocker({ parentPolicyId: 'p', featureLinks: [link(OFF)], parentPolicy: { featureLinks: [link(ON)] } })).toBe(true);
  });

  it('no parent, no parent link, a parent with it off, or an override that already has it on does not', () => {
    expect(overrideDeleteArmsPatchBitLocker({ featureLinks: [link(OFF)] })).toBe(false);
    expect(overrideDeleteArmsPatchBitLocker({ parentPolicyId: 'p', featureLinks: [link(OFF)], parentPolicy: { featureLinks: [] } })).toBe(false);
    expect(overrideDeleteArmsPatchBitLocker({ parentPolicyId: 'p', featureLinks: [link(ON)], parentPolicy: { featureLinks: [link(OFF)] } })).toBe(false);
    expect(overrideDeleteArmsPatchBitLocker({ parentPolicyId: 'p', featureLinks: [link(ON)], parentPolicy: { featureLinks: [link(ON)] } })).toBe(false);
  });

  it('an unresolvable parent fails closed', () => {
    expect(overrideDeleteArmsPatchBitLocker({ parentPolicyId: 'p', featureLinks: [link(OFF)], parentPolicy: null })).toBe(true);
  });
});

describe('patchBitLockerPreviousForWrite', () => {
  it('is the link in effect, or null when the parent cannot be read (the strict direction)', () => {
    expect(patchBitLockerPreviousForWrite({ featureLinks: [link(OFF)] })).toEqual(OFF);
    expect(patchBitLockerPreviousForWrite({ parentPolicyId: 'p', featureLinks: [], parentPolicy: { featureLinks: [link(ON)] } })).toEqual(ON);
    expect(patchBitLockerPreviousForWrite({ parentPolicyId: 'p', featureLinks: [], parentPolicy: null })).toBeNull();
    expect(patchBitLockerPreviousForWrite({ featureLinks: [] })).toBeNull();
  });
});
