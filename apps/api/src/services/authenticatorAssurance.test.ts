import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import crypto from 'node:crypto';
import { db } from '../db';
import { MAX_REACHABLE_ASSURANCE } from '@breeze/shared';
import { verifyApprovalAssertion } from './approverWebAuthn';
import { verifyMobileSignature, consumeMobileAssertionNonce } from './mobileHwKey';
import { loadPartnerPolicy } from './authenticatorPolicy';
import type { AssertionProof, MobileHwKeyProof } from '@breeze/shared';
import {
  resolveApprovalAssurance,
  resolveElevationAssurance,
  assertApprovalAssurance,
  assertDecisionConsistent,
  StepUpRequiredError,
  L4_TRUSTED_PLATFORM_BOUND_BASES,
} from './authenticatorAssurance';
import type { AssuranceDecision } from './authenticatorAssurance';
import { stepUpRequiredBody } from './stepUpRequiredBody';
import type { PlatformBoundBasis } from '../db/schema/authenticatorDevices';
import * as anomalyMetrics from './anomalyMetrics';

vi.mock('../db', () => ({
  db: {
    select: vi.fn(),
    update: vi.fn(),
  },
}));

vi.mock('../db/schema', () => ({
  authenticatorDevices: {
    id: 'id',
    userId: 'userId',
    credentialId: 'credentialId',
    kind: 'kind',
    publicKey: 'publicKey',
    signCount: 'signCount',
    transports: 'transports',
    disabledAt: 'disabledAt',
    lastUsedAt: 'lastUsedAt',
    platformBoundBasis: 'platformBoundBasis',
    attestationVerifiedAt: 'attestationVerifiedAt',
  },
}));

vi.mock('./approverWebAuthn', () => ({
  verifyApprovalAssertion: vi.fn(),
}));

// Phase 3: the mobile_hw_key branch consumes the single-use assertion nonce and
// verifies an RSA-SHA256 signature over it. verifyMobileSignature is the REAL
// implementation here (proven below with node-generated RSA keys, mirroring
// react-native-biometrics); only the redis-backed nonce consume is mocked.
vi.mock('./mobileHwKey', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./mobileHwKey')>();
  return {
    ...actual,
    consumeMobileAssertionNonce: vi.fn(),
  };
});

// #1374: the L4 rung emits a basis/outcome counter through the anomaly-metrics
// shim. Mocked (not spied) because authenticatorAssurance takes a NAMED import,
// which vi.spyOn on the ESM namespace cannot intercept.
vi.mock('./anomalyMetrics', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./anomalyMetrics')>();
  return { ...actual, recordAuthenticatorL4Basis: vi.fn() };
});

// Phase 4: mock loadPartnerPolicy (it shares the db.select mock with the device
// lookup, so we control it directly); keep isEnforcing REAL (it's pure).
vi.mock('./authenticatorPolicy', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./authenticatorPolicy')>();
  return { ...actual, loadPartnerPolicy: vi.fn().mockResolvedValue(null) };
});

const mockDb = db as unknown as {
  select: ReturnType<typeof vi.fn>;
  update: ReturnType<typeof vi.fn>;
};
const mockVerify = verifyApprovalAssertion as unknown as ReturnType<typeof vi.fn>;
const mockConsumeNonce = consumeMobileAssertionNonce as unknown as ReturnType<typeof vi.fn>;
const mockLoadPolicy = loadPartnerPolicy as unknown as ReturnType<typeof vi.fn>;
const mockRecordL4Basis = anomalyMetrics.recordAuthenticatorL4Basis as unknown as ReturnType<
  typeof vi.fn
>;

const PROOF: AssertionProof = {
  type: 'webauthn_platform',
  credentialId: 'cred-123',
  authenticatorData: 'auth-data',
  clientDataJSON: 'client-data',
  signature: 'sig',
  userHandle: null,
};

// REAL RSA test vectors — exactly what react-native-biometrics produces on a
// physical device: an RSA-2048 keypair, SPKI DER public key (base64) stored as
// the device publicKey, and an RSA-SHA256 (base64) signature over the nonce.
// No device needed; this proves the cryptographic signature contract.
function makeDeviceKeypair() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const spkiB64 = publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
  return { spkiB64, privateKey };
}
function signNonce(privateKey: crypto.KeyObject, nonce: string) {
  return crypto.sign('RSA-SHA256', Buffer.from(nonce, 'utf8'), privateKey).toString('base64');
}
function mobileProof(over: Partial<MobileHwKeyProof> = {}): MobileHwKeyProof {
  return {
    type: 'mobile_hw_key',
    credentialId: 'mobile-dev-1', // carries the approver device id
    nonce: 'server-nonce-xyz',
    signature: 'placeholder',
    ...over,
  };
}

/** Wire up the chainable db mocks; `capture.updateSet` holds the values passed
 * to `db.update(...).set({...})` so we can assert the signCount bump. */
function setupDbMocks(device: Record<string, unknown> | null) {
  const capture: { updateSet?: Record<string, unknown> } = {};

  mockDb.select.mockReturnValue({
    from: vi.fn(() => ({
      where: vi.fn(() => ({
        limit: vi.fn().mockResolvedValue(device ? [device] : []),
      })),
    })),
  });

  mockDb.update.mockReturnValue({
    set: vi.fn((values: Record<string, unknown>) => {
      capture.updateSet = values;
      return { where: vi.fn().mockResolvedValue(undefined) };
    }),
  });

  return capture;
}

