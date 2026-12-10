import { describe, expect, it, vi } from 'vitest';

vi.mock('../db', () => ({
  db: {},
  withSystemDbAccessContext: vi.fn(),
}));

// The MFA seal here returns a value that does not open, standing in for any
// fault between sealing and writing.
vi.mock('./mfaSecretCrypto', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./mfaSecretCrypto')>();
  return {
    ...actual,
    encryptMfaTotpSecret: () => 'mfa:v1:AAAAAAAAAAAAAAAA.AAAAAAAAAAAAAAAAAAAAAA.AAAA',
  };
});

import { transformEncryptedColumnValue, type EncryptedColumnSpec } from './encryptedColumnTransform';
import { encryptSecret } from './secretCrypto';

const MFA: EncryptedColumnSpec = { table: 'users', column: 'mfa_secret', kind: 'text', ownKey: 'mfa', description: 'test' };

describe('MFA rewrap read-back', () => {
  it('refuses to hand back a rewrapped value that does not open with the same key', () => {
    process.env.APP_ENCRYPTION_KEY = 'test-general-key-material';
    process.env.APP_ENCRYPTION_KEY_ID = 'k1';
    const legacy = encryptSecret('JBSWY3DPEHPK3PXP', { aad: 'users.mfa_secret' })!;
    expect(() => transformEncryptedColumnValue(MFA, legacy)).toThrow(/did not read back/);
  });
});
