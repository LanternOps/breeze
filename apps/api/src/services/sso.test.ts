import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  decodeIdToken,
  verifyIdTokenClaims,
  verifyIdTokenSignature,
  assertEmailVerified,
  readEmailVerifiedClaim,
  idpAssertedMfa,
  buildAuthorizationUrl,
  assertFreshIdpAuthentication,
  discoverOIDCConfig,
  isInternalUrl,
  assertSafeOidcEndpoint,
  validateDiscoveredEndpoints,
  exchangeCodeForTokens,
  getUserInfo,
  _resetIdTokenJwksCacheForTests,
  OIDC_FETCH_TIMEOUT_MS,
  type OIDCConfig,
  type OIDCDiscoveryDocument,
  PROVIDER_PRESETS
} from './sso';
import { createRemoteJWKSet, customFetch } from 'jose';
import { safeFetch, ResponseDeadlineError, SsrfBlockedError } from './urlSafety';
import { assertOutsideHeldDbContext } from '../db';

// SR2-13/14: mock the outbound-HTTP + jose transport so the SSRF-safe wiring
// can be asserted without a network. `safeFetch` DEFAULTS to the real
// implementation (so the direct SSRF-rejection + #1105 tripwire tests exercise
// the genuine guard); per-test `...Once` overrides stub it where a controlled
// response body is needed. `createRemoteJWKSet` is captured so the injected
// `customFetch` can be inspected. `../db` is mocked only for the tripwire.
vi.mock('./urlSafety', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./urlSafety')>();
  return {
    ...actual,
    safeFetch: vi.fn((...args: Parameters<typeof actual.safeFetch>) => actual.safeFetch(...args)),
  };
});
vi.mock('jose', async (importOriginal) => {
  const actual = await importOriginal<typeof import('jose')>();
  return { ...actual, createRemoteJWKSet: vi.fn(() => async () => ({})) };
});
vi.mock('../db', () => ({ assertOutsideHeldDbContext: vi.fn() }));

describe('idpAssertedMfa (security review #2 H-1)', () => {
  it('is true only when amr contains the RFC 8176 "mfa" reference', () => {
    expect(idpAssertedMfa({ amr: ['mfa'] })).toBe(true);
    expect(idpAssertedMfa({ amr: ['pwd', 'otp', 'mfa'] })).toBe(true);
  });

  it('is false for single-factor or missing amr', () => {
    expect(idpAssertedMfa({ amr: ['pwd'] })).toBe(false);
    expect(idpAssertedMfa({ amr: [] })).toBe(false);
    expect(idpAssertedMfa({})).toBe(false);
    // A non-array amr (malformed) must not be trusted.
    expect(idpAssertedMfa({ amr: 'mfa' as unknown as string[] })).toBe(false);
  });

  // #6137: RFC 8176 `phr` (phishing-resistant, e.g. a passkey / WebAuthn
  // login — what Pocket ID asserts) also satisfies trusted upstream MFA.
  it('is true when amr contains the RFC 8176 "phr" reference (#6137)', () => {
    expect(idpAssertedMfa({ amr: ['phr'] })).toBe(true);
    expect(idpAssertedMfa({ amr: ['hwk', 'phr'] })).toBe(true);
    expect(idpAssertedMfa({ amr: ['phr', 'mfa'] })).toBe(true);
  });

  // Only `mfa` and `phr` are accepted — no other relaxation. Single-factor
  // method references (even hardware-bound ones), the distinct `phrh` value,
  // case variants and near-misses all stay rejected.
  it.each([
    [['phrh']],
    [['PHR']],
    [['MFA']],
    [[' phr']],
    [['hwk']],
    [['swk']],
    [['otp']],
    [['fido']],
    [['user', 'pin']],
    [['pwd', 'otp']],
    [['phishing-resistant']],
  ])('is false for amr %j (#6137 — no other relaxation)', (amr) => {
    expect(idpAssertedMfa({ amr })).toBe(false);
  });

  it('is false for a non-array amr carrying "phr" (#6137)', () => {
    expect(idpAssertedMfa({ amr: 'phr' as unknown as string[] })).toBe(false);
  });
});

vi.mock('dns/promises', () => ({
  lookup: vi.fn()
}));

const baseConfig: OIDCConfig = {
  issuer: 'https://issuer.example.com',
  clientId: 'client-123',
  clientSecret: 'secret-456',
  authorizationUrl: 'https://issuer.example.com/auth',
  tokenUrl: 'https://issuer.example.com/token',
  userInfoUrl: 'https://issuer.example.com/userinfo',
  scopes: 'openid profile email'
};

function createIdToken(payload: Record<string, unknown>): string {
  const header = { alg: 'none', typ: 'JWT' };
  const encodedHeader = Buffer.from(JSON.stringify(header)).toString('base64url');
  const encodedPayload = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `${encodedHeader}.${encodedPayload}.signature`;
}