describe('assertApprovalAssurance (Phase 2: verify a presented proof, non-blocking)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('no proof → unchanged session_tap / level 1 (non-enforcing policy: never blocks)', async () => {
    setupDbMocks(null);
    // An explicit "not required" policy, so the result cannot depend on
    // whether the platform default date has passed on the wall clock.
    mockLoadPolicy.mockResolvedValueOnce({ requireEnrollment: false, enforceFrom: null, floorOverrides: {} });
    const d = await assertApprovalAssurance({
      approvalId: 'appr-1',
      userId: 'user-1',
      riskTier: 'high',
    });
    expect(d.decidedVia).toBe('session_tap');
    expect(d.decidedAssuranceLevel).toBe(1);
    expect(d.authenticatorDeviceId).toBeNull();
    expect(mockDb.select).not.toHaveBeenCalled();
    expect(mockVerify).not.toHaveBeenCalled();
  });

  it('an approve reads the policy BEFORE verifying a proof: a policy-read fault spends no challenge', async () => {
    setupDbMocks({ id: 'dev-1', credentialId: 'cred-123', publicKey: 'pub', signCount: 2, transports: ['internal'] });
    mockVerify.mockResolvedValue({ verified: true, newSignCount: 5 });
    mockConsumeNonce.mockResolvedValue({ nonce: 'server-nonce-xyz', issuedAt: Date.now() });
    mockLoadPolicy.mockRejectedValueOnce(new Error('pool exhausted')).mockRejectedValueOnce(new Error('pool exhausted'));

    await expect(
      assertApprovalAssurance({ approvalId: 'appr-1', userId: 'user-1', riskTier: 'high', proof: PROOF, decision: 'approved' }),
    ).rejects.toThrow('pool exhausted');
    await expect(
      assertApprovalAssurance({ approvalId: 'appr-1', userId: 'user-1', riskTier: 'high', proof: mobileProof(), decision: 'approved' }),
    ).rejects.toThrow('pool exhausted');

    expect(mockVerify).not.toHaveBeenCalled();
    expect(mockConsumeNonce).not.toHaveBeenCalled();
  });

  it('valid proof → webauthn_platform / level 2, device id, signCount bumped', async () => {
    const capture = setupDbMocks({
      id: 'dev-1',
      credentialId: 'cred-123',
      publicKey: 'pub',
      signCount: 2,
      transports: ['internal'],
    });
    mockVerify.mockResolvedValue({ verified: true, newSignCount: 5 });

    const d = await assertApprovalAssurance({
      approvalId: 'appr-1',
      userId: 'user-1',
      riskTier: 'medium',
      proof: PROOF,
    });

    expect(d.decidedVia).toBe('webauthn_platform');
    expect(d.decidedAssuranceLevel).toBe(2);
    expect(d.authenticatorDeviceId).toBe('dev-1');
    expect(d.requiredLevel).toBe(2); // medium tier required level, unchanged
    expect(mockVerify).toHaveBeenCalledOnce();
    expect(capture.updateSet?.signCount).toBe(5);
    expect(capture.updateSet?.lastUsedAt).toBeInstanceOf(Date);
  });

  it.each(['low', 'medium', 'high'] as const)(
    'a verified device proof at %s reaches exactly MAX_REACHABLE_ASSURANCE (no higher level is producible)',
    async (riskTier) => {
      setupDbMocks({ id: 'dev-1', credentialId: 'cred-123', publicKey: 'pub', signCount: 2, transports: ['internal'] });
      mockVerify.mockResolvedValue({ verified: true, newSignCount: 5 });
      const d = await assertApprovalAssurance({ approvalId: 'appr-1', userId: 'user-1', riskTier, proof: PROOF });
      expect(d.decidedAssuranceLevel).toBe(MAX_REACHABLE_ASSURANCE[riskTier]);
    },
  );

  it('proof present but device not found → throws', async () => {
    setupDbMocks(null);
    await expect(
      assertApprovalAssurance({
        approvalId: 'appr-1',
        userId: 'user-1',
        riskTier: 'high',
        proof: PROOF,
      }),
    ).rejects.toThrow();
    expect(mockVerify).not.toHaveBeenCalled();
  });

  it('proof present but verification fails → throws (no silent downgrade)', async () => {
    setupDbMocks({
      id: 'dev-1',
      credentialId: 'cred-123',
      publicKey: 'pub',
      signCount: 2,
      transports: ['internal'],
    });
    mockVerify.mockResolvedValue({ verified: false, newSignCount: 0 });

    await expect(
      assertApprovalAssurance({
        approvalId: 'appr-1',
        userId: 'user-1',
        riskTier: 'high',
        proof: PROOF,
      }),
    ).rejects.toThrow();
    expect(mockDb.update).not.toHaveBeenCalled();
  });
});

