import { describe, expect, it } from 'vitest';
import { ActionError } from './runAction';
import {
  approvalReauthDecideOpts,
  approvalReauthErrorKind,
  approvalReauthModes,
  approvalReauthSecret,
  isReauthRequired,
  reauthPasswordErrorKind,
} from './approvalReauth';

const REAUTH_REQUIRED = new ActionError('reauth_required', 401, undefined, { error: 'reauth_required' });
const CREDENTIALS_REFUSED = new ActionError('Invalid credentials', 401, 'invalid_credentials', {
  error: 'Invalid credentials',
  message: 'Invalid credentials',
  code: 'invalid_credentials',
});

describe('approvalReauthModes', () => {
  it('offers the password unless the account is known to have none, and a code unless known unusable', () => {
    expect(approvalReauthModes({ hasPassword: true, totpEnrolled: true })).toEqual(['password', 'totp']);
    expect(approvalReauthModes({ hasPassword: false, totpEnrolled: true })).toEqual(['totp']);
    expect(approvalReauthModes({ hasPassword: true, totpEnrolled: false })).toEqual(['password']);
    expect(approvalReauthModes({ hasPassword: false, totpEnrolled: false })).toEqual([]);
    // Not yet known: both offered.
    expect(approvalReauthModes(null)).toEqual(['password', 'totp']);
  });
});

describe('approvalReauthSecret', () => {
  it('sends a password as typed, trims a code, and treats blank as nothing', () => {
    expect(approvalReauthSecret('password', ' pw ')).toEqual({ kind: 'password', value: ' pw ' });
    expect(approvalReauthSecret('password', '   ')).toBeUndefined();
    expect(approvalReauthSecret('totp', ' 123456 ')).toEqual({ kind: 'totp', value: '123456' });
    expect(approvalReauthSecret('totp', '')).toBeUndefined();
  });
});

describe('approvalReauthDecideOpts', () => {
  it('maps a password to reauthPassword and a code to mfaCode', () => {
    expect(approvalReauthDecideOpts({ kind: 'password', value: 'pw' })).toEqual({ reauthPassword: 'pw' });
    expect(approvalReauthDecideOpts({ kind: 'totp', value: '1' })).toEqual({ mfaCode: '1' });
    expect(approvalReauthDecideOpts(undefined)).toEqual({});
  });
});

describe('approvalReauthErrorKind', () => {
  it('reads reauth_required whether or not a secret went', () => {
    expect(isReauthRequired(REAUTH_REQUIRED)).toBe(true);
    expect(approvalReauthErrorKind(REAUTH_REQUIRED, undefined, false)).toBe('reauthRequired');
    expect(approvalReauthErrorKind(new ActionError('x', 401, undefined, { error: 'assertion_failed' }), undefined, false))
      .toBeNull();
  });

  it('names a refused password or code only when its POST went out', () => {
    expect(approvalReauthErrorKind(CREDENTIALS_REFUSED, { kind: 'password', value: 'pw' }, true)).toBe('passwordRejected');
    expect(approvalReauthErrorKind(CREDENTIALS_REFUSED, { kind: 'totp', value: '1' }, true)).toBe('codeRejected');
    expect(approvalReauthErrorKind(CREDENTIALS_REFUSED, { kind: 'password', value: 'pw' }, false)).toBeNull();
  });

  it('tells the password helper\'s 429/503 from a decide-core or global refusal', () => {
    const throttled = new ActionError('t', 429, undefined, { error: 'Too many', message: 'Too many', retryAfter: 60 });
    const globalLimit = new ActionError('t', 429, undefined, { error: 'rate_limited' });
    const down = new ActionError('d', 503, undefined, { error: 'Down', message: 'Down' });
    expect(reauthPasswordErrorKind(throttled)).toBe('passwordThrottled');
    expect(reauthPasswordErrorKind(globalLimit)).toBeNull();
    expect(reauthPasswordErrorKind(down)).toBe('passwordUnavailable');
  });
});
