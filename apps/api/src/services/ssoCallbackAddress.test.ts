import { describe, it, expect } from 'vitest';
import {
  checkSsoCallbackAddress,
  effectiveRedirectUriMode,
  parseSharedCallbackCutoff,
  providerUpdateNeedsOwnAddress,
  readSharedCallbackCutoff,
  ssoProviderCallbackPath,
  SSO_SHARED_CALLBACK_PATH,
} from './ssoCallbackAddress';

const PROVIDER_A = '00000000-0000-4000-8000-00000000000a';
const PROVIDER_B = '00000000-0000-4000-8000-00000000000b';
const BEFORE = new Date('2030-01-01T00:00:00Z');
const CUTOFF = new Date('2030-02-01T00:00:00Z');
const AFTER = new Date('2030-03-01T00:00:00Z');

describe('callback addresses', () => {
  it('gives each provider its own callback path under the shared one', () => {
    expect(SSO_SHARED_CALLBACK_PATH).toBe('/api/v1/sso/callback');
    expect(ssoProviderCallbackPath(PROVIDER_A)).toBe(`/api/v1/sso/callback/${PROVIDER_A}`);
  });
});

describe('shared callback cutoff setting', () => {
  it('is off when unset or blank', () => {
    expect(readSharedCallbackCutoff({})).toBeNull();
    expect(readSharedCallbackCutoff({ SSO_SHARED_CALLBACK_CUTOFF: '   ' })).toBeNull();
  });

  it('accepts an ISO 8601 date-time with a time zone', () => {
    expect(parseSharedCallbackCutoff('2030-02-01T00:00:00Z')?.toISOString()).toBe('2030-02-01T00:00:00.000Z');
    expect(parseSharedCallbackCutoff('2030-02-01T09:30:00+02:00')?.toISOString()).toBe('2030-02-01T07:30:00.000Z');
  });

  it('reads a bare date as the start of that day in UTC', () => {
    expect(parseSharedCallbackCutoff('2030-02-01')?.toISOString()).toBe('2030-02-01T00:00:00.000Z');
  });

  it('rejects values that are not an unambiguous date', () => {
    expect(parseSharedCallbackCutoff('next month')).toBeNull();
    expect(parseSharedCallbackCutoff('2030-02-01T00:00:00')).toBeNull(); // no time zone
    expect(parseSharedCallbackCutoff('02/01/2030')).toBeNull();
    expect(parseSharedCallbackCutoff('2030-02-30')).toBeNull();
  });
});

describe('effective redirect URI mode', () => {
  it('keeps each provider on its recorded mode while no cutoff is set', () => {
    expect(effectiveRedirectUriMode('shared', AFTER, null)).toBe('shared');
    expect(effectiveRedirectUriMode('per_provider', AFTER, null)).toBe('per_provider');
  });

  it('keeps a shared provider on the shared address before the cutoff', () => {
    expect(effectiveRedirectUriMode('shared', BEFORE, CUTOFF)).toBe('shared');
  });

  it('moves every provider to its own address from the cutoff on', () => {
    expect(effectiveRedirectUriMode('shared', CUTOFF, CUTOFF)).toBe('per_provider');
    expect(effectiveRedirectUriMode('shared', AFTER, CUTOFF)).toBe('per_provider');
  });
});