describe('sso service', () => {
  describe('token validation', () => {
    it('should decode a valid ID token payload', () => {
      const now = Math.floor(Date.now() / 1000);
      const token = createIdToken({
        iss: baseConfig.issuer,
        sub: 'user-1',
        aud: baseConfig.clientId,
        exp: now + 3600,
        iat: now,
        nonce: 'nonce-abc',
        email: 'test@example.com'
      });

      const claims = decodeIdToken(token);
      expect(claims.iss).toBe(baseConfig.issuer);
      expect(claims.sub).toBe('user-1');
      expect(claims.email).toBe('test@example.com');
    });

    it('should throw on invalid ID token format', () => {
      expect(() => decodeIdToken('invalid-token')).toThrow('Invalid ID token format');
    });

    it('should verify ID token claims with matching issuer, audience, and nonce', () => {
      const now = Math.floor(Date.now() / 1000);
      const claims = {
        iss: baseConfig.issuer,
        sub: 'user-1',
        aud: baseConfig.clientId,
        exp: now + 3600,
        iat: now,
        nonce: 'nonce-abc'
      };

      expect(() => verifyIdTokenClaims(claims, baseConfig, 'nonce-abc')).not.toThrow();
    });

    it('should reject mismatched issuer', () => {
      const now = Math.floor(Date.now() / 1000);
      const claims = {
        iss: 'https://wrong-issuer.example.com',
        sub: 'user-1',
        aud: baseConfig.clientId,
        exp: now + 3600,
        iat: now,
        nonce: 'nonce-abc'
      };

      expect(() => verifyIdTokenClaims(claims, baseConfig, 'nonce-abc')).toThrow('Invalid issuer');
    });

    it('should reject audience that does not include client id', () => {
      const now = Math.floor(Date.now() / 1000);
      const claims = {
        iss: baseConfig.issuer,
        sub: 'user-1',
        aud: ['other-client'],
        exp: now + 3600,
        iat: now,
        nonce: 'nonce-abc'
      };

      expect(() => verifyIdTokenClaims(claims, baseConfig, 'nonce-abc')).toThrow('Invalid audience');
    });

    it('should reject expired ID token', () => {
      const now = Math.floor(Date.now() / 1000);
      const claims = {
        iss: baseConfig.issuer,
        sub: 'user-1',
        aud: baseConfig.clientId,
        exp: now - 10,
        iat: now - 20,
        nonce: 'nonce-abc'
      };

      expect(() => verifyIdTokenClaims(claims, baseConfig, 'nonce-abc')).toThrow('ID token has expired');
    });

    it('should reject invalid nonce', () => {
      const now = Math.floor(Date.now() / 1000);
      const claims = {
        iss: baseConfig.issuer,
        sub: 'user-1',
        aud: baseConfig.clientId,
        exp: now + 3600,
        iat: now,
        nonce: 'nonce-abc'
      };

      expect(() => verifyIdTokenClaims(claims, baseConfig, 'nonce-other')).toThrow('Invalid nonce');
    });
  });

  describe('id_token signature verification', () => {
    it('refuses to verify when the provider has no JWKS URL', async () => {
      await expect(
        verifyIdTokenSignature('a.b.c', baseConfig, 'nonce-abc')
      ).rejects.toThrow('no JWKS URL configured');
    });

    it('rejects an unsigned/forged token (alg=none) against a JWKS', async () => {
      const config: OIDCConfig = { ...baseConfig, jwksUrl: 'https://issuer.example.com/jwks' };
      const now = Math.floor(Date.now() / 1000);
      // An alg=none token cannot satisfy the asymmetric-only JWKS verification.
      const forged = createIdToken({
        iss: config.issuer,
        sub: 'user-1',
        aud: config.clientId,
        exp: now + 3600,
        iat: now,
        nonce: 'nonce-abc'
      });

      await expect(
        verifyIdTokenSignature(forged, config, 'nonce-abc')
      ).rejects.toThrow('ID token signature verification failed');
    });
  });

  describe('assertEmailVerified', () => {
    it('passes when email_verified is the boolean true', () => {
      expect(() => assertEmailVerified({ email_verified: true })).not.toThrow();
    });

    it('passes when email_verified is the string "true"', () => {
      expect(() => assertEmailVerified({ email_verified: 'true' })).not.toThrow();
    });

    it('rejects when email_verified is explicitly false', () => {
      expect(() => assertEmailVerified({ email_verified: false }))
        .toThrow(/not verified/);
    });

    it('rejects when email_verified is the string "false"', () => {
      expect(() => assertEmailVerified({ email_verified: 'false' as unknown as boolean }))
        .toThrow(/not verified/);
    });

    // Azure AD / Entra (and others) omit email_verified even for verified
    // mailboxes; absent must NOT block login. Identity comes from the
    // server-to-server userinfo call, not the id_token email, anyway.
    it('passes when email_verified is absent (does not lock out Azure AD)', () => {
      expect(() => assertEmailVerified({})).not.toThrow();
    });
  });

  describe('readEmailVerifiedClaim (SR2-12)', () => {
    it.each([
      [{ email_verified: true }, 'true'],
      [{ email_verified: 'true' }, 'true'],
      [{ email_verified: false }, 'false'],
      [{ email_verified: 'false' }, 'false'],
      [{}, 'absent'],
      [{ email_verified: null }, 'absent'],
      [{ email_verified: 'maybe' }, 'absent'],
      [{ email_verified: 1 }, 'absent'],
    ])('%o -> %s', (source, expected) => {
      expect(readEmailVerifiedClaim(source as Record<string, unknown>)).toBe(expected);
    });

    it('returns absent for null/undefined', () => {
      expect(readEmailVerifiedClaim(null)).toBe('absent');
      expect(readEmailVerifiedClaim(undefined)).toBe('absent');
    });
  });

  describe('provider config', () => {
    it('should define OIDC provider presets with required fields', () => {
      for (const preset of Object.values(PROVIDER_PRESETS)) {
        expect(preset.type).toBe('oidc');
        expect(preset.name).toBeTruthy();
        expect(preset.scopes).toBeTruthy();
        expect(preset.attributeMapping.email).toBeTruthy();
        expect(preset.attributeMapping.name).toBeTruthy();
      }
    });
  });

  describe('discoverOIDCConfig (SSRF defenses)', () => {
    const originalFetch = globalThis.fetch;
    // Keep a reference to the mocked lookup
    let lookupMock: ReturnType<typeof vi.fn>;

    beforeEach(async () => {
      const dns = await import('dns/promises');
      lookupMock = dns.lookup as unknown as ReturnType<typeof vi.fn>;
      lookupMock.mockReset();
      // By default: fetch would succeed if we got that far. Tests that expect
      // rejection assert that fetch is NOT called.
      globalThis.fetch = vi.fn().mockResolvedValue({
        ok: true,
        json: () => Promise.resolve({
          issuer: 'https://issuer.example.com',
          authorization_endpoint: 'https://issuer.example.com/auth',
          token_endpoint: 'https://issuer.example.com/token',
          userinfo_endpoint: 'https://issuer.example.com/userinfo',
          jwks_uri: 'https://issuer.example.com/jwks',
        })
      }) as any;
    });

    afterEach(() => {
      globalThis.fetch = originalFetch;
    });

    it('rejects hostnames that DNS-resolve to loopback (127.0.0.1)', async () => {
      lookupMock.mockResolvedValue([{ address: '127.0.0.1', family: 4 }]);
      // safeFetch is authoritative for resolved-IP blocks; its specific reason
      // is surfaced (see discoverOIDCConfig's SsrfBlockedError handling).
      await expect(discoverOIDCConfig('https://attacker.example.com')).rejects.toThrow(
        /OIDC discovery blocked|private\/loopback\/link-local/
      );
      expect(globalThis.fetch).not.toHaveBeenCalled();
    });

    it('rejects hostnames that DNS-resolve to AWS metadata (169.254.169.254)', async () => {
      lookupMock.mockResolvedValue([{ address: '169.254.169.254', family: 4 }]);
      await expect(discoverOIDCConfig('https://metadata-rebind.example.com')).rejects.toThrow(
        /OIDC discovery blocked|private\/loopback\/link-local/
      );
      expect(globalThis.fetch).not.toHaveBeenCalled();
    });

    it('rejects hostnames that resolve to RFC1918 (10.x)', async () => {
      lookupMock.mockResolvedValue([{ address: '10.0.0.5', family: 4 }]);
      await expect(discoverOIDCConfig('https://rebind.example.com')).rejects.toThrow(
        /OIDC discovery blocked|private\/loopback\/link-local/
      );
      expect(globalThis.fetch).not.toHaveBeenCalled();
    });

    it('surfaces the specific reason (no DNS records) rather than a generic SSRF string', async () => {
      // A mistyped issuer must not masquerade as an HTTPS/internal-address
      // policy rejection — the "no DNS records" reason must reach the caller.
      lookupMock.mockResolvedValue([]);
      await expect(discoverOIDCConfig('https://typo.example.com')).rejects.toThrow(
        /no DNS records/
      );
    });

    it('rejects IPv6 loopback resolutions', async () => {
      lookupMock.mockResolvedValue([{ address: '::1', family: 6 }]);
      await expect(discoverOIDCConfig('https://ipv6-loop.example.com')).rejects.toThrow();
    });

    it('rejects string-level internal URLs before DNS (localhost literal)', async () => {
      await expect(discoverOIDCConfig('https://localhost/oidc')).rejects.toThrow(
        /internal network addresses/
      );
      expect(lookupMock).not.toHaveBeenCalled();
    });

    it('rejects HTTP (non-HTTPS) issuers', async () => {
      await expect(discoverOIDCConfig('http://issuer.example.com')).rejects.toThrow();
    });

    // The metadata/loopback floor holds even with the opt-in: safeFetch's
    // isAlwaysBlockedIp still rejects a rebind to cloud metadata.
    it('still blocks cloud metadata even when allowPrivateNetwork is set', async () => {
      lookupMock.mockResolvedValue([{ address: '169.254.169.254', family: 4 }]);
      await expect(
        discoverOIDCConfig('https://metadata-rebind.example.com', { allowPrivateNetwork: true })
      ).rejects.toThrow(/OIDC discovery blocked|private\/loopback\/link-local/);
      expect(globalThis.fetch).not.toHaveBeenCalled();
    });

    // NOTE: the POSITIVE path (RFC1918 issuer allowed through when the opt-in is
    // set) is proven WITHOUT a live connection by: the isInternalUrl matrix
    // below (policy allows RFC1918 in self-host mode), the route-level test that
    // the flag propagates from IS_HOSTED, and urlSafety.test.ts (safeFetch's
    // allowPrivateNetwork behavior). A service-level success test would dispatch
    // a real request to a private IP (safeFetch uses http/https.request, not the
    // mocked global fetch) and hang, so it is intentionally omitted.

    // NOTE: safeFetch (urlSafety.ts) owns the DNS-rebinding defense: IP pinning,
    // mixed-record handling, ENOTFOUND translation. Those cases are covered in
    // urlSafety.test.ts — we only keep sso-level checks here (string literal,
    // non-HTTPS scheme, IPv6 loopback via full integration).
  });

  describe('isInternalUrl (SSRF pre-check policy)', () => {
    describe('strict mode (hosted SaaS — allowPrivateNetwork off)', () => {
      it('requires HTTPS', () => {
        expect(isInternalUrl('http://issuer.example.com')).toBe(true);
        expect(isInternalUrl('https://issuer.example.com')).toBe(false);
      });

      it('rejects malformed URLs', () => {
        expect(isInternalUrl('not-a-url')).toBe(true);
      });

      it('blocks loopback, unspecified, and RFC1918/ULA literals', () => {
        expect(isInternalUrl('https://localhost')).toBe(true);
        expect(isInternalUrl('https://127.0.0.1')).toBe(true);
        expect(isInternalUrl('https://0.0.0.0')).toBe(true);
        expect(isInternalUrl('https://10.0.0.5')).toBe(true);
        expect(isInternalUrl('https://172.16.4.4')).toBe(true);
        expect(isInternalUrl('https://192.168.1.10')).toBe(true);
        expect(isInternalUrl('https://[fd00::1]')).toBe(true);
        expect(isInternalUrl('https://169.254.169.254')).toBe(true);
      });

      it('blocks the classic filter-bypass forms (CGNAT, IPv4-mapped IPv6, decimal)', () => {
        expect(isInternalUrl('https://100.64.1.1')).toBe(true); // CGNAT 100.64/10
        // URL normalizes ::ffff:169.254.169.254 to the hex-pair [::ffff:a9fe:a9fe];
        // urlSafety.isPrivateIp decodes it, so the pre-check catches it too.
        expect(isInternalUrl('https://[::ffff:169.254.169.254]')).toBe(true);
        expect(isInternalUrl('https://[::ffff:10.0.0.1]')).toBe(true);
        expect(isInternalUrl('https://2130706433')).toBe(true); // decimal 127.0.0.1
        expect(isInternalUrl('https://[::]')).toBe(true); // unspecified
      });

      it('allows public hostnames and IPs', () => {
        expect(isInternalUrl('https://accounts.google.com')).toBe(false);
        expect(isInternalUrl('https://8.8.8.8')).toBe(false);
      });
    });

    describe('self-host mode (allowPrivateNetwork on)', () => {
      it('permits plain HTTP', () => {
        expect(isInternalUrl('http://authentik.internal', true)).toBe(false);
      });

      it('permits RFC1918 and ULA hosts', () => {
        expect(isInternalUrl('https://10.0.0.5', true)).toBe(false);
        expect(isInternalUrl('https://172.16.4.4', true)).toBe(false);
        expect(isInternalUrl('https://192.168.1.10', true)).toBe(false);
        expect(isInternalUrl('http://192.168.1.10', true)).toBe(false);
        expect(isInternalUrl('https://[fd00::1]', true)).toBe(false);
      });

      it('STILL blocks loopback, unspecified, link-local, and cloud metadata', () => {
        expect(isInternalUrl('https://localhost', true)).toBe(true);
        expect(isInternalUrl('https://127.0.0.1', true)).toBe(true);
        expect(isInternalUrl('http://127.0.0.2', true)).toBe(true);
        expect(isInternalUrl('https://0.0.0.0', true)).toBe(true);
        expect(isInternalUrl('https://169.254.169.254', true)).toBe(true);
        expect(isInternalUrl('https://[fe80::1]', true)).toBe(true);
        expect(isInternalUrl('https://[::1]', true)).toBe(true);
        expect(isInternalUrl('https://[::]', true)).toBe(true);
      });

      it('STILL blocks CGNAT, multicast, and mapped-metadata even with the opt-in', () => {
        expect(isInternalUrl('https://100.64.1.1', true)).toBe(true); // CGNAT
        expect(isInternalUrl('https://224.0.0.1', true)).toBe(true); // multicast
        expect(isInternalUrl('https://[::ffff:169.254.169.254]', true)).toBe(true); // mapped metadata
      });
    });
  });
});

