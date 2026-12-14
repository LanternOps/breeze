import { describe, it, expect } from 'vitest';
import { authorizationResponseIssuerMatches } from './ssoCallbackBinding';

describe('authorization response issuer', () => {
  const ISSUER = 'https://idp.example.com/tenant/v2.0';

  it('accepts a response that carries no iss parameter', () => {
    expect(authorizationResponseIssuerMatches(ISSUER, undefined)).toBe(true);
  });

  it('accepts an iss equal to the provider issuer', () => {
    expect(authorizationResponseIssuerMatches(ISSUER, ISSUER)).toBe(true);
  });

  it('refuses an iss naming another issuer', () => {
    expect(authorizationResponseIssuerMatches(ISSUER, 'https://other.example.net')).toBe(false);
  });

  it('compares as plain strings: no trailing-slash or case folding', () => {
    expect(authorizationResponseIssuerMatches(ISSUER, `${ISSUER}/`)).toBe(false);
    expect(authorizationResponseIssuerMatches(ISSUER, ISSUER.toUpperCase())).toBe(false);
  });

  it('refuses an empty iss', () => {
    expect(authorizationResponseIssuerMatches(ISSUER, '')).toBe(false);
  });

  it('refuses any iss when the provider has no issuer recorded', () => {
    expect(authorizationResponseIssuerMatches(null, ISSUER)).toBe(false);
    expect(authorizationResponseIssuerMatches('', '')).toBe(false);
  });
});
