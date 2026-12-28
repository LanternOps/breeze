import { describe, expect, it } from 'vitest';
import {
  canonicalDeployKeyMintResource,
  canonicalDeployKeyRotateResource,
  deployKeyMintRequestBody,
  deployKeyRotateRequestBody,
  deployKeyState,
  parseSourceCidrs,
} from './deployKeyResource';

const PARTNER = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const KEY = '66666666-6666-4666-8666-666666666666';
const terms = { expiresInDays: 90, maxUsage: 100, maxParked: 10, sourceCidrs: [' 10.0.0.0/8 ', ''] };

describe('deploy-key step-up resources', () => {
  it('the mint resource carries exactly the bound fields, label trimmed, blank networks dropped', () => {
    const resource = canonicalDeployKeyMintResource({ partnerId: PARTNER, imageLabel: '  win11  ', terms });
    expect(resource).toEqual({
      partnerId: PARTNER,
      imageLabel: 'win11',
      expiresInDays: 90,
      maxUsage: 100,
      maxParked: 10,
      sourceCidrs: ['10.0.0.0/8'],
    });
    // The body sends the same values the grant is bound to.
    expect(deployKeyMintRequestBody(resource, ' Front desk ', 'grant-1')).toEqual({
      name: 'Front desk',
      imageLabel: 'win11',
      expiresInDays: 90,
      maxUsage: 100,
      maxParked: 10,
      sourceCidrs: ['10.0.0.0/8'],
      stepUpGrant: 'grant-1',
    });
  });

  it('no source network binds and sends null ("any source")', () => {
    const resource = canonicalDeployKeyMintResource({ partnerId: PARTNER, imageLabel: 'win11', terms: { ...terms, sourceCidrs: [] } });
    expect(resource.sourceCidrs).toBeNull();
    expect(deployKeyMintRequestBody(resource, 'Front desk')).not.toHaveProperty('stepUpGrant');
  });

  it('the rotate resource sends every limit, so none is bound as inherited', () => {
    const resource = canonicalDeployKeyRotateResource({ partnerId: PARTNER, deployKeyId: KEY, terms: { ...terms, sourceCidrs: null } });
    expect(resource).toEqual({ partnerId: PARTNER, deployKeyId: KEY, expiresInDays: 90, maxUsage: 100, maxParked: 10, sourceCidrs: null });
    expect(deployKeyRotateRequestBody(resource, 'Front desk v2')).toEqual({
      name: 'Front desk v2', expiresInDays: 90, maxUsage: 100, maxParked: 10, sourceCidrs: null,
    });
  });
});

describe('parseSourceCidrs', () => {
  it('splits on lines, commas and spaces', () => {
    expect(parseSourceCidrs('10.0.0.0/8\n192.168.1.0/24, 2001:db8::/32  \n\n')).toEqual(['10.0.0.0/8', '192.168.1.0/24', '2001:db8::/32']);
    expect(parseSourceCidrs('   ')).toEqual([]);
  });
});

describe('deployKeyState', () => {
  it('a revoked key is revoked whatever its expiry; an active one may have expired', () => {
    expect(deployKeyState({ status: 'revoked', expired: true })).toBe('revoked');
    expect(deployKeyState({ status: 'active', expired: true })).toBe('expired');
    expect(deployKeyState({ status: 'active', expired: false })).toBe('active');
  });
});
