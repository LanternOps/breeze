import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';

const { mfaState } = vi.hoisted(() => ({ mfaState: { satisfied: true } }));

vi.mock('../../middleware/auth', () => ({
  hasSatisfiedMfa: vi.fn(() => mfaState.satisfied),
}));

import { checkHpCmslWriteAllowed, warrantyLinkEnablesCollection } from './hpCmslGate';
import { HP_CMSL_EULA_ID } from '@breeze/shared/validators';

const CONSENT = {
  acceptedByUserId: 'user-1',
  acceptedAt: '2026-09-10T00:00:00.000Z',
  eulaId: HP_CMSL_EULA_ID,
};

const auth = { token: { mfa: true } } as any;
const perms = (grants: Array<{ resource: string; action: string }>) =>
  ({ permissions: grants } as any);

const EXECUTE = [{ resource: 'devices', action: 'execute' }];
const WRITE_ONLY = [{ resource: 'devices', action: 'write' }];

describe('checkHpCmslWriteAllowed', () => {
  // The switch is a hidden feature: these cases are about the permission/MFA rules, so preview it.
  beforeEach(() => {
    vi.stubEnv('BREEZE_PREVIEW_FEATURES', 'hp_warranty_collection');
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('allows a caller with devices.execute and satisfied MFA', () => {
    mfaState.satisfied = true;
    expect(checkHpCmslWriteAllowed(auth, perms(EXECUTE))).toEqual({ allowed: true });
  });

  it('denies devices.write-only with a coded body, not an MFA message', () => {
    mfaState.satisfied = true;
    const res = checkHpCmslWriteAllowed(auth, perms(WRITE_ONLY));
    expect(res.allowed).toBe(false);
    expect(res).toMatchObject({ body: { code: 'HP_CMSL_EXECUTE_REQUIRED' } });
  });

  it('denies an execute-capable caller who has not satisfied MFA, with the MFA_REQUIRED code', () => {
    mfaState.satisfied = false;
    const res = checkHpCmslWriteAllowed(auth, perms(EXECUTE));
    expect(res.allowed).toBe(false);
    expect(res).toMatchObject({ body: { error: 'MFA required', code: 'MFA_REQUIRED' } });
  });

  it('fails closed when permissions were never resolved', () => {
    mfaState.satisfied = true;
    expect(checkHpCmslWriteAllowed(auth, undefined).allowed).toBe(false);
  });
});

describe('checkHpCmslWriteAllowed while hp_warranty_collection is hidden', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('refuses an enabling write even for a caller with devices.execute and satisfied MFA', () => {
    vi.stubEnv('BREEZE_PREVIEW_FEATURES', '');
    mfaState.satisfied = true;
    expect(checkHpCmslWriteAllowed(auth, perms(EXECUTE))).toEqual({
      allowed: false,
      body: { error: 'Not found', code: 'FEATURE_HIDDEN' },
    });
  });

  it('answers FEATURE_HIDDEN before any permission or MFA rule', () => {
    vi.stubEnv('BREEZE_PREVIEW_FEATURES', '');
    mfaState.satisfied = false;
    expect(checkHpCmslWriteAllowed(auth, perms(WRITE_ONLY))).toMatchObject({ body: { code: 'FEATURE_HIDDEN' } });
    expect(checkHpCmslWriteAllowed(auth, undefined)).toMatchObject({ body: { code: 'FEATURE_HIDDEN' } });
  });

  it('keeps the permission rule when previewed: no devices.execute is still refused', () => {
    vi.stubEnv('BREEZE_PREVIEW_FEATURES', 'hp_warranty_collection');
    mfaState.satisfied = true;
    expect(checkHpCmslWriteAllowed(auth, perms(WRITE_ONLY))).toMatchObject({
      body: { code: 'HP_CMSL_EXECUTE_REQUIRED' },
    });
  });
});

describe('warrantyLinkEnablesCollection', () => {
  it('is true for a warranty link with a current consent', () => {
    expect(
      warrantyLinkEnablesCollection([
        { featureType: 'patch', inlineSettings: {} },
        { featureType: 'warranty', inlineSettings: { hpCmsl: { enabled: true, consent: CONSENT } } },
      ]),
    ).toBe(true);
  });

  it('is false with no warranty link, a disabled block, or no links at all', () => {
    expect(warrantyLinkEnablesCollection([{ featureType: 'patch', inlineSettings: {} }])).toBe(false);
    expect(
      warrantyLinkEnablesCollection([{ featureType: 'warranty', inlineSettings: { hpCmsl: { enabled: false } } }]),
    ).toBe(false);
    expect(warrantyLinkEnablesCollection([])).toBe(false);
    expect(warrantyLinkEnablesCollection(undefined)).toBe(false);
  });
});