describe('assertApprovalAssurance — mobile_hw_key (L2)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('valid mobile proof → mobile_hw_key / level 2, device id, signCount bumped (REAL RSA sig)', async () => {
    const { spkiB64, privateKey } = makeDeviceKeypair();
    const nonce = 'server-nonce-xyz';
    const capture = setupDbMocks({
      id: 'mobile-dev-1',
      userId: 'user-1',
      credentialId: null, // mobile devices never set credentialId
      kind: 'mobile_hw_key',
      publicKey: spkiB64,
      publicKeyAlg: 'RS256',
      signCount: 7,
    });
    mockConsumeNonce.mockResolvedValue({ nonce, issuedAt: Date.now() });

    const d = await assertApprovalAssurance({
      approvalId: 'appr-1',
      userId: 'user-1',
      riskTier: 'medium',
      proof: mobileProof({ nonce, signature: signNonce(privateKey, nonce) }),
    });

    expect(mockConsumeNonce).toHaveBeenCalledWith('appr-1', 'user-1');
    expect(d.decidedVia).toBe('mobile_hw_key');
    expect(d.decidedAssuranceLevel).toBe(2);
    expect(d.authenticatorDeviceId).toBe('mobile-dev-1');
    // anti-clone counter advances even though the mobile signer carries no counter
    expect(capture.updateSet?.signCount).toBe(8);
    expect(capture.updateSet?.lastUsedAt).toBeInstanceOf(Date);
    // the webauthn verifier is never touched on the mobile path
    expect(mockVerify).not.toHaveBeenCalled();
  });

  it('mobile proof signed over a DIFFERENT nonce → throws (wrong-nonce rejected)', async () => {
    const { spkiB64, privateKey } = makeDeviceKeypair();
    const issuedNonce = 'server-nonce-xyz';
    setupDbMocks({
      id: 'mobile-dev-1',
      userId: 'user-1',
      credentialId: null,
      kind: 'mobile_hw_key',
      publicKey: spkiB64,
      publicKeyAlg: 'RS256',
      signCount: 7,
    });
    mockConsumeNonce.mockResolvedValue({ nonce: issuedNonce, issuedAt: Date.now() });

    await expect(
      assertApprovalAssurance({
        approvalId: 'appr-1',
        userId: 'user-1',
        riskTier: 'high',
        // signature is over a stale/forged nonce, proof.nonce still equals issued
        proof: mobileProof({ nonce: issuedNonce, signature: signNonce(privateKey, 'other-nonce') }),
      }),
    ).rejects.toThrow();
    expect(mockDb.update).not.toHaveBeenCalled();
  });

  it('mobile proof signed by a DIFFERENT key → throws (wrong-key rejected)', async () => {
    const enrolled = makeDeviceKeypair();
    const attacker = makeDeviceKeypair();
    const nonce = 'server-nonce-xyz';
    setupDbMocks({
      id: 'mobile-dev-1',
      userId: 'user-1',
      credentialId: null,
      kind: 'mobile_hw_key',
      publicKey: enrolled.spkiB64, // stored = the enrolled device's key
      publicKeyAlg: 'RS256',
      signCount: 7,
    });
    mockConsumeNonce.mockResolvedValue({ nonce, issuedAt: Date.now() });

    await expect(
      assertApprovalAssurance({
        approvalId: 'appr-1',
        userId: 'user-1',
        riskTier: 'high',
        proof: mobileProof({ nonce, signature: signNonce(attacker.privateKey, nonce) }),
      }),
    ).rejects.toThrow();
    expect(mockDb.update).not.toHaveBeenCalled();
  });

  it('mobile proof.nonce mismatching the consumed server nonce → throws (replay/tamper)', async () => {
    const { spkiB64, privateKey } = makeDeviceKeypair();
    const clientNonce = 'client-claims-this';
    setupDbMocks({
      id: 'mobile-dev-1',
      userId: 'user-1',
      credentialId: null,
      kind: 'mobile_hw_key',
      publicKey: spkiB64,
      publicKeyAlg: 'RS256',
      signCount: 7,
    });
    // server issued a different nonce than the proof claims
    mockConsumeNonce.mockResolvedValue({ nonce: 'the-real-server-nonce', issuedAt: Date.now() });

    await expect(
      assertApprovalAssurance({
        approvalId: 'appr-1',
        userId: 'user-1',
        riskTier: 'high',
        proof: mobileProof({ nonce: clientNonce, signature: signNonce(privateKey, clientNonce) }),
      }),
    ).rejects.toThrow();
    expect(mockDb.update).not.toHaveBeenCalled();
  });

  it('mobile proof with no live server nonce (expired/never issued) → throws', async () => {
    const { spkiB64, privateKey } = makeDeviceKeypair();
    const nonce = 'server-nonce-xyz';
    setupDbMocks({
      id: 'mobile-dev-1',
      userId: 'user-1',
      credentialId: null,
      kind: 'mobile_hw_key',
      publicKey: spkiB64,
      publicKeyAlg: 'RS256',
      signCount: 7,
    });
    mockConsumeNonce.mockResolvedValue(null); // getdel returned nothing

    await expect(
      assertApprovalAssurance({
        approvalId: 'appr-1',
        userId: 'user-1',
        riskTier: 'high',
        proof: mobileProof({ nonce, signature: signNonce(privateKey, nonce) }),
      }),
    ).rejects.toThrow();
    expect(mockDb.update).not.toHaveBeenCalled();
  });

  it('mobile proof but device not found (wrong id / disabled) → throws', async () => {
    setupDbMocks(null);
    await expect(
      assertApprovalAssurance({
        approvalId: 'appr-1',
        userId: 'user-1',
        riskTier: 'high',
        proof: mobileProof(),
      }),
    ).rejects.toThrow();
    expect(mockConsumeNonce).not.toHaveBeenCalled();
    expect(mockDb.update).not.toHaveBeenCalled();
  });

  it('malformed mobile signature → verifyMobileSignature false → throws (never silently L2)', async () => {
    const { spkiB64 } = makeDeviceKeypair();
    const nonce = 'server-nonce-xyz';
    setupDbMocks({
      id: 'mobile-dev-1',
      userId: 'user-1',
      credentialId: null,
      kind: 'mobile_hw_key',
      publicKey: spkiB64,
      publicKeyAlg: 'RS256',
      signCount: 7,
    });
    mockConsumeNonce.mockResolvedValue({ nonce, issuedAt: Date.now() });

    await expect(
      assertApprovalAssurance({
        approvalId: 'appr-1',
        userId: 'user-1',
        riskTier: 'high',
        proof: mobileProof({ nonce, signature: '@@not base64@@' }),
      }),
    ).rejects.toThrow();
    expect(mockDb.update).not.toHaveBeenCalled();
  });

  // PIN step-up cases removed: the static approver PIN was dropped in favor of
  // the L3-recency / L4-reauth ladder (see authenticator registration redesign).
  // The new L3/L4 cases are added in the assurance-ladder task.
});

