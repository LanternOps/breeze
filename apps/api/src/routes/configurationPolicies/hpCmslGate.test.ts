import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';

const { mfaState } = vi.hoisted(() => ({ mfaState: { satisfied: true } }));

vi.mock('../../middleware/auth', () => ({
  hasSatisfiedMfa: vi.fn(() => mfaState.satisfied),
}));

import {
  checkHpCmslWriteAllowed, overrideDeleteStartsHpCmslCollection, policyStartsHpCmslCollection, warrantyCollectionInForce,
  warrantyLinkEnablesCollection,
} from './hpCmslGate';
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
  beforeEach(() => {
    vi.stubEnv('BREEZE_PREVIEW_FEATURES', '');
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('refuses a write that newly enables collection, even for devices.execute + MFA', () => {
    mfaState.satisfied = true;
    expect(checkHpCmslWriteAllowed(auth, perms(EXECUTE), { newlyEnables: true })).toEqual({
      allowed: false,
      body: { error: 'Not found', code: 'FEATURE_HIDDEN' },
    });
  });

  it('answers FEATURE_HIDDEN to a newly enabling write before any permission or MFA rule', () => {
    mfaState.satisfied = false;
    expect(checkHpCmslWriteAllowed(auth, perms(WRITE_ONLY), { newlyEnables: true })).toMatchObject({
      body: { code: 'FEATURE_HIDDEN' },
    });
    expect(checkHpCmslWriteAllowed(auth, undefined, { newlyEnables: true })).toMatchObject({
      body: { code: 'FEATURE_HIDDEN' },
    });
  });

  it('lets a write that only carries an already-enabled value through, under the same permission and MFA rules', () => {
    mfaState.satisfied = true;
    expect(checkHpCmslWriteAllowed(auth, perms(EXECUTE))).toEqual({ allowed: true });
    expect(checkHpCmslWriteAllowed(auth, perms(WRITE_ONLY))).toMatchObject({ body: { code: 'HP_CMSL_EXECUTE_REQUIRED' } });
    mfaState.satisfied = false;
    expect(checkHpCmslWriteAllowed(auth, perms(EXECUTE))).toMatchObject({ body: { code: 'MFA_REQUIRED' } });
    expect(checkHpCmslWriteAllowed(auth, undefined).allowed).toBe(false);
  });

  it('keeps the permission rule when previewed, newly enabling or not', () => {
    vi.stubEnv('BREEZE_PREVIEW_FEATURES', 'hp_warranty_collection');
    mfaState.satisfied = true;
    expect(checkHpCmslWriteAllowed(auth, perms(WRITE_ONLY), { newlyEnables: true })).toMatchObject({
      body: { code: 'HP_CMSL_EXECUTE_REQUIRED' },
    });
    expect(checkHpCmslWriteAllowed(auth, perms(EXECUTE), { newlyEnables: true })).toEqual({ allowed: true });
  });
});

describe('warrantyCollectionInForce', () => {
  const collecting = [{ featureType: 'warranty', inlineSettings: { hpCmsl: { enabled: true, consent: CONSENT } } }];
  const off = [{ featureType: 'warranty', inlineSettings: { hpCmsl: { enabled: false } } }];

  it("uses the policy's own warranty link when it has one", () => {
    expect(warrantyCollectionInForce({ featureLinks: collecting })).toBe(true);
    expect(warrantyCollectionInForce({ featureLinks: off, parentPolicy: { featureLinks: collecting } })).toBe(false);
  });

  it("falls back to the parent's link when the policy has none", () => {
    expect(warrantyCollectionInForce({ featureLinks: [], parentPolicy: { featureLinks: collecting } })).toBe(true);
    expect(warrantyCollectionInForce({ featureLinks: [], parentPolicy: { featureLinks: off } })).toBe(false);
  });

  it('reads an unresolved parent as not collecting', () => {
    expect(warrantyCollectionInForce({ featureLinks: [], parentPolicyId: 'p1', parentPolicy: null })).toBe(false);
  });

  it('does not count a superseded consent as collecting', () => {
    expect(warrantyCollectionInForce({
      featureLinks: [{ featureType: 'warranty', inlineSettings: { hpCmsl: { enabled: true, consent: { ...CONSENT, eulaId: 'old' } } } }],
    })).toBe(false);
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

describe('policyStartsHpCmslCollection (the one reading every arming door uses)', () => {
  const collecting = { featureType: 'warranty', inlineSettings: { hpCmsl: { enabled: true, consent: CONSENT } } };
  const off = { featureType: 'warranty', inlineSettings: { hpCmsl: { enabled: false } } };

  it('reads the policy\'s own warranty link first', () => {
    expect(policyStartsHpCmslCollection({ featureLinks: [collecting] })).toBe(true);
    expect(policyStartsHpCmslCollection({ featureLinks: [off], parentPolicyId: 'p', parentPolicy: { featureLinks: [collecting] } })).toBe(false);
  });

  it('else inherits the parent\'s link whole, and an unresolvable parent fails closed', () => {
    expect(policyStartsHpCmslCollection({ featureLinks: [], parentPolicyId: 'p', parentPolicy: { featureLinks: [collecting] } })).toBe(true);
    expect(policyStartsHpCmslCollection({ featureLinks: [], parentPolicyId: 'p', parentPolicy: null })).toBe(true);
    expect(policyStartsHpCmslCollection({ featureLinks: [], parentPolicyId: null })).toBe(false);
  });
});

describe('overrideDeleteStartsHpCmslCollection', () => {
  const collecting = { featureType: 'warranty', inlineSettings: { hpCmsl: { enabled: true, consent: CONSENT } } };

  it('is true when the parent collects or cannot be resolved, false with no parent or a parent that does not collect', () => {
    expect(overrideDeleteStartsHpCmslCollection({ parentPolicyId: 'p', parentPolicy: { featureLinks: [collecting] } })).toBe(true);
    expect(overrideDeleteStartsHpCmslCollection({ parentPolicyId: 'p', parentPolicy: null })).toBe(true);
    expect(overrideDeleteStartsHpCmslCollection({ parentPolicyId: null })).toBe(false);
    expect(overrideDeleteStartsHpCmslCollection({ parentPolicyId: 'p', parentPolicy: { featureLinks: [] } })).toBe(false);
  });
});
