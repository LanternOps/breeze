import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { createHash, createHmac } from 'node:crypto';

const ENV_KEYS = [
  'APP_ENCRYPTION_KEY',
  'SSO_ENCRYPTION_KEY',
  'SECRET_ENCRYPTION_KEY',
  'APP_ENCRYPTION_KEY_ID',
  'SECRET_ENCRYPTION_KEY_ID',
  'APP_ENCRYPTION_KEYRING',
  'SECRET_ENCRYPTION_KEYRING',
  'JWT_SECRET',
  'SESSION_SECRET'
] as const;

const originalEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
const originalNodeEnv = process.env.NODE_ENV;

async function loadSecretCrypto(env: Partial<Record<(typeof ENV_KEYS)[number], string>> = {}) {
  vi.resetModules();
  for (const key of ENV_KEYS) {
    delete process.env[key];
  }
  Object.assign(process.env, env);
  return import('./secretCrypto');
}

function caughtError(fn: () => unknown): unknown {
  try {
    fn();
  } catch (error) {
    return error;
  }
  throw new Error('Expected function to throw');
}

describe('secretCrypto', () => {
  // In test environment (NODE_ENV=test), the module falls back to
  // 'test-only-secret-encryption-key' so we can test encrypt/decrypt.

  beforeEach(() => {
    vi.resetModules();
    for (const key of ENV_KEYS) {
      delete process.env[key];
    }
  });

  afterEach(() => {
    vi.resetModules();
    for (const key of ENV_KEYS) {
      const value = originalEnv[key];
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
    if (originalNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = originalNodeEnv;
  });

  it('encrypts and decrypts a value', async () => {
    const { encryptSecret, decryptSecret, isEncryptedSecret } = await loadSecretCrypto();

    const original = 'my-secret-value';
    const encrypted = encryptSecret(original);

    expect(encrypted).not.toBeNull();
    expect(isEncryptedSecret(encrypted!)).toBe(true);
    expect(encrypted!.startsWith('enc:v1:')).toBe(true);

    const decrypted = decryptSecret(encrypted);
    expect(decrypted).toBe(original);
  });

  it('returns null for null/undefined input', async () => {
    const { encryptSecret, decryptSecret } = await loadSecretCrypto();

    expect(encryptSecret(null)).toBeNull();
    expect(encryptSecret(undefined)).toBeNull();
    expect(decryptSecret(null)).toBeNull();
    expect(decryptSecret(undefined)).toBeNull();
  });

  it('does not double-encrypt already encrypted values', async () => {
    const { encryptSecret } = await loadSecretCrypto();

    const encrypted = encryptSecret('hello');
    const doubleEncrypted = encryptSecret(encrypted);
    expect(doubleEncrypted).toBe(encrypted);
  });

  it('does not double-encrypt v2 values', async () => {
    const { encryptSecret } = await loadSecretCrypto({
      APP_ENCRYPTION_KEY: 'current-key-material',
      APP_ENCRYPTION_KEY_ID: 'current'
    });

    const encrypted = encryptSecret('hello');
    expect(encrypted).toMatch(/^enc:v2:current:/);
    expect(encryptSecret(encrypted)).toBe(encrypted);
  });

  it('passes through unencrypted values in decryptSecret', async () => {
    const { decryptSecret } = await loadSecretCrypto();

    expect(decryptSecret('plain-text-value')).toBe('plain-text-value');
  });

  it('detects encrypted prefix correctly', async () => {
    const { isEncryptedSecret } = await loadSecretCrypto();

    expect(isEncryptedSecret('enc:v1:something')).toBe(true);
    expect(isEncryptedSecret('enc:v2:key-id:something')).toBe(true);
    expect(isEncryptedSecret('plain-text')).toBe(false);
    expect(isEncryptedSecret('')).toBe(false);
  });

  it('throws on malformed encrypted data', async () => {
    const { decryptSecret } = await loadSecretCrypto();

    expect(() => decryptSecret('enc:v1:bad-data')).toThrow('Malformed encrypted secret');
    expect(() => decryptSecret('enc:v2:bad-data')).toThrow('Malformed encrypted secret');
  });

  it('produces unique ciphertext for the same input', async () => {
    const { encryptSecret } = await loadSecretCrypto();

    const a = encryptSecret('same-value');
    const b = encryptSecret('same-value');
    expect(a).not.toBe(b); // Random IV ensures unique ciphertext
  });

  it('encrypts v2 when an active key id is configured', async () => {
    const { encryptSecret, decryptSecret, isEncryptedSecret } = await loadSecretCrypto({
      APP_ENCRYPTION_KEY: 'current-key-material',
      APP_ENCRYPTION_KEY_ID: 'current'
    });

    const encrypted = encryptSecret('rotatable-secret');

    expect(encrypted).toMatch(/^enc:v2:current:/);
    expect(isEncryptedSecret(encrypted!)).toBe(true);
    expect(decryptSecret(encrypted)).toBe('rotatable-secret');
  });

  it('can encrypt v2 using the active key from the keyring', async () => {
    const { encryptSecret, decryptSecret } = await loadSecretCrypto({
      APP_ENCRYPTION_KEY_ID: 'current',
      APP_ENCRYPTION_KEYRING: JSON.stringify({ current: 'current-key-material' })
    });

    const encrypted = encryptSecret('keyring-secret');

    expect(encrypted).toMatch(/^enc:v2:current:/);
    expect(decryptSecret(encrypted)).toBe('keyring-secret');
  });

  it('decrypts v2 ciphertext by key id from the keyring', async () => {
    const oldCrypto = await loadSecretCrypto({
      APP_ENCRYPTION_KEY: 'old-key-material',
      APP_ENCRYPTION_KEY_ID: 'old'
    });
    const oldCiphertext = oldCrypto.encryptSecret('old-secret');

    const currentCrypto = await loadSecretCrypto({
      APP_ENCRYPTION_KEY: 'current-key-material',
      APP_ENCRYPTION_KEY_ID: 'current',
      APP_ENCRYPTION_KEYRING: JSON.stringify({ old: 'old-key-material' })
    });

    expect(oldCiphertext).toMatch(/^enc:v2:old:/);
    expect(currentCrypto.decryptSecret(oldCiphertext)).toBe('old-secret');
  });

  it('keeps decrypting legacy v1 ciphertexts with the legacy active key', async () => {
    const legacyCrypto = await loadSecretCrypto({
      APP_ENCRYPTION_KEY: 'legacy-key-material'
    });
    const legacyCiphertext = legacyCrypto.encryptSecret('legacy-secret');

    const currentCrypto = await loadSecretCrypto({
      APP_ENCRYPTION_KEY: 'legacy-key-material',
      APP_ENCRYPTION_KEY_ID: 'current',
      APP_ENCRYPTION_KEYRING: JSON.stringify({ current: 'current-key-material' })
    });

    expect(legacyCiphertext).toMatch(/^enc:v1:/);
    expect(currentCrypto.decryptSecret(legacyCiphertext)).toBe('legacy-secret');
  });

  it('fails closed for unknown v2 key ids', async () => {
    const oldCrypto = await loadSecretCrypto({
      APP_ENCRYPTION_KEY: 'old-key-material',
      APP_ENCRYPTION_KEY_ID: 'old'
    });
    const oldCiphertext = oldCrypto.encryptSecret('old-secret');

    const currentCrypto = await loadSecretCrypto({
      APP_ENCRYPTION_KEY: 'current-key-material',
      APP_ENCRYPTION_KEY_ID: 'current',
      APP_ENCRYPTION_KEYRING: JSON.stringify({ current: 'current-key-material' })
    });

    const error = caughtError(() => currentCrypto.decryptSecret(oldCiphertext));
    expect(currentCrypto.SecretKeyMaterialError).toBeTypeOf('function');
    expect(error).toBeInstanceOf(currentCrypto.SecretKeyMaterialError);
    expect(error).toMatchObject({ message: 'Unknown encrypted secret key ID' });
  });

  it('types a missing production encryption key as key-material failure', async () => {
    process.env.NODE_ENV = 'production';
    const crypto = await loadSecretCrypto();

    const error = caughtError(() => crypto.encryptSecret('secret'));
    expect(crypto.SecretKeyMaterialError).toBeTypeOf('function');
    expect(error).toBeInstanceOf(crypto.SecretKeyMaterialError);
    expect(error).toMatchObject({
      message: 'Missing APP_ENCRYPTION_KEY for secret encryption in production. ' +
        'Set APP_ENCRYPTION_KEY (or SSO_ENCRYPTION_KEY/SECRET_ENCRYPTION_KEY) in your environment.',
    });
  });

  it('scopes HMAC fingerprints to the active encryption key generation', async () => {
    const currentCrypto = await loadSecretCrypto({
      APP_ENCRYPTION_KEY: 'current-key-material',
      APP_ENCRYPTION_KEY_ID: 'current',
    });
    expect(currentCrypto.hmacFingerprint('same-secret')).toMatch(/^fp1:current:[a-f0-9]{64}$/);

    const legacyCrypto = await loadSecretCrypto({
      APP_ENCRYPTION_KEY: 'legacy-key-material',
    });
    expect(legacyCrypto.hmacFingerprint('same-secret')).toMatch(/^fp1:legacy:[a-f0-9]{64}$/);
  });

  it('still names a fingerprint taken before any key id was set after the documented switch to a key id', async () => {
    const before = await loadSecretCrypto({ APP_ENCRYPTION_KEY: 'original-key-material' });
    const legacyFingerprint = before.hmacFingerprint('realm-1');
    expect(legacyFingerprint).toMatch(/^fp1:legacy:/);

    // Rotation runbook step 4: APP_ENCRYPTION_KEY unchanged, the original key
    // listed in the keyring under a label, and the new key id active.
    const after = await loadSecretCrypto({
      APP_ENCRYPTION_KEY: 'original-key-material',
      APP_ENCRYPTION_KEY_ID: 'app-new',
      APP_ENCRYPTION_KEYRING: JSON.stringify({ 'app-original': 'original-key-material', 'app-new': 'new-key-material' }),
    });
    const fingerprints = after.hmacFingerprintsUnderRetainedKeys('realm-1');
    expect(fingerprints[0]).toBe(after.hmacFingerprint('realm-1'));
    expect(fingerprints[0]).toMatch(/^fp1:app-new:/);
    expect(fingerprints).toContain(legacyFingerprint);
  });

  it('lists the unlabelled fingerprint once when no key id is set', async () => {
    const crypto = await loadSecretCrypto({ APP_ENCRYPTION_KEY: 'original-key-material' });
    expect(crypto.hmacFingerprintsUnderRetainedKeys('realm-1')).toEqual([crypto.hmacFingerprint('realm-1')]);
  });

  it('rejects malformed keyring configuration when needed', async () => {
    const { encryptSecret } = await loadSecretCrypto({
      APP_ENCRYPTION_KEY_ID: 'current',
      APP_ENCRYPTION_KEYRING: '[]'
    });

    expect(() => encryptSecret('secret')).toThrow('Malformed APP_ENCRYPTION_KEYRING');
  });

  it('reports whether a value needs re-encryption to the active v2 key id', async () => {
    const oldCrypto = await loadSecretCrypto({
      APP_ENCRYPTION_KEY: 'old-key-material',
      APP_ENCRYPTION_KEY_ID: 'old'
    });
    const oldCiphertext = oldCrypto.encryptSecret('secret');

    const currentCrypto = await loadSecretCrypto({
      APP_ENCRYPTION_KEY: 'current-key-material',
      APP_ENCRYPTION_KEY_ID: 'current',
      APP_ENCRYPTION_KEYRING: JSON.stringify({ old: 'old-key-material' })
    });
    const currentCiphertext = currentCrypto.encryptSecret('secret');

    expect(currentCrypto.shouldReencryptSecret(oldCiphertext)).toBe(true);
    expect(currentCrypto.shouldReencryptSecret('plaintext-secret')).toBe(true);
    expect(currentCrypto.shouldReencryptSecret(currentCiphertext)).toBe(false);
    expect(currentCrypto.getEncryptedSecretKeyId(currentCiphertext!)).toBe('current');
  });

  it('re-encrypts legacy and old-key values to the active v2 key id', async () => {
    const legacyCrypto = await loadSecretCrypto({
      APP_ENCRYPTION_KEY: 'legacy-key-material'
    });
    const legacyCiphertext = legacyCrypto.encryptSecret('legacy-secret');

    const currentCrypto = await loadSecretCrypto({
      APP_ENCRYPTION_KEY: 'legacy-key-material',
      APP_ENCRYPTION_KEY_ID: 'current',
      APP_ENCRYPTION_KEYRING: JSON.stringify({ current: 'current-key-material' })
    });

    const rotated = currentCrypto.reencryptSecret(legacyCiphertext);
    expect(rotated).toMatch(/^enc:v2:current:/);
    expect(currentCrypto.decryptSecret(rotated)).toBe('legacy-secret');
  });

  it('requires an active key id for explicit re-encryption', async () => {
    const { reencryptSecret } = await loadSecretCrypto({
      APP_ENCRYPTION_KEY: 'current-key-material'
    });

    expect(() => reencryptSecret('plaintext-secret')).toThrow('APP_ENCRYPTION_KEY_ID');
  });

  describe('AAD binding (v3)', () => {
    it('encrypts with v3 prefix when aad is provided', async () => {
      const { encryptSecret, isEncryptedSecret } = await loadSecretCrypto({
        APP_ENCRYPTION_KEY: 'current-key-material',
        APP_ENCRYPTION_KEY_ID: 'current',
      });

      const encrypted = encryptSecret('hello', { aad: 'webhooks.secret' });
      expect(encrypted).toMatch(/^enc:v3:current:/);
      expect(isEncryptedSecret(encrypted!)).toBe(true);
    });

    it('round-trips with matching aad', async () => {
      const { encryptSecret, decryptSecret } = await loadSecretCrypto({
        APP_ENCRYPTION_KEY: 'current-key-material',
        APP_ENCRYPTION_KEY_ID: 'current',
      });

      const encrypted = encryptSecret('hello', { aad: 'webhooks.secret' });
      expect(decryptSecret(encrypted, { aad: 'webhooks.secret' })).toBe('hello');
    });

    it('refuses to decrypt with a different aad', async () => {
      const { encryptSecret, decryptSecret } = await loadSecretCrypto({
        APP_ENCRYPTION_KEY: 'current-key-material',
        APP_ENCRYPTION_KEY_ID: 'current',
      });

      const encrypted = encryptSecret('hello', { aad: 'sso_providers.client_secret' });
      expect(() => decryptSecret(encrypted, { aad: 'webhooks.secret' })).toThrow();
    });

    it('refuses to decrypt v3 without aad', async () => {
      const crypto = await loadSecretCrypto({
        APP_ENCRYPTION_KEY: 'current-key-material',
        APP_ENCRYPTION_KEY_ID: 'current',
      });

      const encrypted = crypto.encryptSecret('hello', { aad: 'webhooks.secret' });
      const error = caughtError(() => crypto.decryptSecret(encrypted));
      expect(crypto.SecretKeyMaterialError).toBeTypeOf('function');
      expect(error).toBeInstanceOf(crypto.SecretKeyMaterialError);
      expect(error).toMatchObject({ message: 'AAD is required to decrypt v3 secrets' });
    });

    it('continues to decrypt v2 (no aad) without breaking', async () => {
      const { encryptSecret, decryptSecret } = await loadSecretCrypto({
        APP_ENCRYPTION_KEY: 'current-key-material',
        APP_ENCRYPTION_KEY_ID: 'current',
      });

      const v2 = encryptSecret('hello');
      expect(v2).toMatch(/^enc:v2:/);
      expect(decryptSecret(v2)).toBe('hello');
      // v2 also decrypts when callers pass aad (ignored for v2).
      expect(decryptSecret(v2, { aad: 'whatever' })).toBe('hello');
    });

    it('encryptSecret without opts.aad still produces v2 even when key id is configured', async () => {
      const { encryptSecret } = await loadSecretCrypto({
        APP_ENCRYPTION_KEY: 'current-key-material',
        APP_ENCRYPTION_KEY_ID: 'current',
      });

      const encrypted = encryptSecret('hello');
      expect(encrypted).toMatch(/^enc:v2:current:/);
    });

    it('detects v3 prefix via isEncryptedSecret', async () => {
      const { isEncryptedSecret } = await loadSecretCrypto();

      expect(isEncryptedSecret('enc:v3:current:something')).toBe(true);
    });

    it('returns key id for v3 ciphertext', async () => {
      const { encryptSecret, getEncryptedSecretKeyId } = await loadSecretCrypto({
        APP_ENCRYPTION_KEY: 'current-key-material',
        APP_ENCRYPTION_KEY_ID: 'current',
      });

      const encrypted = encryptSecret('hello', { aad: 'webhooks.secret' });
      expect(getEncryptedSecretKeyId(encrypted!)).toBe('current');
    });

    it('does not double-encrypt v3 values', async () => {
      const { encryptSecret } = await loadSecretCrypto({
        APP_ENCRYPTION_KEY: 'current-key-material',
        APP_ENCRYPTION_KEY_ID: 'current',
      });

      const encrypted = encryptSecret('hello', { aad: 'webhooks.secret' });
      expect(encryptSecret(encrypted, { aad: 'webhooks.secret' })).toBe(encrypted);
    });

    it('strict mode refuses to decrypt v2 ciphertext', async () => {
      const { encryptSecret, decryptSecret } = await loadSecretCrypto({
        APP_ENCRYPTION_KEY: 'current-key-material',
        APP_ENCRYPTION_KEY_ID: 'current',
      });

      // v2 ciphertext (no aad on encrypt path)
      const v2 = encryptSecret('hello');
      expect(v2).toMatch(/^enc:v2:/);

      // Without strict, v2 decrypts even when caller passes aad (AAD ignored).
      expect(decryptSecret(v2, { aad: 'webhooks.secret' })).toBe('hello');

      // With strict, v2 is refused — closes the downgrade-swap window for
      // columns that have completed the v2→v3 rotation.
      expect(() => decryptSecret(v2, { aad: 'webhooks.secret', strict: true })).toThrow(
        /Strict v3 requested but ciphertext is v2/i,
      );
    });

    it('strict mode does not affect v3 ciphertext', async () => {
      const { encryptSecret, decryptSecret } = await loadSecretCrypto({
        APP_ENCRYPTION_KEY: 'current-key-material',
        APP_ENCRYPTION_KEY_ID: 'current',
      });

      const v3 = encryptSecret('hello', { aad: 'webhooks.secret' });
      expect(decryptSecret(v3, { aad: 'webhooks.secret', strict: true })).toBe('hello');
    });

    it('decryptForColumn binds AAD from table+column', async () => {
      const { encryptSecret, decryptForColumn } = await loadSecretCrypto({
        APP_ENCRYPTION_KEY: 'current-key-material',
        APP_ENCRYPTION_KEY_ID: 'current',
      });

      const v3 = encryptSecret('hello', { aad: 'partners.settings' });
      expect(decryptForColumn('partners', 'settings', v3)).toBe('hello');

      // A ciphertext bound to partners.settings cannot be decrypted under
      // sites.settings — the cross-column swap defense.
      expect(() => decryptForColumn('sites', 'settings', v3)).toThrow();
    });

    it('reencryptSecret preserves aad binding when decrypting v3', async () => {
      const { encryptSecret, decryptSecret, reencryptSecret } = await loadSecretCrypto({
        APP_ENCRYPTION_KEY: 'current-key-material',
        APP_ENCRYPTION_KEY_ID: 'current',
      });

      const encrypted = encryptSecret('hello', { aad: 'webhooks.secret' });
      const rotated = reencryptSecret(encrypted, { aad: 'webhooks.secret' });
      expect(rotated).toMatch(/^enc:v3:current:/);
      expect(decryptSecret(rotated, { aad: 'webhooks.secret' })).toBe('hello');
    });

    it('throws on malformed v3 encrypted data', async () => {
      const { decryptSecret } = await loadSecretCrypto({
        APP_ENCRYPTION_KEY: 'current-key-material',
        APP_ENCRYPTION_KEY_ID: 'current',
      });

      expect(() => decryptSecret('enc:v3:bad-data', { aad: 'x' })).toThrow('Malformed encrypted secret');
    });
  });

  describe('domain-separated key material', () => {
    function expectedDerivedKey(source: string, domain: string): Buffer {
      const encryptionKey = createHash('sha256').update(source).digest();
      return createHmac('sha256', encryptionKey)
        .update(`breeze-secret-derived-key:v1\0${domain}`)
        .digest();
    }

    it('derives deterministic HMAC material without exposing a master key', async () => {
      const crypto = await loadSecretCrypto({
        APP_ENCRYPTION_KEY: 'active-key-material',
        APP_ENCRYPTION_KEY_ID: 'active',
      });

      const first = crypto.getSecretDerivedKeyMaterials('auth-browser-binding:v1');
      const second = crypto.getSecretDerivedKeyMaterials('auth-browser-binding:v1');

      expect(first.active).toEqual({
        keyId: 'active',
        key: expectedDerivedKey('active-key-material', 'auth-browser-binding:v1'),
      });
      expect(second).toEqual(first);
      expect(first).not.toHaveProperty('masterKey');
      expect(JSON.stringify(first)).not.toContain('active-key-material');
    });

    it('returns active and retained materials while keeping domains isolated', async () => {
      const crypto = await loadSecretCrypto({
        APP_ENCRYPTION_KEY: 'current-key-material',
        APP_ENCRYPTION_KEY_ID: 'current',
        APP_ENCRYPTION_KEYRING: JSON.stringify({
          old: 'old-key-material',
          current: 'current-key-material',
        }),
      });

      const binding = crypto.getSecretDerivedKeyMaterials('auth-browser-binding:v1');
      const other = crypto.getSecretDerivedKeyMaterials('another-domain:v1');

      expect(binding.active.keyId).toBe('current');
      expect(binding.retained.map((material) => material.keyId).sort()).toEqual(['current', 'old']);
      expect(binding.retained.find((material) => material.keyId === 'old')?.key).toEqual(
        expectedDerivedKey('old-key-material', 'auth-browser-binding:v1'),
      );
      expect(other.active.key).not.toEqual(binding.active.key);
    });
  });
});