describe('SSRF-safe OIDC transport (SR2-13/14)', () => {
  const baseConfig: OIDCConfig = {
    issuer: 'https://issuer.example.com',
    clientId: 'client-123',
    clientSecret: 'secret-456',
    authorizationUrl: 'https://issuer.example.com/auth',
    tokenUrl: 'https://issuer.example.com/token',
    userInfoUrl: 'https://issuer.example.com/userinfo',
    scopes: 'openid profile email'
  };

  const publicDiscoveryDoc: OIDCDiscoveryDocument = {
    issuer: 'https://issuer.example.com',
    authorization_endpoint: 'https://issuer.example.com/auth',
    token_endpoint: 'https://issuer.example.com/token',
    userinfo_endpoint: 'https://issuer.example.com/userinfo',
    jwks_uri: 'https://issuer.example.com/jwks'
  };

  function jsonResponse(body: unknown): Response {
    return new Response(JSON.stringify(body), {
      status: 200,
      headers: { 'content-type': 'application/json' }
    });
  }

  // A structurally-valid compact JWS so jose parses the header, accepts the alg,
  // and reaches the (injected) key resolver — the point at which customFetch
  // fires. The signature is bogus; these tests never assert a successful verify.
  function rs256Token(): string {
    const header = Buffer.from(JSON.stringify({ alg: 'RS256', kid: 'x' })).toString('base64url');
    const payload = Buffer.from(
      JSON.stringify({ iss: baseConfig.issuer, aud: baseConfig.clientId })
    ).toString('base64url');
    return `${header}.${payload}.AAAA`;
  }

  beforeEach(() => {
    _resetIdTokenJwksCacheForTests();
    vi.mocked(safeFetch).mockClear();
    vi.mocked(createRemoteJWKSet).mockClear();
    vi.mocked(assertOutsideHeldDbContext).mockClear();
  });

  // 1
  it('assertSafeOidcEndpoint enforces HTTPS + public routability', () => {
    expect(() => assertSafeOidcEndpoint('token_endpoint', 'https://idp.example.com/jwks')).not.toThrow();
    expect(() => assertSafeOidcEndpoint('token_endpoint', undefined)).toThrow(/missing/);
    expect(() => assertSafeOidcEndpoint('token_endpoint', 'http://idp.example.com/jwks')).toThrow(/rejected/);
    expect(() => assertSafeOidcEndpoint('token_endpoint', 'http://169.254.169.254/x')).toThrow(/rejected/);
    expect(() => assertSafeOidcEndpoint('token_endpoint', 'https://127.0.0.1/jwks')).toThrow(/rejected/);
    expect(() => assertSafeOidcEndpoint('token_endpoint', 'https://localhost/jwks')).toThrow(/rejected/);
    // Self-host escape hatch: http + RFC1918 permitted; metadata still blocked.
    expect(() => assertSafeOidcEndpoint('token_endpoint', 'http://10.0.0.5/jwks', true)).not.toThrow();
    expect(() => assertSafeOidcEndpoint('token_endpoint', 'http://169.254.169.254/x', true)).toThrow(/rejected/);
  });

  // 2
  it('validateDiscoveredEndpoints rejects a cleartext token_endpoint and an internal jwks_uri', () => {
    expect(() => validateDiscoveredEndpoints(publicDiscoveryDoc)).not.toThrow();
    expect(() =>
      validateDiscoveredEndpoints({ ...publicDiscoveryDoc, token_endpoint: 'http://issuer.example.com/token' })
    ).toThrow(/token_endpoint/);
    expect(() =>
      validateDiscoveredEndpoints({ ...publicDiscoveryDoc, jwks_uri: 'https://10.0.0.5/jwks' })
    ).toThrow(/jwks_uri/);
  });

  it('discoverOIDCConfig reports a connection failure with fixed text and keeps the detail as the cause', async () => {
    const connectErr = Object.assign(
      new Error('connect ENETUNREACH 2606:4700:4700::1111:443 - Local (:::0)'),
      { code: 'ENETUNREACH' }
    );
    vi.mocked(safeFetch).mockRejectedValueOnce(connectErr);
    const err = await discoverOIDCConfig('https://issuer.example.com').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toBe('OIDC discovery failed: the server could not be reached');
    expect((err as Error).cause).toBe(connectErr);

    const internal = new TypeError("Cannot read properties of null (reading 'setServername')");
    vi.mocked(safeFetch).mockRejectedValueOnce(internal);
    const err2 = await discoverOIDCConfig('https://issuer.example.com').catch((e: unknown) => e);
    expect((err2 as Error).message).toBe('OIDC discovery failed: the request could not be completed');
    expect((err2 as Error).cause).toBe(internal);
  });

  it('token exchange and userinfo report a connection failure with fixed text and keep the detail as the cause', async () => {
    const refused = Object.assign(new Error('connect ECONNREFUSED 203.0.113.9:443'), { code: 'ECONNREFUSED' });
    vi.mocked(safeFetch).mockRejectedValueOnce(refused);
    const err = (await exchangeCodeForTokens({ config: baseConfig, code: 'c', redirectUri: 'https://app.example.com/cb' })
      .catch((e: unknown) => e)) as Error;
    expect(err.message).toBe('Token exchange failed: the connection was refused');
    expect(err.cause).toBe(refused);

    vi.mocked(safeFetch).mockRejectedValueOnce(refused);
    const err2 = (await getUserInfo(baseConfig, 'access-token').catch((e: unknown) => e)) as Error;
    expect(err2.message).toBe('User info fetch failed: the connection was refused');
    expect(err2.cause).toBe(refused);
  });

  it("discoverOIDCConfig keeps safeFetch's own fixed-text bound errors as they are", async () => {
    const deadline = new ResponseDeadlineError(30_000);
    vi.mocked(safeFetch).mockRejectedValueOnce(deadline);
    await expect(discoverOIDCConfig('https://issuer.example.com')).rejects.toBe(deadline);
  });

  // 3
  it('discoverOIDCConfig rejects a document with an internal jwks_uri (and does not return it)', async () => {
    vi.mocked(safeFetch).mockResolvedValueOnce(
      jsonResponse({ ...publicDiscoveryDoc, jwks_uri: 'http://10.0.0.5/jwks' })
    );
    await expect(discoverOIDCConfig('https://issuer.example.com')).rejects.toThrow(/jwks_uri/);
  });

  // 4 — load-bearing: safeFetch is injected into jose, and the injected fn
  // rejects a private-IP URL (proving jose's internal refresh path is guarded).
  it('injects safeFetch into jose via customFetch, and the injected fn blocks a private IP', async () => {
    const config: OIDCConfig = { ...baseConfig, jwksUrl: 'https://idp.example.com/jwks' };
    // jwtVerify will fail on the stub key; we only need createRemoteJWKSet to run.
    await verifyIdTokenSignature('a.b.c', config, 'nonce').catch(() => {});

    const opts = vi.mocked(createRemoteJWKSet).mock.calls[0]![1] as Record<PropertyKey, unknown>;
    expect(typeof opts[customFetch]).toBe('function');

    const fetchImpl = opts[customFetch] as (u: string, o: Record<string, unknown>) => Promise<Response>;
    await expect(fetchImpl('http://169.254.169.254/jwks', {})).rejects.toThrow(SsrfBlockedError);
  });

  it('the injected JWKS fetch reports a connection failure with fixed text and keeps the detail as the cause', async () => {
    const config: OIDCConfig = { ...baseConfig, jwksUrl: 'https://idp-jwks-text.example.com/jwks' };
    await verifyIdTokenSignature('a.b.c', config, 'nonce').catch(() => {});
    const opts = vi.mocked(createRemoteJWKSet).mock.calls.at(-1)![1] as Record<PropertyKey, unknown>;
    const fetchImpl = opts[customFetch] as (u: string, o: Record<string, unknown>) => Promise<Response>;

    const refused = Object.assign(new Error('connect ECONNREFUSED 203.0.113.9:443'), { code: 'ECONNREFUSED' });
    vi.mocked(safeFetch).mockRejectedValueOnce(refused);
    const err = (await fetchImpl('https://idp-jwks-text.example.com/jwks', {}).catch((e: unknown) => e)) as Error;
    expect(err.message).toBe('JWKS fetch failed: the connection was refused');
    expect(err.cause).toBe(refused);
  });

  // 5
  it('verifyIdTokenSignature rejects an internal jwksUrl before constructing a key set', async () => {
    const config: OIDCConfig = { ...baseConfig, jwksUrl: 'http://127.0.0.1/jwks' };
    await expect(verifyIdTokenSignature(rs256Token(), config, 'nonce')).rejects.toThrow();
    expect(createRemoteJWKSet).not.toHaveBeenCalled();
  });

  // 6
  it('exchangeCodeForTokens refuses a plain-http tokenUrl and never dispatches the secret', async () => {
    const config: OIDCConfig = { ...baseConfig, tokenUrl: 'http://evil.example.com/token' };
    await expect(
      exchangeCodeForTokens({ config, code: 'code', redirectUri: 'https://app.example.com/cb' })
    ).rejects.toThrow(/token_endpoint/);
    expect(safeFetch).not.toHaveBeenCalled();
  });

  // 7
  it('passes OIDC_FETCH_TIMEOUT_MS to token + discovery fetches', async () => {
    vi.mocked(safeFetch).mockResolvedValueOnce(jsonResponse({ access_token: 'a', token_type: 'Bearer' }));
    await exchangeCodeForTokens({ config: baseConfig, code: 'code', redirectUri: 'https://app.example.com/cb' });
    expect(vi.mocked(safeFetch).mock.calls[0]![1]).toMatchObject({ timeoutMs: OIDC_FETCH_TIMEOUT_MS });

    vi.mocked(safeFetch).mockClear();
    vi.mocked(safeFetch).mockResolvedValueOnce(jsonResponse(publicDiscoveryDoc));
    await discoverOIDCConfig('https://issuer.example.com');
    expect(vi.mocked(safeFetch).mock.calls[0]![1]).toMatchObject({ timeoutMs: OIDC_FETCH_TIMEOUT_MS });
  });

  // 10 (M4) — the #1105 tripwire is load-bearing: JWKS now flows through
  // safeFetch, which throws in a held DB context. Pin that calling
  // verifyIdTokenSignature inside a held context trips it, so nobody moves the
  // callback's call site into a withSystemDbAccessContext block.
  it('trips the #1105 tripwire when verifyIdTokenSignature runs inside a held DB context', async () => {
    vi.mocked(assertOutsideHeldDbContext).mockImplementationOnce((op: string) => {
      throw new Error(`${op} ran inside a held withDbAccessContext transaction (#1105)`);
    });
    // Make jose's key resolver actually drive the injected transport, exactly as
    // it does on a real kid-miss / cache-expiry refresh.
    vi.mocked(createRemoteJWKSet).mockImplementationOnce(
      (url: URL, opts: any) =>
        (async () => {
          await opts[customFetch](url.toString(), {
            headers: new Headers(),
            method: 'GET',
            redirect: 'manual',
            signal: new AbortController().signal
          });
          return {};
        }) as any
    );

    const config: OIDCConfig = { ...baseConfig, jwksUrl: 'https://idp.example.com/jwks' };
    await expect(verifyIdTokenSignature(rs256Token(), config, 'nonce')).rejects.toThrow(/safeFetch/);
  });
});

