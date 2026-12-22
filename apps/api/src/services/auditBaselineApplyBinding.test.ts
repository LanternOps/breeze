import { describe, expect, it } from 'vitest';
import {
  applyRequestBaselineMatch,
  baselineApplyDigest,
  baselineApplyRecord,
  checkApplyRequestBaseline,
} from './auditBaselineApplyBinding';

const baseline = {
  name: 'Windows audit',
  osType: 'windows',
  profile: 'custom',
  settings: { 'auditpol:Logon': 'Success and Failure', nested: { b: 2, a: [1, { y: 1, x: 2 }] } },
};

describe('baselineApplyDigest', () => {
  it('ignores key order and the baseline name', () => {
    const reordered = {
      ...baseline,
      name: 'Renamed',
      settings: { nested: { a: [1, { x: 2, y: 1 }], b: 2 }, 'auditpol:Logon': 'Success and Failure' },
    };
    expect(baselineApplyDigest(reordered)).toBe(baselineApplyDigest(baseline));
  });

  it.each([
    ['a setting value', { settings: { ...baseline.settings, 'auditpol:Logon': 'No Auditing' } }],
    ['an added setting', { settings: { ...baseline.settings, 'auditpol:Other': 'Failure' } }],
    ['the profile', { profile: 'cis_l1' }],
    ['the OS type', { osType: 'linux' }],
  ])('changes with %s', (_label, change) => {
    expect(baselineApplyDigest({ ...baseline, ...change })).not.toBe(baselineApplyDigest(baseline));
  });
});

describe('checkApplyRequestBaseline', () => {
  const payload = { baselineId: 'b', deviceIds: ['d'], ...baselineApplyRecord(baseline) };

  it('accepts the baseline the request recorded', () => {
    expect(checkApplyRequestBaseline(payload, baseline)).toEqual({ ok: true });
    expect(applyRequestBaselineMatch(payload, baseline)).toBe('matches');
  });

  it('refuses a baseline that changed since the request', () => {
    const result = checkApplyRequestBaseline(payload, { ...baseline, settings: {} });
    expect(result).toMatchObject({ ok: false, status: 409, code: 'BASELINE_CHANGED' });
  });

  it.each([
    ['no digest', { baselineId: 'b', deviceIds: ['d'] }],
    ['a malformed digest', { ...payload, baselineDigest: 'abc' }],
    ['a non-object payload', null],
    ['an array payload', []],
  ])('refuses a request with %s as not recorded', (_label, requestPayload) => {
    expect(checkApplyRequestBaseline(requestPayload, baseline))
      .toMatchObject({ ok: false, status: 409, code: 'BASELINE_NOT_RECORDED' });
  });
});