describe('assertApprovalAssurance — L3 recency + L4 re-auth (no PIN)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockLoadPolicy.mockResolvedValue(null);
  });

  /** A valid high-tier (L3) mobile approval context. `challengeAgeMs` controls
   * how long ago the assertion challenge was issued — fresh satisfies the
   * recency window, stale fails it. The recency timestamp is the issued-at the
   * *consume path itself returns* (Redis carries it alongside the nonce) — the
   * decide route does NOT thread it; the guard derives it internally. This
   * mirrors the real callers (approvals.ts / pam.ts), which pass NO
   * challengeIssuedAt. The signature is REAL (RSA over the nonce) and the device
   * row is wired through the shared db mock. */
  function highApprovalCtx(opts: { challengeAgeMs?: number; isPlatformBound?: boolean } = {}) {
    const { spkiB64, privateKey } = makeDeviceKeypair();
    const nonce = 'server-nonce-L3';
    setupDbMocks({
      id: 'mobile-dev-1',
      userId: 'user-1',
      credentialId: null,
      kind: 'mobile_hw_key',
      publicKey: spkiB64,
      publicKeyAlg: 'RS256',
      signCount: 0,
      isPlatformBound: opts.isPlatformBound ?? true,
      platformBoundBasis: 'ios_se_p256_app_attest',
      attestationVerifiedAt: new Date(),
    });
    // consume returns the issued-at the server stored with the nonce — this is
    // the recency clock, derived server-side, never client/route supplied.
    mockConsumeNonce.mockResolvedValue({
      nonce,
      issuedAt: Date.now() - (opts.challengeAgeMs ?? 5_000),
    });
    return {
      approvalId: 'appr-1',
      userId: 'user-1',
      riskTier: 'high' as const,
      proof: mobileProof({ nonce, signature: signNonce(privateKey, nonce) }),
    };
  }

  /** A critical-tier (L4) mobile approval context. Adds the platform-bound key +
   * fresh re-auth flag on top of the L3 recency requirement. `reauthVerified` is
   * the ONLY route-supplied factor (a fresh re-auth completed at the decide
   * surface); recency is still derived from the consumed nonce's issued-at. */
  function criticalCtx(opts: {
    reauth?: boolean;
    isPlatformBound?: boolean;
    challengeAgeMs?: number;
    /** #1374: WHY the key counts as platform-bound. Defaults to a genuinely
     * attested Secure-Enclave basis so every pre-#1374 case keeps its meaning. */
    platformBoundBasis?: PlatformBoundBasis;
    attestationVerifiedAt?: Date | null;
  } = {}) {
    const { spkiB64, privateKey } = makeDeviceKeypair();
    const nonce = 'server-nonce-L4';
    setupDbMocks({
      id: 'mobile-dev-1',
      userId: 'user-1',
      credentialId: null,
      kind: 'mobile_hw_key',
      publicKey: spkiB64,
      publicKeyAlg: 'RS256',
      signCount: 0,
      isPlatformBound: opts.isPlatformBound ?? true,
      platformBoundBasis: opts.platformBoundBasis ?? 'ios_se_p256_app_attest',
      attestationVerifiedAt:
        opts.attestationVerifiedAt === undefined ? new Date() : opts.attestationVerifiedAt,
    });
    mockConsumeNonce.mockResolvedValue({
      nonce,
      issuedAt: Date.now() - (opts.challengeAgeMs ?? 5_000),
    });
    return {
      approvalId: 'appr-1',
      userId: 'user-1',
      riskTier: 'critical' as const,
      proof: mobileProof({ nonce, signature: signNonce(privateKey, nonce) }),
      reauthVerified: opts.reauth ?? false,
    };
  }

  // L3: a valid signature whose challenge is within TTL satisfies high; expired fails.
  it('L3 (high) accepts a fresh signature and rejects an expired challenge', async () => {
    const fresh = await assertApprovalAssurance(highApprovalCtx({ challengeAgeMs: 10_000 }));
    expect(fresh.decidedAssuranceLevel).toBe(3);
    await expect(assertApprovalAssurance(highApprovalCtx({ challengeAgeMs: 130_000 })))
      .rejects.toThrow(/expired|recency/i);
  });

  // The breakage the verifier caught: a real high-tier caller passes NO
  // challengeIssuedAt — recency must come from the consumed nonce, not throw.
  it('L3 (high) resolves WITHOUT a route-supplied challengeIssuedAt (real-caller shape)', async () => {
    const ctx = highApprovalCtx({ challengeAgeMs: 10_000 });
    // sanity: the context the routes build carries no recency param of its own
    expect('challengeIssuedAt' in ctx).toBe(false);
    const d = await assertApprovalAssurance(ctx);
    expect(d.decidedAssuranceLevel).toBe(3);
  });

  // L4: critical needs hardware-bound key AND a fresh re-auth assertion.
  it('L4 (critical) requires hardware-bound key + fresh re-auth', async () => {
    await expect(assertApprovalAssurance(criticalCtx({ reauth: false })))
      .rejects.toThrow(/re-?auth/i);
    const ok = await assertApprovalAssurance(criticalCtx({ reauth: true, isPlatformBound: true }));
    expect(ok.decidedAssuranceLevel).toBe(4);
  });

  // L4: a critical approval on a non-platform-bound key is rejected even with re-auth.
  it('L4 (critical) rejects a non-platform-bound key', async () => {
    await expect(assertApprovalAssurance(criticalCtx({ reauth: true, isPlatformBound: false })))
      .rejects.toThrow();
  });

  // PIN is gone: no pin in context, high still satisfiable by signature + recency alone.
  it('does not require a PIN for high', async () => {
    const r = await assertApprovalAssurance(highApprovalCtx({ challengeAgeMs: 5_000 }));
    expect(r.decidedAssuranceLevel).toBe(3);
  });

  // #1374 — the reported gap: pre-#1374 mobile registration set
  // is_platform_bound=true unconditionally with NO attestation of any kind, so a
  // software RSA key read as an L4-capable hardware factor. L4 now additionally
  // requires a basis in L4_TRUSTED_PLATFORM_BOUND_BASES.
  describe('#1374 — L4 requires a trusted platform-bound basis, not just the boolean', () => {
    afterEach(() => {
      delete process.env.BREEZE_AUTHENTICATOR_ATTESTATION_ENFORCED;
    });

    it('denies critical when the basis is legacy_unattested even though isPlatformBound is true', async () => {
      await expect(
        assertApprovalAssurance(
          criticalCtx({
            reauth: true,
            isPlatformBound: true,
            platformBoundBasis: 'legacy_unattested',
            attestationVerifiedAt: null,
          }),
        ),
      ).rejects.toThrow(StepUpRequiredError);
    });

    it('denies critical for an unattested (post-#1374) registration', async () => {
      await expect(
        assertApprovalAssurance(
          criticalCtx({
            reauth: true,
            isPlatformBound: true,
            platformBoundBasis: 'unattested',
            attestationVerifiedAt: null,
          }),
        ),
      ).rejects.toThrow(StepUpRequiredError);
    });

    it('denies critical for an iOS RSA-keychain App Attest basis (attested app, unattested key)', async () => {
      // App Attest proves a genuine app instance vouched for the SPKI; it does
      // NOT prove the RSA private key lives in hardware (the Secure Enclave
      // holds only P-256 keys). Deliberately outside the trusted set.
      await expect(
        assertApprovalAssurance(
          criticalCtx({
            reauth: true,
            isPlatformBound: true,
            platformBoundBasis: 'ios_keychain_rsa_app_attest',
            attestationVerifiedAt: new Date(),
          }),
        ),
      ).rejects.toThrow(StepUpRequiredError);
    });

    it('denies critical when a trusted hardware basis carries no attestation_verified_at', async () => {
      await expect(
        assertApprovalAssurance(
          criticalCtx({
            reauth: true,
            isPlatformBound: true,
            platformBoundBasis: 'ios_se_p256_app_attest',
            attestationVerifiedAt: null,
          }),
        ),
      ).rejects.toThrow(StepUpRequiredError);
    });

    it.each([
      'ios_se_p256_app_attest',
      'android_tee_key_attestation',
      'android_strongbox_key_attestation',
    ] as const)('allows critical for attested basis %s', async (basis) => {
      const d = await assertApprovalAssurance(
        criticalCtx({
          reauth: true,
          isPlatformBound: true,
          platformBoundBasis: basis,
          attestationVerifiedAt: new Date(),
        }),
      );
      expect(d.decidedAssuranceLevel).toBe(4);
    });

    // Documented weaker exception (#1374 Q3): browser registration requests
    // attestationType 'none' and derives platform-bound from backup-eligibility
    // flags, so there is no attestation to time-stamp. Tightening it is a
    // separate decision — it must NOT need attestation_verified_at here.
    it('allows critical for webauthn_backup_flags with a null attestation_verified_at', async () => {
      const d = await assertApprovalAssurance(
        criticalCtx({
          reauth: true,
          isPlatformBound: true,
          platformBoundBasis: 'webauthn_backup_flags',
          attestationVerifiedAt: null,
        }),
      );
      expect(d.decidedAssuranceLevel).toBe(4);
    });

    it('allows a legacy basis at critical when enforcement is switched OFF (break-glass)', async () => {
      process.env.BREEZE_AUTHENTICATOR_ATTESTATION_ENFORCED = 'false';
      const d = await assertApprovalAssurance(
        criticalCtx({
          reauth: true,
          isPlatformBound: true,
          platformBoundBasis: 'legacy_unattested',
          attestationVerifiedAt: null,
        }),
      );
      expect(d.decidedAssuranceLevel).toBe(4);
    });

    // The flag is a break-glass revert for a CRITICAL-tier bypass; an
    // unrecognized value must not silently disable enforcement.
    it('keeps enforcing when the flag carries an unrecognized value (typo fails CLOSED)', async () => {
      process.env.BREEZE_AUTHENTICATOR_ATTESTATION_ENFORCED = 'flase';
      await expect(
        assertApprovalAssurance(
          criticalCtx({
            reauth: true,
            isPlatformBound: true,
            platformBoundBasis: 'legacy_unattested',
            attestationVerifiedAt: null,
          }),
        ),
      ).rejects.toThrow(StepUpRequiredError);
    });

    it('still denies critical for a non-platform-bound device regardless of basis', async () => {
      await expect(
        assertApprovalAssurance(
          criticalCtx({
            reauth: true,
            isPlatformBound: false,
            platformBoundBasis: 'ios_se_p256_app_attest',
            attestationVerifiedAt: new Date(),
          }),
        ),
      ).rejects.toThrow(StepUpRequiredError);
    });

    it('does not affect the high tier — L3 never consults the basis', async () => {
      const d = await assertApprovalAssurance(highApprovalCtx({ isPlatformBound: false }));
      expect(d.decidedAssuranceLevel).toBe(3);
    });

    // The basis check must run BEFORE the re-auth check, so an untrusted basis
    // is reported as a step-up (the honest achieved level is L3) rather than
    // masquerading as a missing re-auth the technician could satisfy.
    it('reports an untrusted basis as StepUpRequired even when re-auth is missing', async () => {
      await expect(
        assertApprovalAssurance(
          criticalCtx({
            reauth: false,
            isPlatformBound: true,
            platformBoundBasis: 'legacy_unattested',
            attestationVerifiedAt: null,
          }),
        ),
      ).rejects.toThrow(StepUpRequiredError);
    });

    it('records the basis and outcome on every critical-tier decision', async () => {
      await expect(
        assertApprovalAssurance(
          criticalCtx({
            reauth: true,
            isPlatformBound: true,
            platformBoundBasis: 'legacy_unattested',
            attestationVerifiedAt: null,
          }),
        ),
      ).rejects.toThrow(StepUpRequiredError);
      expect(mockRecordL4Basis).toHaveBeenCalledWith('legacy_unattested', 'denied');
    });

    // #13278: the 403 must let a client tell "registered but not attested"
    // from "not registered". The reason is the case distinction and nothing else.
    it.each([
      ['untrusted basis', { isPlatformBound: true, platformBoundBasis: 'legacy_unattested', attestationVerifiedAt: null }],
      ['not platform-bound', { isPlatformBound: false, platformBoundBasis: 'ios_se_p256_app_attest', attestationVerifiedAt: new Date() }],
    ] as const)('tags the step-up refusal device_not_attested (%s)', async (_label, device) => {
      const err = await assertApprovalAssurance(criticalCtx({ reauth: true, ...device })).catch((e) => e);
      expect(err).toBeInstanceOf(StepUpRequiredError);
      expect(err).toMatchObject({ requiredLevel: 4, achievedLevel: 3, reason: 'device_not_attested' });
      expect(stepUpRequiredBody(err)).toEqual({
        error: 'step_up_required',
        requiredLevel: 4,
        reason: 'device_not_attested',
      });
    });

    it('carries no reason when the approve had no device proof at all (not registered)', async () => {
      const err = new StepUpRequiredError(4, 1);
      expect(err.reason).toBeUndefined();
      expect(stepUpRequiredBody(err)).toEqual({ error: 'step_up_required', requiredLevel: 4 });
    });

    it('records an allowed outcome for a trusted basis', async () => {
      await assertApprovalAssurance(
        criticalCtx({
          reauth: true,
          isPlatformBound: true,
          platformBoundBasis: 'android_strongbox_key_attestation',
          attestationVerifiedAt: new Date(),
        }),
      );
      expect(mockRecordL4Basis).toHaveBeenCalledWith('android_strongbox_key_attestation', 'allowed');
    });

    it('records would_deny (not denied) when enforcement is off, so the blast radius is visible either way', async () => {
      process.env.BREEZE_AUTHENTICATOR_ATTESTATION_ENFORCED = 'false';
      await assertApprovalAssurance(
        criticalCtx({
          reauth: true,
          isPlatformBound: true,
          platformBoundBasis: 'legacy_unattested',
          attestationVerifiedAt: null,
        }),
      );
      expect(mockRecordL4Basis).toHaveBeenCalledWith('legacy_unattested', 'would_deny');
    });
  });
});

