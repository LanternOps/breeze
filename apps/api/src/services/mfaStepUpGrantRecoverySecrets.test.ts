import { describe, expect, it } from 'vitest';
import {
  forceRebootResourceDigest,
  recoveryCredentialMintResourceDigest,
  recoveryKeyRevealResourceDigest,
  stepUpGrantTtlSeconds,
} from './mfaStepUpGrant';

const DEVICE = 'abcdef12-3456-4789-8abc-def012345678';
const KEY = 'bcdef123-4567-4890-9bcd-ef0123456789';
const OTHER_KEY = 'cdef1234-5678-4901-abcd-f01234567890';
const SNAPSHOT = 'def12345-6789-4012-bcde-012345678901';
const RECOVERY = 'ef123456-789a-4123-8def-123456789012';

describe('recoveryKeyRevealResourceDigest', () => {
  it('binds the device and the one key', () => {
    const digest = recoveryKeyRevealResourceDigest({ deviceId: DEVICE, keyId: KEY });
    expect(digest).toMatch(/^sha256:[a-f0-9]{64}$/);
    expect(recoveryKeyRevealResourceDigest({ deviceId: DEVICE, keyId: OTHER_KEY })).not.toBe(digest);
  });

  it('never matches the force-reboot binding for the same device', () => {
    expect(recoveryKeyRevealResourceDigest({ deviceId: DEVICE, keyId: KEY })).not.toBe(forceRebootResourceDigest({ deviceId: DEVICE }));
  });
});

describe('recoveryCredentialMintResourceDigest', () => {
  it('binds the kind of credential as well as its target', () => {
    const token = recoveryCredentialMintResourceDigest({ kind: 'bmr_token', snapshotId: SNAPSHOT });
    const recovery = recoveryCredentialMintResourceDigest({ kind: 'bmr_recovery', snapshotId: SNAPSHOT });
    const code = recoveryCredentialMintResourceDigest({ kind: 'bmr_recovery_code', recoveryId: RECOVERY });
    expect(new Set([token, recovery, code]).size).toBe(3);
  });

  it('binds the snapshot', () => {
    expect(recoveryCredentialMintResourceDigest({ kind: 'bmr_token', snapshotId: SNAPSHOT }))
      .not.toBe(recoveryCredentialMintResourceDigest({ kind: 'bmr_token', snapshotId: RECOVERY }));
  });
});

describe('recovery secret grants keep the default single-use window', () => {
  it.each(['recovery_key_reveal', 'recovery_credential_mint'] as const)('%s', (operation) => {
    expect(stepUpGrantTtlSeconds(operation)).toBe(300);
  });
});