describe('buildAuthorizationUrl re-auth params', () => {
  const CONFIG = {
    issuer: 'https://idp.example.com',
    authorizationUrl: 'https://idp.example.com/authorize',
    tokenUrl: 'https://idp.example.com/token',
    jwksUrl: 'https://idp.example.com/jwks',
    clientId: 'client-123',
    clientSecret: 'secret',
    scopes: 'openid email profile',
  } as any;

  it('omits prompt and max_age when not requested', () => {
    const url = new URL(buildAuthorizationUrl({
      config: CONFIG, state: 's', nonce: 'n', redirectUri: 'https://app/cb',
    }));
    expect(url.searchParams.has('prompt')).toBe(false);
    expect(url.searchParams.has('max_age')).toBe(false);
  });

  it('sets prompt=login and max_age=0 when requested', () => {
    const url = new URL(buildAuthorizationUrl({
      config: CONFIG, state: 's', nonce: 'n', redirectUri: 'https://app/cb',
      prompt: 'login', maxAge: 0,
    }));
    expect(url.searchParams.get('prompt')).toBe('login');
    // max_age=0 must survive: a falsy-check bug would drop it and silently
    // turn a forced re-auth into an ordinary (cache-satisfiable) login.
    expect(url.searchParams.get('max_age')).toBe('0');
  });

  it('requests the configured fresh-MFA assurance context and essential signed claims', () => {
    const claims = { id_token: { acr: { essential: true, value: 'breeze-fresh-mfa' }, amr: { essential: true } } };
    const url = new URL(buildAuthorizationUrl({
      config: CONFIG, state: 's', nonce: 'n', redirectUri: 'https://app/cb',
      prompt: 'login', maxAge: 0, acrValues: 'breeze-fresh-mfa', claims,
    }));
    expect(url.searchParams.get('acr_values')).toBe('breeze-fresh-mfa');
    expect(JSON.parse(url.searchParams.get('claims')!)).toEqual(claims);
    expect(url.searchParams.get('max_age')).toBe('0');
  });
});