describe('resolveApprovalAssurance (Phase 1: resolve-only, never blocks)', () => {
  it('reports the would-be required level scaled to risk tier', () => {
    expect(resolveApprovalAssurance('low').requiredLevel).toBe(1);
    expect(resolveApprovalAssurance('medium').requiredLevel).toBe(2);
    expect(resolveApprovalAssurance('high').requiredLevel).toBe(3);
    expect(resolveApprovalAssurance('critical').requiredLevel).toBe(4);
  });

  it('records every decision as a session tap at level 1 (no behavior change yet)', () => {
    for (const tier of ['low', 'medium', 'high', 'critical'] as const) {
      const d = resolveApprovalAssurance(tier);
      expect(d.decidedVia).toBe('session_tap');
      expect(d.decidedAssuranceLevel).toBe(1);
      expect(d.authenticatorDeviceId).toBeNull();
    }
  });
});

describe('resolveElevationAssurance', () => {
  it('maps the elevation smallint tier through to the resolver', () => {
    expect(resolveElevationAssurance(4).requiredLevel).toBe(4);
    expect(resolveElevationAssurance(1).requiredLevel).toBe(1);
    expect(resolveElevationAssurance(null).requiredLevel).toBe(2); // null → medium
  });
});

describe('assertApprovalAssurance — Phase 4 enforcement (partner policy, deny-safe)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockLoadPolicy.mockResolvedValue(null);
    setupDbMocks(null);
  });

  const ENFORCING = { requireEnrollment: true, enforceFrom: null, floorOverrides: {} as Record<string, number> };

  it('raises the required level from a partner floor override', async () => {
    mockLoadPolicy.mockResolvedValue({ requireEnrollment: false, enforceFrom: null, floorOverrides: { low: 2 } });
    const d = await assertApprovalAssurance({ approvalId: 'a', userId: 'u', riskTier: 'low', partnerId: 'p' });
    expect(d.requiredLevel).toBe(2); // default low floor is 1, raised to 2
  });

  it('BLOCKS an under-assured approve when enforcing → StepUpRequiredError', async () => {
    mockLoadPolicy.mockResolvedValue(ENFORCING); // medium requires L2; no proof = L1
    await expect(
      assertApprovalAssurance({ approvalId: 'a', userId: 'u', riskTier: 'medium', partnerId: 'p', decision: 'approved' }),
    ).rejects.toMatchObject({ name: 'StepUpRequiredError', requiredLevel: 2, achievedLevel: 1 });
  });

  it('NEVER blocks a DENY, even when enforcing and under-assured (the §12 fail-safe)', async () => {
    mockLoadPolicy.mockResolvedValue(ENFORCING);
    const d = await assertApprovalAssurance({ approvalId: 'a', userId: 'u', riskTier: 'critical', partnerId: 'p', decision: 'denied' });
    expect(d.decidedVia).toBe('session_tap');
    expect(d.decidedAssuranceLevel).toBe(1);
  });

  it('passes a sufficiently-assured approve under enforcement', async () => {
    mockLoadPolicy.mockResolvedValue(ENFORCING);
    const device = { id: 'dev-1', userId: 'u', credentialId: 'cred-123', publicKey: 'pk', signCount: 0, kind: 'webauthn_platform' };
    setupDbMocks(device);
    mockVerify.mockResolvedValue({ verified: true, newSignCount: 1 });
    const d = await assertApprovalAssurance({ approvalId: 'a', userId: 'u', riskTier: 'medium', partnerId: 'p', proof: PROOF, decision: 'approved' });
    expect(d.decidedAssuranceLevel).toBe(2); // meets required L2
    expect(d.requiredLevel).toBe(2);
  });

  it('GRACE: under-assured approve allowed (flagged) when enforceFrom is in the future', async () => {
    mockLoadPolicy.mockResolvedValue({ requireEnrollment: true, enforceFrom: new Date('2099-01-01T00:00:00Z'), floorOverrides: {} });
    const d = await assertApprovalAssurance({ approvalId: 'a', userId: 'u', riskTier: 'medium', partnerId: 'p', decision: 'approved' });
    expect(d.decidedAssuranceLevel).toBe(1);
    expect(d.graceDowngrade).toBe(true);
  });

  describe('platform default (no explicit enforcement choice)', () => {
    const original = process.env.APPROVER_ASSURANCE_DEFAULT_ENFORCE_FROM;
    const setDefaultFrom = (iso: string) => { process.env.APPROVER_ASSURANCE_DEFAULT_ENFORCE_FROM = iso; };
    afterEach(() => {
      if (original === undefined) delete process.env.APPROVER_ASSURANCE_DEFAULT_ENFORCE_FROM;
      else process.env.APPROVER_ASSURANCE_DEFAULT_ENFORCE_FROM = original;
    });

    it('before the platform date: an under-assured high/critical approve is allowed and flagged', async () => {
      setDefaultFrom('2999-01-01');
      mockLoadPolicy.mockResolvedValue(null);
      for (const riskTier of ['high', 'critical'] as const) {
        const d = await assertApprovalAssurance({ approvalId: 'a', userId: 'u', riskTier, partnerId: 'p', decision: 'approved' });
        expect(d.decidedAssuranceLevel).toBe(1);
        expect(d.graceDowngrade).toBe(true);
      }
    });

    it('from the platform date: no policy row BLOCKS an under-assured high approve at the L3 floor', async () => {
      setDefaultFrom('2000-01-01');
      mockLoadPolicy.mockResolvedValue(null);
      await expect(
        assertApprovalAssurance({ approvalId: 'a', userId: 'u', riskTier: 'high', partnerId: 'p', decision: 'approved' }),
      ).rejects.toMatchObject({ name: 'StepUpRequiredError', requiredLevel: 3, achievedLevel: 1 });
    });

    it('from the platform date: a blank enforcement choice blocks critical at the L4 floor', async () => {
      setDefaultFrom('2000-01-01');
      mockLoadPolicy.mockResolvedValue({ requireEnrollment: null, enforceFrom: null, floorOverrides: {} });
      await expect(
        assertApprovalAssurance({ approvalId: 'a', userId: 'u', riskTier: 'critical', partnerId: 'p', decision: 'approved' }),
      ).rejects.toMatchObject({ name: 'StepUpRequiredError', requiredLevel: 4, achievedLevel: 1 });
    });

    it('from the platform date: no partner at all also gets the platform default', async () => {
      setDefaultFrom('2000-01-01');
      mockLoadPolicy.mockResolvedValue(null);
      await expect(
        assertApprovalAssurance({ approvalId: 'a', userId: 'u', riskTier: 'high', partnerId: null, decision: 'approved' }),
      ).rejects.toMatchObject({ name: 'StepUpRequiredError' });
    });

    it('from the platform date: medium stays allowed-and-flagged under the default', async () => {
      setDefaultFrom('2000-01-01');
      mockLoadPolicy.mockResolvedValue(null);
      const d = await assertApprovalAssurance({ approvalId: 'a', userId: 'u', riskTier: 'medium', partnerId: 'p', decision: 'approved' });
      expect(d.decidedAssuranceLevel).toBe(1);
      expect(d.graceDowngrade).toBe(true);
    });

    it('from the platform date: an explicit "not required" choice is respected', async () => {
      setDefaultFrom('2000-01-01');
      mockLoadPolicy.mockResolvedValue({ requireEnrollment: false, enforceFrom: null, floorOverrides: {} });
      const d = await assertApprovalAssurance({ approvalId: 'a', userId: 'u', riskTier: 'critical', partnerId: 'p', decision: 'approved' });
      expect(d.decidedAssuranceLevel).toBe(1);
      expect(d.graceDowngrade).toBe(true);
    });

    it('from the platform date: a DENY is never blocked', async () => {
      setDefaultFrom('2000-01-01');
      mockLoadPolicy.mockResolvedValue(null);
      const d = await assertApprovalAssurance({ approvalId: 'a', userId: 'u', riskTier: 'critical', partnerId: 'p', decision: 'denied' });
      expect(d.decidedVia).toBe('session_tap');
    });
  });
});