describe('which callback address may complete a sign-in', () => {
  const base = {
    sessionProviderId: PROVIDER_A,
    providerMode: 'shared' as const,
    isTest: false,
    now: BEFORE,
    cutoff: null,
  };

  describe("on a provider's own address", () => {
    it('completes a sign-in started with that provider', () => {
      expect(checkSsoCallbackAddress({ ...base, routeProviderId: PROVIDER_A })).toEqual({ ok: true });
      expect(checkSsoCallbackAddress({ ...base, routeProviderId: PROVIDER_A, providerMode: 'per_provider' }))
        .toEqual({ ok: true });
    });

    it('refuses a sign-in started with another provider', () => {
      expect(checkSsoCallbackAddress({ ...base, routeProviderId: PROVIDER_B }))
        .toEqual({ ok: false, reason: 'other_provider' });
      expect(checkSsoCallbackAddress({ ...base, routeProviderId: PROVIDER_B, providerMode: 'per_provider' }))
        .toEqual({ ok: false, reason: 'other_provider' });
    });

    it('completes a test sign-in, and keeps working after the cutoff', () => {
      expect(checkSsoCallbackAddress({ ...base, routeProviderId: PROVIDER_A, isTest: true })).toEqual({ ok: true });
      expect(checkSsoCallbackAddress({ ...base, routeProviderId: PROVIDER_A, now: AFTER, cutoff: CUTOFF }))
        .toEqual({ ok: true });
    });

    it('compares provider ids case-insensitively, as UUIDs', () => {
      expect(checkSsoCallbackAddress({ ...base, routeProviderId: PROVIDER_A.toUpperCase() })).toEqual({ ok: true });
    });
  });

  describe('on the shared address', () => {
    it('completes a sign-in for a provider still on the shared address', () => {
      expect(checkSsoCallbackAddress({ ...base, routeProviderId: null })).toEqual({ ok: true });
    });

    it('refuses a provider that uses its own address', () => {
      expect(checkSsoCallbackAddress({ ...base, routeProviderId: null, providerMode: 'per_provider' }))
        .toEqual({ ok: false, reason: 'provider_address_required' });
    });

    it('refuses a test sign-in', () => {
      expect(checkSsoCallbackAddress({ ...base, routeProviderId: null, isTest: true }))
        .toEqual({ ok: false, reason: 'provider_address_required' });
    });

    it('completes a shared provider before a configured cutoff', () => {
      expect(checkSsoCallbackAddress({ ...base, routeProviderId: null, now: BEFORE, cutoff: CUTOFF }))
        .toEqual({ ok: true });
    });

    it('refuses a shared provider from a configured cutoff on', () => {
      expect(checkSsoCallbackAddress({ ...base, routeProviderId: null, now: CUTOFF, cutoff: CUTOFF }))
        .toEqual({ ok: false, reason: 'shared_address_retired' });
      expect(checkSsoCallbackAddress({ ...base, routeProviderId: null, now: AFTER, cutoff: CUTOFF }))
        .toEqual({ ok: false, reason: 'shared_address_retired' });
    });
  });
});

describe('provider updates that point a provider at another identity provider', () => {
  const existing = {
    type: 'oidc',
    issuer: 'https://idp.example.com',
    authorizationUrl: 'https://idp.example.com/auth',
    tokenUrl: 'https://idp.example.com/token',
    userInfoUrl: 'https://idp.example.com/userinfo',
    jwksUrl: 'https://idp.example.com/jwks',
  };

  it('needs the own address when the issuer changes', () => {
    expect(providerUpdateNeedsOwnAddress(existing, { issuer: 'https://other.example.com' })).toBe(true);
  });

  it('needs the own address when the type changes, in either direction', () => {
    expect(providerUpdateNeedsOwnAddress(existing, { type: 'saml' })).toBe(true);
    expect(providerUpdateNeedsOwnAddress({ ...existing, type: 'saml' }, { type: 'oidc' })).toBe(true);
  });

  it.each(['authorizationUrl', 'tokenUrl', 'userInfoUrl', 'jwksUrl'] as const)(
    'needs the own address when the discovered %s changes',
    (field) => {
      expect(providerUpdateNeedsOwnAddress(existing, { [field]: 'https://other.example.com/x' })).toBe(true);
    },
  );

  it('needs the own address when an issuer is set where there was none', () => {
    expect(providerUpdateNeedsOwnAddress({ ...existing, issuer: null }, { issuer: 'https://idp.example.com' }))
      .toBe(true);
  });

  it('leaves the address alone when the same values are written again', () => {
    expect(providerUpdateNeedsOwnAddress(existing, { ...existing })).toBe(false);
  });

  it('leaves the address alone when none of those fields is in the update', () => {
    expect(providerUpdateNeedsOwnAddress(existing, {})).toBe(false);
    expect(providerUpdateNeedsOwnAddress(existing, { issuer: undefined, type: undefined })).toBe(false);
  });
});