describe('assertFreshIdpAuthentication', () => {
  const NOW = 1_800_000_000_000;        // fixed clock, ms
  const STARTED = NOW - 30_000;         // transaction began 30s ago

  it('rejects a missing auth_time (IdP ignored prompt=login)', () => {
    expect(assertFreshIdpAuthentication({}, STARTED, NOW))
      .toEqual({ ok: false, reason: 'auth_time_missing' });
  });

  it('rejects an auth_time from BEFORE the transaction started', () => {
    // The cached-session replay this check exists for: the IdP returns a
    // perfectly recent auth_time that nonetheless predates the user's click.
    const beforeStart = Math.floor(STARTED / 1000) - 121;
    expect(assertFreshIdpAuthentication({ auth_time: beforeStart }, STARTED, NOW))
      .toEqual({ ok: false, reason: 'auth_time_stale' });
  });

  it('rejects an auth_time in the future beyond clock skew', () => {
    const future = Math.floor(NOW / 1000) + 121;
    expect(assertFreshIdpAuthentication({ auth_time: future }, STARTED, NOW))
      .toEqual({ ok: false, reason: 'auth_time_future' });
  });

  it('accepts an auth_time from during the round trip', () => {
    const during = Math.floor(STARTED / 1000) + 5;
    expect(assertFreshIdpAuthentication({ auth_time: during }, STARTED, NOW))
      .toEqual({ ok: true });
  });

  it('accepts an auth_time slightly before the start, inside skew tolerance', () => {
    const justBefore = Math.floor(STARTED / 1000) - 30;
    expect(assertFreshIdpAuthentication({ auth_time: justBefore }, STARTED, NOW))
      .toEqual({ ok: true });
  });

  it('never accepts iat as a substitute for auth_time', () => {
    expect(assertFreshIdpAuthentication({ iat: Math.floor(NOW / 1000) } as any, STARTED, NOW))
      .toEqual({ ok: false, reason: 'auth_time_missing' });
  });
});