// #1373: AssuranceDecision is a discriminated union on `decidedVia`, so the
// factor↔level↔device-id invariants are unrepresentable when illegal. These are
// COMPILE-TIME assertions — the `@ts-expect-error` lines fail `tsc` (and so the
// `test-api` typecheck/CI) if a future edit widens the type back into a flat
// record that permits the contradictory shapes. The runtime body just proves the
// legal shapes assign and the values round-trip.
describe('AssuranceDecision type (compile-time invariants)', () => {
  it('accepts the two legal factor shapes and rejects illegal combinations', () => {
    // Legal: session tap is exactly L1 with no device id.
    const sessionTap: AssuranceDecision = {
      requiredLevel: 3,
      decidedVia: 'session_tap',
      decidedAssuranceLevel: 1,
      authenticatorDeviceId: null,
    };
    // Legal: a verified L2+ factor always carries a device id (here L4).
    const l2Factor: AssuranceDecision = {
      requiredLevel: 4,
      decidedVia: 'webauthn_platform',
      decidedAssuranceLevel: 4,
      authenticatorDeviceId: 'dev-1',
      graceDowngrade: false,
    };
    expect(sessionTap.decidedAssuranceLevel).toBe(1);
    expect(l2Factor.authenticatorDeviceId).toBe('dev-1');

    // Illegal: session_tap above L1.
    // @ts-expect-error session_tap must be exactly L1
    const badSessionLevel: AssuranceDecision = {
      requiredLevel: 3,
      decidedVia: 'session_tap',
      decidedAssuranceLevel: 3,
      authenticatorDeviceId: null,
    };
    // Illegal: session_tap carrying a device id.
    // @ts-expect-error session_tap must have no device id
    const badSessionDevice: AssuranceDecision = {
      requiredLevel: 1,
      decidedVia: 'session_tap',
      decidedAssuranceLevel: 1,
      authenticatorDeviceId: 'dev-1',
    };
    // Illegal: an L2+ factor with a null device id.
    // @ts-expect-error an L2+ factor must record a device id
    const badFactorNoDevice: AssuranceDecision = {
      requiredLevel: 2,
      decidedVia: 'mobile_hw_key',
      decidedAssuranceLevel: 2,
      authenticatorDeviceId: null,
    };
    // Illegal: an L2+ factor recorded at L1.
    // @ts-expect-error an L2+ factor is never level 1
    const badFactorLevel1: AssuranceDecision = {
      requiredLevel: 2,
      decidedVia: 'mobile_hw_key',
      decidedAssuranceLevel: 1,
      authenticatorDeviceId: 'dev-1',
    };
    // Reference the bindings so they aren't "unused" (the type errors above are
    // the actual assertions; tsc verifies them).
    expect([badSessionLevel, badSessionDevice, badFactorNoDevice, badFactorLevel1]).toHaveLength(4);
  });
});

