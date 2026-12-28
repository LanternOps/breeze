import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openServerSealedGrant, sealServerSealedGrant } from './serverSealedGrant';

const KEY = `reset:${'a'.repeat(64)}`;
const OTHER_KEY = `reset:${'b'.repeat(64)}`;
const NOW = 1_800_000_000_000;
const claims = { userId: '11111111-2222-4333-8444-555566667777', passwordResetEpoch: 4, email: 'user@example.test' };

function b64(value: unknown): string {
  return Buffer.from(JSON.stringify(value), 'utf8').toString('base64url');
}

describe('server-sealed grants', () => {
  it('opens a grant it sealed, for the same purpose and storage key, before expiry', () => {
    const sealed = sealServerSealedGrant('password-reset', KEY, claims, { ttlSeconds: 3600, nowMs: NOW });
    expect(openServerSealedGrant('password-reset', KEY, sealed, NOW + 3_599_000)).toEqual({ ok: true, claims });
  });

  it('refuses a bare JSON value, whatever it claims', () => {
    expect(openServerSealedGrant('password-reset', KEY, JSON.stringify(claims), NOW)).toEqual({ ok: false, reason: 'unsealed' });
    expect(openServerSealedGrant('password-reset', KEY, 'not-json-at-all', NOW)).toEqual({ ok: false, reason: 'unsealed' });
  });

  it('refuses a grant copied under another storage key (another token)', () => {
    const sealed = sealServerSealedGrant('password-reset', KEY, claims, { ttlSeconds: 3600, nowMs: NOW });
    expect(openServerSealedGrant('password-reset', OTHER_KEY, sealed, NOW)).toEqual({ ok: false, reason: 'signature' });
  });

  it('refuses a grant sealed for another purpose', () => {
    const sealed = sealServerSealedGrant('portal-password-reset', KEY, claims, { ttlSeconds: 3600, nowMs: NOW });
    expect(openServerSealedGrant('password-reset', KEY, sealed, NOW)).toEqual({ ok: false, reason: 'signature' });
  });

  it('refuses a grant whose claims were edited after sealing', () => {
    const sealed = sealServerSealedGrant('password-reset', KEY, claims, { ttlSeconds: 3600, nowMs: NOW });
    const [prefix, , mac] = sealed.split('.');
    const edited = b64({ p: 'password-reset', k: KEY, iat: NOW / 1000, exp: NOW / 1000 + 3600, c: { ...claims, userId: '99999999-2222-4333-8444-555566667777' } });
    expect(openServerSealedGrant('password-reset', KEY, `${prefix}.${edited}.${mac}`, NOW)).toEqual({ ok: false, reason: 'signature' });
  });

  it('refuses a grant whose MAC was made with a key the server does not hold', () => {
    const wrongMac = `sg1.${b64({ p: 'password-reset', k: KEY, iat: NOW / 1000, exp: NOW / 1000 + 3600, c: claims })}.${Buffer.alloc(32, 7).toString('base64url')}`;
    expect(openServerSealedGrant('password-reset', KEY, wrongMac, NOW)).toEqual({ ok: false, reason: 'signature' });
  });

  it('refuses an authentic grant after its sealed expiry, even if the store kept it', () => {
    const sealed = sealServerSealedGrant('password-reset', KEY, claims, { ttlSeconds: 60, nowMs: NOW });
    expect(openServerSealedGrant('password-reset', KEY, sealed, NOW + 61_000)).toEqual({ ok: false, reason: 'expired' });
  });

  it('refuses malformed sealed values', () => {
    for (const raw of ['sg1.', 'sg1.a.b.c', 'sg1..', `sg1.${b64(claims)}.short`, '']) {
      expect(openServerSealedGrant('password-reset', KEY, raw, NOW).ok).toBe(false);
    }
  });

  it('refuses to seal a value larger than its purpose allows, and lets a pending sign-up carry more', () => {
    const big = { ...claims, note: 'x'.repeat(10_000) };
    expect(() => sealServerSealedGrant('password-reset', KEY, big, { ttlSeconds: 60, nowMs: NOW })).toThrow();
    const pendingKey = `pending-reg:${'c'.repeat(64)}`;
    const sealed = sealServerSealedGrant('pending-registration', pendingKey, big, { ttlSeconds: 60, nowMs: NOW });
    expect(openServerSealedGrant('pending-registration', pendingKey, sealed, NOW)).toEqual({ ok: true, claims: big });
    expect(openServerSealedGrant('password-reset', KEY, sealed, NOW)).toEqual({ ok: false, reason: 'malformed' });
  });

  it('seals without an expiry only for a purpose that has none', () => {
    const recordKey = `oauth:model:RegistrationAccessToken:${'d'.repeat(64)}`;
    const sealed = sealServerSealedGrant('oauth-provider-model', recordKey, claims, { ttlSeconds: null, nowMs: NOW });
    expect(openServerSealedGrant('oauth-provider-model', recordKey, sealed, NOW + 10 * 365 * 86_400_000)).toEqual({ ok: true, claims });
    expect(() => sealServerSealedGrant('password-reset', KEY, claims, { ttlSeconds: null, nowMs: NOW })).toThrow();
    for (const ttlSeconds of [0, -1, 1.5, Number.NaN]) {
      expect(() => sealServerSealedGrant('oauth-provider-model', recordKey, claims, { ttlSeconds, nowMs: NOW })).toThrow();
    }
  });

  describe('key rotation', () => {
    const saved = {
      id: process.env.APP_ENCRYPTION_KEY_ID,
      ring: process.env.APP_ENCRYPTION_KEYRING,
    };
    beforeEach(() => {
      process.env.APP_ENCRYPTION_KEYRING = JSON.stringify({ k1: 'first-sample-key-material', k2: 'second-sample-key-material' });
      process.env.APP_ENCRYPTION_KEY_ID = 'k1';
    });
    afterEach(() => {
      if (saved.id === undefined) delete process.env.APP_ENCRYPTION_KEY_ID; else process.env.APP_ENCRYPTION_KEY_ID = saved.id;
      if (saved.ring === undefined) delete process.env.APP_ENCRYPTION_KEYRING; else process.env.APP_ENCRYPTION_KEYRING = saved.ring;
    });

    it('opens a grant sealed under a retained previous key and refuses one whose key was dropped', () => {
      const sealed = sealServerSealedGrant('password-reset', KEY, claims, { ttlSeconds: 3600, nowMs: NOW });
      process.env.APP_ENCRYPTION_KEY_ID = 'k2';
      expect(openServerSealedGrant('password-reset', KEY, sealed, NOW)).toEqual({ ok: true, claims });
      process.env.APP_ENCRYPTION_KEYRING = JSON.stringify({ k2: 'second-sample-key-material' });
      expect(openServerSealedGrant('password-reset', KEY, sealed, NOW)).toEqual({ ok: false, reason: 'signature' });
    });
  });
});