// #8862: Microsoft Entra answers a `max_age=0` re-auth with an id_token whose
// `iat` is backdated ~5 minutes and whose `exp` lands a few seconds after
// `auth_time`, so it arrives already expired. Re-auth verification therefore
// takes a bounded clock tolerance; login and link verification stay strict.
// These run against REAL signatures from a locally generated key pair.
describe('verifyIdTokenSignature clock tolerance + diagnostics (#8862)', () => {
  const config: OIDCConfig = {
    issuer: 'https://login.example.com/tenant/v2.0',
    clientId: 'client-8862',
    clientSecret: 'secret',
    authorizationUrl: 'https://login.example.com/authorize',
    tokenUrl: 'https://login.example.com/token',
    userInfoUrl: 'https://login.example.com/userinfo',
    jwksUrl: 'https://login.example.com/keys',
    scopes: 'openid profile email'
  };
  const NONCE = 'nonce-8862';
  let privateKey: CryptoKey;
  let publicKey: CryptoKey;

  const nowSec = () => Math.floor(Date.now() / 1000);

  async function sign(claims: Record<string, unknown>, key: CryptoKey = privateKey): Promise<string> {
    const { SignJWT } = await vi.importActual<typeof import('jose')>('jose');
    return new SignJWT({ nonce: NONCE, email: 'tech@acme.example', ...claims })
      .setProtectedHeader({ alg: 'RS256', kid: 'k1' })
      .setIssuer(config.issuer)
      .setAudience(config.clientId)
      .setSubject('external-sub-8862')
      .sign(key);
  }

  // Entra's max_age=0 shape: iat backdated 5 minutes, exp `expAgo` seconds in
  // the past, auth_time a second ago.
  const entraReauthClaims = (expAgo: number) => {
    const now = nowSec();
    return { iat: now - 300, nbf: now - 300, exp: now - expAgo, auth_time: now - 1 };
  };

  beforeEach(async () => {
    const { generateKeyPair } = await vi.importActual<typeof import('jose')>('jose');
    ({ privateKey, publicKey } = await generateKeyPair('RS256'));
    _resetIdTokenJwksCacheForTests();
    vi.mocked(createRemoteJWKSet).mockImplementation((() => async () => publicKey) as any);
  });

  afterEach(() => {
    vi.mocked(createRemoteJWKSet).mockImplementation((() => async () => ({})) as any);
    vi.restoreAllMocks();
  });

  it('accepts a fresh, correctly signed token with no options (sanity)', async () => {
    const now = nowSec();
    const token = await sign({ iat: now, exp: now + 3600 });
    await expect(verifyIdTokenSignature(token, config, NONCE)).resolves.toMatchObject({
      sub: 'external-sub-8862',
      nonce: NONCE,
    });
  });

  it('refuses a correctly signed token whose issuer is not the provider issuer, in every mode', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { SignJWT } = await vi.importActual<typeof import('jose')>('jose');
    const now = nowSec();
    const token = await new SignJWT({ nonce: NONCE, email: 'tech@acme.example', iat: now, exp: now + 3600 })
      .setProtectedHeader({ alg: 'RS256', kid: 'k1' })
      .setIssuer('https://other-idp.example.net')
      .setAudience(config.clientId)
      .setSubject('external-sub-8862')
      .sign(privateKey);

    for (const options of [
      { mode: 'login' as const },
      { mode: 'link' as const },
      { mode: 'reauth' as const, clockToleranceSeconds: 300 },
    ]) {
      await expect(verifyIdTokenSignature(token, config, NONCE, options)).rejects.toMatchObject({
        failureKind: 'claims',
      });
    }
  });

  it('re-auth tolerance accepts a token that expired 200s ago (the Entra max_age=0 shape)', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const token = await sign(entraReauthClaims(200));
    await expect(
      verifyIdTokenSignature(token, config, NONCE, { clockToleranceSeconds: 300, mode: 'reauth' })
    ).resolves.toMatchObject({ sub: 'external-sub-8862' });
  });

  it('re-auth tolerance is bounded: a token that expired 400s ago is still rejected', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const token = await sign(entraReauthClaims(400));
    await expect(
      verifyIdTokenSignature(token, config, NONCE, { clockToleranceSeconds: 300, mode: 'reauth' })
    ).rejects.toThrow('ID token signature verification failed: "exp" claim timestamp check failed');
  });

  it('login verification stays strict: a token that expired 10s ago is rejected', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const now = nowSec();
    const token = await sign({ iat: now - 60, exp: now - 10 });
    await expect(verifyIdTokenSignature(token, config, NONCE)).rejects.toThrow(
      'ID token signature verification failed: "exp" claim timestamp check failed'
    );
    await expect(verifyIdTokenSignature(token, config, NONCE, { mode: 'login' })).rejects.toThrow(
      '"exp" claim timestamp check failed'
    );
  });

  it('tolerance never relaxes the nonce check', async () => {
    const token = await sign(entraReauthClaims(200));
    await expect(
      verifyIdTokenSignature(token, config, 'some-other-nonce', { clockToleranceSeconds: 300, mode: 'reauth' })
    ).rejects.toThrow('Invalid nonce');
  });

  it('tolerance never relaxes the signature check', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { generateKeyPair } = await vi.importActual<typeof import('jose')>('jose');
    const attacker = await generateKeyPair('RS256');
    const now = nowSec();
    const forged = await sign({ iat: now, exp: now + 3600, auth_time: now }, attacker.privateKey);
    await expect(
      verifyIdTokenSignature(forged, config, NONCE, { clockToleranceSeconds: 300, mode: 'reauth' })
    ).rejects.toThrow('ID token signature verification failed');
  });

  it('a tolerated token is still subject to the auth_time freshness gate', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const now = nowSec();
    // exp inside tolerance, but the IdP replayed a sign-in from an hour ago.
    const token = await sign({ iat: now - 300, exp: now - 200, auth_time: now - 3600 });
    const claims = await verifyIdTokenSignature(token, config, NONCE, {
      clockToleranceSeconds: 300,
      mode: 'reauth',
    });
    expect(assertFreshIdpAuthentication(claims, Date.now() - 10_000)).toEqual({
      ok: false,
      reason: 'auth_time_stale',
    });
  });

  it('logs the timing claims, reason, server time and mode on a claim failure, never the token', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const claims = entraReauthClaims(400);
    const token = await sign(claims);

    await verifyIdTokenSignature(token, config, NONCE, { clockToleranceSeconds: 300, mode: 'reauth' })
      .catch(() => {});

    expect(warn).toHaveBeenCalledTimes(1);
    const [message, details] = warn.mock.calls[0]!;
    expect(String(message)).toContain('id_token verification failed');
    expect(details).toMatchObject({
      mode: 'reauth',
      code: 'ERR_JWT_EXPIRED',
      claim: 'exp',
      reason: 'check_failed',
      iat: claims.iat,
      nbf: claims.nbf,
      exp: claims.exp,
      auth_time: claims.auth_time,
      clockToleranceSeconds: 300,
    });
    const loggedNow = (details as { now: unknown }).now;
    expect(typeof loggedNow).toBe('number');
    expect(Math.abs((loggedNow as number) - nowSec())).toBeLessThanOrEqual(2);

    // Nothing that identifies the token or the person leaves the box.
    const logged = JSON.stringify(warn.mock.calls);
    const [, payloadSegment, signature] = token.split('.');
    expect(logged).not.toContain(token);
    expect(logged).not.toContain(payloadSegment!);
    expect(logged).not.toContain(signature!);
    expect(logged).not.toContain('tech@acme.example');
    expect(logged).not.toContain('external-sub-8862');
    expect(logged).not.toContain(NONCE);
  });

  it('logs mode and error code without claims when the signature itself fails', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { generateKeyPair } = await vi.importActual<typeof import('jose')>('jose');
    const attacker = await generateKeyPair('RS256');
    const now = nowSec();
    const forged = await sign({ iat: now, exp: now + 3600 }, attacker.privateKey);

    await verifyIdTokenSignature(forged, config, NONCE, { mode: 'login' }).catch(() => {});

    expect(warn).toHaveBeenCalledTimes(1);
    const details = warn.mock.calls[0]![1] as Record<string, unknown>;
    expect(details).toMatchObject({ mode: 'login', code: 'ERR_JWS_SIGNATURE_VERIFICATION_FAILED' });
    expect(details.exp).toBeUndefined();
    expect(JSON.stringify(warn.mock.calls)).not.toContain(forged);
    expect(JSON.stringify(warn.mock.calls)).not.toContain('tech@acme.example');
  });

  // Review round: the callback audits every verify failure as idp_verify_failed,
  // so the error carries a non-PII `failureKind` the audit row can record. A
  // nonce mismatch on a validly-signed token is a replay/injection signal and
  // must not look like Entra's clock quirk.
  it.each([
    ['timing', async () => sign(entraReauthClaims(400)), NONCE],
    ['nonce', async () => sign(entraReauthClaims(200)), 'some-other-nonce'],
  ] as const)('tags a %s failure with failureKind', async (kind, makeToken, nonce) => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const token = await makeToken();
    const err = await verifyIdTokenSignature(token, config, nonce, { clockToleranceSeconds: 300, mode: 'reauth' })
      .catch((e: unknown) => e as Error & { failureKind?: string });
    expect(err).toBeInstanceOf(Error);
    expect(err!.failureKind).toBe(kind);
  });

  // Review round 2: a validly-signed token for another tenant or app (wrong
  // aud/iss) must not be audited like Entra's expiry quirk.
  it.each([
    ['aud', { aud: 'some-other-client' }],
    ['iss', { iss: 'https://login.example/other-tenant/v2.0' }],
  ] as const)('tags a wrong-%s token with failureKind=claims, not timing', async (_claim, override) => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { SignJWT } = await vi.importActual<typeof import('jose')>('jose');
    const now = nowSec();
    const token = await new SignJWT({ nonce: NONCE, iat: now, exp: now + 3600 })
      .setProtectedHeader({ alg: 'RS256', kid: 'k1' })
      .setIssuer('iss' in override ? override.iss : config.issuer)
      .setAudience('aud' in override ? override.aud : config.clientId)
      .setSubject('external-sub-8862')
      .sign(privateKey);
    const err = await verifyIdTokenSignature(token, config, NONCE, { clockToleranceSeconds: 300, mode: 'reauth' })
      .catch((e: unknown) => e as Error & { failureKind?: string });
    expect(err).toBeInstanceOf(Error);
    expect(err!.failureKind).toBe('claims');
  });

  it('tags a bad signature with failureKind=signature', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { generateKeyPair } = await vi.importActual<typeof import('jose')>('jose');
    const attacker = await generateKeyPair('RS256');
    const now = nowSec();
    const forged = await sign({ iat: now, exp: now + 3600 }, attacker.privateKey);
    const err = await verifyIdTokenSignature(forged, config, NONCE, { mode: 'login' })
      .catch((e: unknown) => e as Error & { failureKind?: string });
    expect(err!.failureKind).toBe('signature');
  });

  it('tags a missing JWKS URL with failureKind=config', async () => {
    const err = await verifyIdTokenSignature('a.b.c', { ...config, jwksUrl: undefined }, NONCE, { mode: 'reauth' })
      .catch((e: unknown) => e as Error & { failureKind?: string });
    expect(err!.message).toContain('no JWKS URL configured');
    expect(err!.failureKind).toBe('config');
  });

  it('tags a key-resolution failure with failureKind=jwks and logs the cause code', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.mocked(createRemoteJWKSet).mockImplementation((() => async () => {
      throw Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });
    }) as any);
    const now = nowSec();
    const token = await sign({ iat: now, exp: now + 3600 });
    const err = await verifyIdTokenSignature(token, config, NONCE, { mode: 'reauth' })
      .catch((e: unknown) => e as Error & { failureKind?: string });
    expect(err!.failureKind).toBe('jwks');
    expect(warn.mock.calls[0]![1]).toMatchObject({ mode: 'reauth', code: 'ECONNREFUSED' });
  });

  it('logs a nonce mismatch with the mode, never either nonce value', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const token = await sign(entraReauthClaims(200));
    await verifyIdTokenSignature(token, config, 'expected-nonce-xyz', { clockToleranceSeconds: 300, mode: 'reauth' })
      .catch(() => {});
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]![1]).toMatchObject({ mode: 'reauth', failureKind: 'nonce' });
    const logged = JSON.stringify(warn.mock.calls);
    expect(logged).not.toContain('expected-nonce-xyz');
    expect(logged).not.toContain(NONCE);
    expect(logged).not.toContain('tech@acme.example');
  });

  it('the thrown error carries no jose cause (keeps claims out of Sentry)', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const token = await sign(entraReauthClaims(400));
    const err = await verifyIdTokenSignature(token, config, NONCE, { clockToleranceSeconds: 300, mode: 'reauth' })
      .catch((e: unknown) => e as Error);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error & { cause?: unknown }).cause).toBeUndefined();
    expect(JSON.stringify(err)).not.toContain('tech@acme.example');
  });
});