// #1373: the runtime `assertDecisionConsistent` backstop is now statically
// unreachable from any typed construction site, so the only way to exercise its
// fail-closed throw is to forge an inconsistent record via a cast — exactly the
// `as`-cast / untyped-build path the backstop exists to catch. These lock in
// that the belt-and-suspenders guard still fires.
describe('assertDecisionConsistent — runtime backstop (as-cast / untyped builds)', () => {
  it('throws on a session_tap recorded above L1', () => {
    const forged = {
      requiredLevel: 1,
      decidedVia: 'session_tap',
      decidedAssuranceLevel: 3,
      authenticatorDeviceId: null,
    } as unknown as AssuranceDecision;
    expect(() => assertDecisionConsistent(forged)).toThrow(/session_tap must be exactly L1/);
  });

  it('throws on an L2+ factor with a null device id', () => {
    const forged = {
      requiredLevel: 2,
      decidedVia: 'mobile_hw_key',
      decidedAssuranceLevel: 2,
      authenticatorDeviceId: null,
    } as unknown as AssuranceDecision;
    expect(() => assertDecisionConsistent(forged)).toThrow(/an L2\+ factor must record a device id/);
  });

  it('accepts the legal session-tap and L2+ shapes', () => {
    expect(() =>
      assertDecisionConsistent({
        requiredLevel: 1,
        decidedVia: 'session_tap',
        decidedAssuranceLevel: 1,
        authenticatorDeviceId: null,
      }),
    ).not.toThrow();
    expect(() =>
      assertDecisionConsistent({
        requiredLevel: 2,
        decidedVia: 'webauthn_platform',
        decidedAssuranceLevel: 2,
        authenticatorDeviceId: 'dev-1',
      }),
    ).not.toThrow();
  });
});

