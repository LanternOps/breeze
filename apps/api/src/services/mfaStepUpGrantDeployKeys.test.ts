import { describe, expect, it } from 'vitest';
import { deployKeyMintResourceDigest, deployKeyRotateResourceDigest } from './mfaStepUpGrant';

// #8318 wave D-1: a mint or rotate grant is bound to the key's limits, so a
// grant shown for one set of limits cannot save a wider one.
const PARTNER = '00000000-0000-4000-8000-000000000040';
const KEY = '00000000-0000-4000-8000-000000000041';

const mint = { partnerId: PARTNER, imageLabel: 'Win11 Q4', expiresInDays: 30, maxUsage: 100, maxParked: 10, sourceCidrs: ['10.0.0.0/8'] };
const rotate = { partnerId: PARTNER, deployKeyId: KEY, expiresInDays: 30 };

describe('deployKeyMintResourceDigest', () => {
  it.each([
    ['the lifetime', { expiresInDays: 365 }],
    ['the use count', { maxUsage: 1000 }],
    ['the parked cap', { maxParked: 20 }],
    ['the source networks', { sourceCidrs: ['0.0.0.0/0'] }],
    ['dropping the source networks', { sourceCidrs: null }],
    ['the image label', { imageLabel: 'win11 q4' }],
  ])('changes with %s', (_label, patch) => {
    expect(deployKeyMintResourceDigest({ ...mint, ...patch })).not.toBe(deployKeyMintResourceDigest(mint));
  });

  it('ignores the order and repeats of the source networks', () => {
    const a = deployKeyMintResourceDigest({ ...mint, sourceCidrs: ['10.0.0.0/8', '192.168.1.0/24'] });
    const b = deployKeyMintResourceDigest({ ...mint, sourceCidrs: ['192.168.1.0/24', '10.0.0.0/8', '10.0.0.0/8'] });
    expect(a).toBe(b);
  });

  it('treats an omitted allow-list as null (any source)', () => {
    const { sourceCidrs: _omitted, ...withoutCidrs } = mint;
    expect(deployKeyMintResourceDigest(withoutCidrs)).toBe(deployKeyMintResourceDigest({ ...mint, sourceCidrs: null }));
  });
});

describe('deployKeyRotateResourceDigest', () => {
  it.each([
    ['the lifetime', { expiresInDays: 90 }],
    ['a use count', { maxUsage: 5 }],
    ['a parked cap', { maxParked: 5 }],
    ['new source networks', { sourceCidrs: ['10.0.0.0/8'] }],
    ['clearing the source networks', { sourceCidrs: null }],
  ])('changes with %s', (_label, patch) => {
    expect(deployKeyRotateResourceDigest({ ...rotate, ...patch })).not.toBe(deployKeyRotateResourceDigest(rotate));
  });

  it('keeps "inherit" (omitted) and "clear" (null) source networks apart', () => {
    expect(deployKeyRotateResourceDigest({ ...rotate, sourceCidrs: undefined }))
      .not.toBe(deployKeyRotateResourceDigest({ ...rotate, sourceCidrs: null }));
  });
});
