import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  checkOperatorPushRequest,
  sealOperatorPushRequest,
  type OperatorPushDestination,
  type OperatorPushRequest,
} from './accountingOperatorPushRequest';
import { hmacFingerprint } from '../secretCrypto';

const KEY_ENV = ['APP_ENCRYPTION_KEY', 'APP_ENCRYPTION_KEY_ID', 'APP_ENCRYPTION_KEYRING'] as const;
const savedEnv = Object.fromEntries(KEY_ENV.map((k) => [k, process.env[k]]));

function useKeys(activeKeyId: string): void {
  process.env.APP_ENCRYPTION_KEY = `material-${activeKeyId}`;
  process.env.APP_ENCRYPTION_KEY_ID = activeKeyId;
  process.env.APP_ENCRYPTION_KEYRING = JSON.stringify({ k1: 'material-k1', k2: 'material-k2' });
}

const REQUEST: OperatorPushRequest = {
  invoiceId: '11111111-1111-1111-1111-111111111111',
  partnerId: '22222222-2222-2222-2222-222222222222',
  connectionId: '33333333-3333-3333-3333-333333333333',
  requestedByUserId: '44444444-4444-4444-4444-444444444444',
};

/** The live connection row as the worker reads it at run time. */
function liveRow(realmId: string | null, over: Partial<{ provider: string; environment: string; realmIdFingerprint: string | null }> = {}) {
  return {
    provider: 'quickbooks', environment: 'production',
    realmId, realmIdFingerprint: realmId === null ? null : hmacFingerprint(realmId),
    ...over,
  };
}

function destinationOf(row: ReturnType<typeof liveRow>): OperatorPushDestination {
  return { provider: row.provider, environment: row.environment, company: row.realmIdFingerprint! };
}

describe('operator push request: bound to the company the connection points at', () => {
  beforeEach(() => useKeys('k1'));
  afterEach(() => {
    for (const k of KEY_ENV) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
  });

  it('verifies for the same invoice, partner, connection, user and company', () => {
    const row = liveRow('realm-A');
    const seal = sealOperatorPushRequest(REQUEST, destinationOf(row));
    expect(checkOperatorPushRequest(REQUEST, row, seal)).toBe('verified');
  });

  it('refuses a request recorded for one company once the connection points at another', () => {
    const seal = sealOperatorPushRequest(REQUEST, destinationOf(liveRow('realm-A')));
    expect(checkOperatorPushRequest(REQUEST, liveRow('realm-B'), seal)).toBe('not_verified');
  });

  it('refuses a request recorded for another environment or another provider', () => {
    const seal = sealOperatorPushRequest(REQUEST, destinationOf(liveRow('realm-A')));
    expect(checkOperatorPushRequest(REQUEST, liveRow('realm-A', { environment: 'sandbox' }), seal)).toBe('not_verified');
    expect(checkOperatorPushRequest(REQUEST, liveRow('realm-A', { provider: 'xero' }), seal)).toBe('not_verified');
  });

  it('refuses when the live row has no company to compare', () => {
    const seal = sealOperatorPushRequest(REQUEST, destinationOf(liveRow('realm-A')));
    expect(checkOperatorPushRequest(REQUEST, liveRow(null), seal)).toBe('not_verified');
  });

  it('still verifies for the same company after a key rotation re-fingerprinted the row', () => {
    const recorded = destinationOf(liveRow('realm-A'));
    const seal = sealOperatorPushRequest(REQUEST, recorded);
    useKeys('k2');
    const rotated = liveRow('realm-A');
    expect(recorded.company.startsWith('fp1:k1:')).toBe(true);
    expect(rotated.realmIdFingerprint!.startsWith('fp1:k2:')).toBe(true);
    expect(checkOperatorPushRequest(REQUEST, rotated, seal)).toBe('verified');
  });

  it('refuses another company after a key rotation too', () => {
    const seal = sealOperatorPushRequest(REQUEST, destinationOf(liveRow('realm-A')));
    useKeys('k2');
    expect(checkOperatorPushRequest(REQUEST, liveRow('realm-B'), seal)).toBe('not_verified');
  });

  it('still verifies when the live row has no fingerprint yet, by its realm', () => {
    const seal = sealOperatorPushRequest(REQUEST, destinationOf(liveRow('realm-A')));
    expect(checkOperatorPushRequest(REQUEST, liveRow('realm-A', { realmIdFingerprint: null }), seal)).toBe('verified');
  });

  it('names a digest in the earlier format, which does not cover the company', () => {
    expect(checkOperatorPushRequest(REQUEST, liveRow('realm-A'), 'A'.repeat(43))).toBe('earlier_format');
  });

  it('refuses a missing or malformed digest', () => {
    expect(checkOperatorPushRequest(REQUEST, liveRow('realm-A'), undefined)).toBe('not_verified');
    expect(checkOperatorPushRequest(REQUEST, liveRow('realm-A'), 'v2.short')).toBe('not_verified');
    expect(checkOperatorPushRequest(REQUEST, liveRow('realm-A'), 42)).toBe('not_verified');
  });

  it('refuses to record a request whose fields are empty or carry the separator', () => {
    const dest = destinationOf(liveRow('realm-A'));
    expect(() => sealOperatorPushRequest(REQUEST, { ...dest, company: '' })).toThrow();
    expect(() => sealOperatorPushRequest(REQUEST, { ...dest, environment: 'production\0x' })).toThrow();
    expect(() => sealOperatorPushRequest({ ...REQUEST, requestedByUserId: '' }, dest)).toThrow();
  });

  it('does not let one field run into the next', () => {
    const dest = destinationOf(liveRow('realm-A'));
    const seal = sealOperatorPushRequest(REQUEST, dest);
    // Moving characters across the provider / environment boundary changes the digest input.
    const shifted = liveRow('realm-A', { provider: 'quickbooksp', environment: 'roduction' });
    shifted.realmIdFingerprint = dest.company;
    expect(checkOperatorPushRequest(REQUEST, shifted, seal)).toBe('not_verified');
  });
});