// --- #1374 W02: the approval path reads the algorithm from the DEVICE ROW ---
describe('assertApprovalAssurance — mobile public_key_alg (#1374 W02)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockLoadPolicy.mockResolvedValue(null);
  });

  function makeEcDeviceKeypair() {
    const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
    return { spkiB64: publicKey.export({ type: 'spki', format: 'der' }).toString('base64'), privateKey };
  }

  it('verifies an ES256 device with a real P-256 signature (Secure Enclave / StrongBox shape)', async () => {
    const { spkiB64, privateKey } = makeEcDeviceKeypair();
    const nonce = 'server-nonce-xyz';
    const capture = setupDbMocks({
      id: 'mobile-dev-1',
      userId: 'user-1',
      credentialId: null,
      kind: 'mobile_hw_key',
      publicKey: spkiB64,
      publicKeyAlg: 'ES256',
      signCount: 3,
    });
    mockConsumeNonce.mockResolvedValue({ nonce, issuedAt: Date.now() });

    const d = await assertApprovalAssurance({
      approvalId: 'appr-1',
      userId: 'user-1',
      riskTier: 'medium',
      proof: mobileProof({
        nonce,
        signature: crypto.sign('SHA256', Buffer.from(nonce, 'utf8'), privateKey).toString('base64'),
      }),
    });

    expect(d.decidedVia).toBe('mobile_hw_key');
    expect(d.decidedAssuranceLevel).toBe(2);
    expect(capture.updateSet?.signCount).toBe(4);
  });

  it('rejects an RSA key stored as ES256 — the row, not the proof, picks the algorithm', async () => {
    // Algorithm confusion the other way round: a row mislabelled ES256 must not
    // fall back to verifying its RSA signature.
    const { spkiB64, privateKey } = makeDeviceKeypair();
    const nonce = 'server-nonce-xyz';
    setupDbMocks({
      id: 'mobile-dev-1',
      userId: 'user-1',
      credentialId: null,
      kind: 'mobile_hw_key',
      publicKey: spkiB64,
      publicKeyAlg: 'ES256',
      signCount: 1,
    });
    mockConsumeNonce.mockResolvedValue({ nonce, issuedAt: Date.now() });

    await expect(
      assertApprovalAssurance({
        approvalId: 'appr-1',
        userId: 'user-1',
        riskTier: 'medium',
        proof: mobileProof({ nonce, signature: signNonce(privateKey, nonce) }),
      }),
    ).rejects.toThrow();
    expect(mockDb.update).not.toHaveBeenCalled();
  });

  it('throws (never silently verifies as RSA) when the stored public_key_alg is unrecognised', async () => {
    const { spkiB64, privateKey } = makeDeviceKeypair();
    const nonce = 'server-nonce-xyz';
    setupDbMocks({
      id: 'mobile-dev-1',
      userId: 'user-1',
      credentialId: null,
      kind: 'mobile_hw_key',
      publicKey: spkiB64,
      publicKeyAlg: 'HS256',
      signCount: 1,
    });
    mockConsumeNonce.mockResolvedValue({ nonce, issuedAt: Date.now() });

    await expect(
      assertApprovalAssurance({
        approvalId: 'appr-1',
        userId: 'user-1',
        riskTier: 'medium',
        proof: mobileProof({ nonce, signature: signNonce(privateKey, nonce) }),
      }),
    ).rejects.toThrow(/public_key_alg/);
    expect(mockDb.update).not.toHaveBeenCalled();
  });
});

// The cross-module half of the W02 fail-closed contract. Lives here rather than
// in authenticatorAttestation.test.ts because importing this module pulls in the
// db layer, which that pure-unit suite deliberately does not stand up.
describe('verifyPlatformAttestation is fail-closed against the L4 trusted set (#1374 W02/W03)', () => {
  it('never yields a basis that may reach critical tier from an unverifiable attestation', async () => {
    const { verifyPlatformAttestation } = await import('./authenticatorAttestation');
    const transcript = Buffer.alloc(32, 1);
    // Real verifier, real pinned Apple root, garbage blobs: iOS is wired as of
    // W03, so this now proves the LIVE path fails closed rather than that a
    // stub does. Both algorithms, because the basis split is algorithm-driven
    // and a bug there is exactly how a forged blob would reach L4.
    for (const publicKeyAlg of ['ES256', 'RS256'] as const) {
      for (const attestation of [
        { platform: 'ios' as const, attestationObject: 'x', keyId: 'k' },
        { platform: 'android' as const, certificateChain: ['a', 'b'], playIntegrityToken: 'jwt' },
      ]) {
        const result = await verifyPlatformAttestation({
          attestation,
          transcript,
          keyGenChallenge: transcript,
          publicKeySpkiB64: 'spki',
          publicKeyAlg,
        });
        expect(result.basis).toBe('unattested');
        expect(L4_TRUSTED_PLATFORM_BOUND_BASES.has(result.basis)).toBe(false);
      }
    }
  });
});
