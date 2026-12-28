import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ENV_SCHEMA_KEYS, RETENTION_ENFORCE_BY_DEFAULT_FLAGS, buildEnvParseInput, validateConfig } from './validate';

function withEnv(overrides: Record<string, string>, fn: () => void) {
  const original: Record<string, string | undefined> = {};
  for (const key of Object.keys(overrides)) {
    original[key] = process.env[key];
    process.env[key] = overrides[key];
  }
  try {
    fn();
  } finally {
    for (const [key, val] of Object.entries(original)) {
      if (val === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = val;
      }
    }
  }
}

const validEnv = {
  DATABASE_URL: 'postgresql://user:pass@localhost:5432/breeze',
  DATABASE_URL_APP: 'postgresql://breeze_app:request-secret@localhost:5432/breeze',
  JWT_SECRET: 'a7f3b9c2d1e4f6a8b0c3d5e7f9a1b3c5e7d9f1a3b5c7d9e1f3a5b7c9d1e3f5',
  APP_ENCRYPTION_KEY: '440e7e4bafb77c92cc38f818c90ad2e4c155089a438e6a790572a328e532b60a',
  MFA_ENCRYPTION_KEY: 'a725b6546832661a86e27bf46ea556099f163efc5a5f1daa58697f13f6204510',
  NODE_ENV: 'development',
  TRUSTED_PROXY_CIDRS: '172.30.0.11/32',
  // Production-required (now mandatory in prod). Provide a strong random
  // value here so the suite's many "production happy-path" tests don't trip
  // the new fail-loud check; tests that assert the missing-secret throw
  // override this explicitly.
  AGENT_ENROLLMENT_SECRET: 'prod-test-agent-enrollment-secret-32-chars-min-strong-random',
  ENROLLMENT_KEY_PEPPER: 'prod-test-enrollment-pepper-32-chars-min-strong-random',
  MFA_RECOVERY_CODE_PEPPER: 'prod-test-mfa-recovery-pepper-32-chars-min-strong-random',
  PARTNER_API_CURSOR_SIGNING_KEY: 'MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY=',
  RELEASE_ARTIFACT_MANIFEST_PUBLIC_KEYS: 'prod-test-release-manifest-public-key',
  // Production-required (#570 defense-in-depth): explicit boolean keeps the
  // many "production happy-path" tests below from tripping the new check.
  // Tests that assert the missing/invalid IS_HOSTED throw override this.
  IS_HOSTED: 'true',
  // Production-required (Wave 3 live authorization): the event-socket
  // permission epoch mode must be declared explicitly so a rolling deploy
  // never guesses its compatibility posture. Tests that assert the
  // missing/invalid throw override this.
  EVENT_PERMISSION_EPOCH_MODE: 'compat',
  // Production-required: integration provider credentials are sealed
  // with AAD-bound enc:v3 ciphertext and fail closed without an active key id.
  // Supplied here so the suite's production happy-path tests don't trip it; the
  // test that asserts the throw overrides it explicitly.
  APP_ENCRYPTION_KEY_ID: 'app-test-key-1',
};

describe('validateConfig', () => {
  describe('BREEZE_PREVIEW_FEATURES (feature maturity registry)', () => {
    const previewWarnings = (spy: { mock: { calls: unknown[][] } }): string[] =>
      spy.mock.calls
        .flat()
        .filter((m): m is string => typeof m === 'string' && m.includes('BREEZE_PREVIEW_FEATURES'));

    it('emits no preview warning when unset', () => {
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      withEnv({ ...validEnv, BREEZE_PREVIEW_FEATURES: '' }, () => {
        expect(() => validateConfig()).not.toThrow();
        expect(previewWarnings(warnSpy)).toHaveLength(0);
      });
      warnSpy.mockRestore();
    });

    it('warns once, naming the key, for a hidden feature key', () => {
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      withEnv({ ...validEnv, BREEZE_PREVIEW_FEATURES: 'asset_circuits' }, () => {
        expect(() => validateConfig()).not.toThrow();
        const w = previewWarnings(warnSpy);
        expect(w).toHaveLength(1);
        expect(w[0]).toContain('Unsupported preview features enabled: asset_circuits');
      });
      warnSpy.mockRestore();
    });

    it('still boots when the list names a feature that became generally available (remote_multi_monitor, #15033)', () => {
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      withEnv({ ...validEnv, BREEZE_PREVIEW_FEATURES: 'remote_multi_monitor,asset_circuits' }, () => {
        expect(() => validateConfig()).not.toThrow();
        const w = previewWarnings(warnSpy);
        expect(w).toContainEqual(expect.stringContaining('ignored unknown or non-hidden keys: remote_multi_monitor'));
        expect(w).toContainEqual(expect.stringContaining('Unsupported preview features enabled: asset_circuits;'));
      });
      warnSpy.mockRestore();
    });

    it('warns about unknown and non-hidden tokens without refusing boot', () => {
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      withEnv({ ...validEnv, BREEZE_PREVIEW_FEATURES: 'nope,dr_plans' }, () => {
        expect(() => validateConfig()).not.toThrow();
        const w = previewWarnings(warnSpy).filter((m) => m.includes('ignored unknown or non-hidden keys'));
        expect(w).toHaveLength(1);
        expect(w[0]).toContain('nope');
        expect(w[0]).toContain('dr_plans');
      });
      warnSpy.mockRestore();
    });

    it('bounds what an ignored token can put in the log (control characters, length, count)', () => {
      const secret = `sk_live_${'x'.repeat(200)}`;
      const many = Array.from({ length: 12 }, (_, i) => `nope${i}`).join(',');
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      withEnv({ ...validEnv, BREEZE_PREVIEW_FEATURES: `${secret},bad\u001b[31mred,${many}` }, () => {
        expect(() => validateConfig()).not.toThrow();
        const w = previewWarnings(warnSpy).filter((m) => m.includes('ignored unknown or non-hidden keys'));
        expect(w).toHaveLength(1);
        expect(w[0]).not.toContain(secret);
        expect(w[0]).not.toContain('x'.repeat(40));
        // Not even a prefix of something that is not shaped like a key.
        expect(w[0]).not.toContain('sk_live');
        expect(w[0]).not.toContain('bad');
        expect(w[0]).toContain('nope0');
        expect(w[0]).not.toMatch(/[\u0000-\u001f\u007f]/);
        expect(w[0]).toMatch(/\(\d+ more\)/);
        expect(w[0]!.length).toBeLessThan(600);
      });
      warnSpy.mockRestore();
    });

    it('emits no preview warning when the variable is absent', () => {
      const saved = process.env.BREEZE_PREVIEW_FEATURES;
      delete process.env.BREEZE_PREVIEW_FEATURES;
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        withEnv({ ...validEnv }, () => {
          expect(() => validateConfig()).not.toThrow();
          expect(previewWarnings(warnSpy)).toHaveLength(0);
        });
      } finally {
        warnSpy.mockRestore();
        if (saved !== undefined) process.env.BREEZE_PREVIEW_FEATURES = saved;
      }
    });

    // A graduated or mistyped key left in an operator's .env must never fail an upgrade, in any
    // deployment shape (production is where the boot refusals live).
    it.each([
      { shape: 'production, hosted', NODE_ENV: 'production', IS_HOSTED: 'true' },
      { shape: 'production, self-hosted', NODE_ENV: 'production', IS_HOSTED: 'false' },
      { shape: 'development, self-hosted', NODE_ENV: 'development', IS_HOSTED: 'false' },
    ])('still boots and warns ($shape)', ({ NODE_ENV, IS_HOSTED }) => {
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      withEnv({
        ...validEnv,
        NODE_ENV,
        IS_HOSTED,
        CORS_ALLOWED_ORIGINS: 'https://app.breeze.io',
        TRUST_PROXY_HEADERS: 'true',
        BREEZE_PREVIEW_FEATURES: 'asset_circuits,graduated_key,*',
      }, () => {
        expect(() => validateConfig()).not.toThrow();
        expect(previewWarnings(warnSpy)).toHaveLength(2);
      });
      warnSpy.mockRestore();
    });
  });

  afterEach(() => {
    // Reset singleton between tests by reimporting is not practical,
    // but validateConfig() can be called multiple times safely
  });

  it('passes with valid config in development', () => {
    withEnv(validEnv, () => {
      const config = validateConfig();
      expect(config.DATABASE_URL).toBe(validEnv.DATABASE_URL);
      expect(config.JWT_SECRET).toBe(validEnv.JWT_SECRET);
      expect(config.NODE_ENV).toBe('development');
      expect(config.API_PORT).toBe(3001);
      expect(config.REDIS_URL).toBe('redis://localhost:6379');
    });
  });

  describe('SSO_SHARED_CALLBACK_CUTOFF', () => {
    it('accepts an unset value, an ISO date, and an ISO date-time with a time zone', () => {
      withEnv(validEnv, () => {
        expect(() => validateConfig()).not.toThrow();
      });
      withEnv({ ...validEnv, SSO_SHARED_CALLBACK_CUTOFF: '2030-02-01' }, () => {
        expect(() => validateConfig()).not.toThrow();
      });
      withEnv({ ...validEnv, SSO_SHARED_CALLBACK_CUTOFF: '2030-02-01T00:00:00Z' }, () => {
        expect(() => validateConfig()).not.toThrow();
      });
    });

    it('refuses to start with a value that is not an unambiguous date', () => {
      for (const value of ['soon', '2030-02-01T00:00:00', '02/01/2030']) {
        withEnv({ ...validEnv, SSO_SHARED_CALLBACK_CUTOFF: value }, () => {
          expect(() => validateConfig()).toThrow(/SSO_SHARED_CALLBACK_CUTOFF/);
        });
      }
    });
  });

  describe('BACKUP_LOCAL_ROOT', () => {
    it('refuses to start a hosted deployment with API-side local backup storage configured', () => {
      withEnv({ ...validEnv, IS_HOSTED: 'true', BACKUP_LOCAL_ROOT: '/srv/breeze-local' }, () => {
        expect(() => validateConfig()).toThrow(/BACKUP_LOCAL_ROOT is not supported on a hosted deployment/);
      });
    });
    it('accepts it on a self-hosted deployment', () => {
      withEnv({ ...validEnv, IS_HOSTED: 'false', BACKUP_LOCAL_ROOT: '/srv/breeze-local' }, () => {
        expect(() => validateConfig()).not.toThrow();
      });
    });
    it('treats an empty value as unset on a hosted deployment', () => {
      withEnv({ ...validEnv, IS_HOSTED: 'true', BACKUP_LOCAL_ROOT: '' }, () => {
        expect(() => validateConfig()).not.toThrow();
      });
    });
  });

  describe('Assist rollout stages (#13240 W04)', () => {
    it('boots with the stages unset or blank', () => {
      withEnv({ ...validEnv, ASSIST_IDENTITY_ROLLOUT: '', ASSIST_REQUESTS_ROLLOUT: '' }, () => {
        expect(() => validateConfig()).not.toThrow();
      });
    });
    it('accepts canary with a partner list', () => {
      withEnv({
        ...validEnv,
        ASSIST_IDENTITY_ROLLOUT: 'canary',
        ASSIST_IDENTITY_PARTNER_IDS: '11111111-1111-4111-8111-111111111111',
        ASSIST_REQUESTS_ROLLOUT: 'off',
      }, () => {
        expect(() => validateConfig()).not.toThrow();
      });
    });
    it.each(['ASSIST_IDENTITY_ROLLOUT', 'ASSIST_REQUESTS_ROLLOUT'])('validate rejects %s=maybe at boot', (key) => {
      withEnv({ ...validEnv, [key]: 'maybe' }, () => {
        expect(() => validateConfig()).toThrow(new RegExp(key));
      });
    });
    it.each(['ASSIST_IDENTITY_PARTNER_IDS', 'ASSIST_REQUESTS_PARTNER_IDS'])('rejects a non-UUID entry in %s', (key) => {
      withEnv({ ...validEnv, [key]: 'not-a-uuid' }, () => {
        expect(() => validateConfig()).toThrow(new RegExp(key));
      });
    });
  });

  describe('command reconcile rollout (#14621)', () => {
    it('boots with COMMAND_RECONCILE unset or blank', () => {
      withEnv({ ...validEnv, COMMAND_RECONCILE: '', COMMAND_RECONCILE_ORG_IDS: '' }, () => {
        expect(() => validateConfig()).not.toThrow();
      });
    });
    it('accepts canary with an organization list', () => {
      withEnv({
        ...validEnv,
        COMMAND_RECONCILE: 'canary',
        COMMAND_RECONCILE_ORG_IDS: '11111111-1111-4111-8111-111111111111',
      }, () => {
        expect(() => validateConfig()).not.toThrow();
      });
    });
    it('a COMMAND_RECONCILE typo refuses the boot', () => {
      withEnv({ ...validEnv, COMMAND_RECONCILE: 'maybe' }, () => {
        expect(() => validateConfig()).toThrow(/COMMAND_RECONCILE/);
      });
    });
    it('rejects a non-UUID entry in COMMAND_RECONCILE_ORG_IDS', () => {
      withEnv({ ...validEnv, COMMAND_RECONCILE_ORG_IDS: 'not-a-uuid' }, () => {
        expect(() => validateConfig()).toThrow(/COMMAND_RECONCILE_ORG_IDS/);
      });
    });
  });

  describe('BREEZE_AI_ARTIFACT_CAPTURE_ENABLED (#6732)', () => {
    const blob = { ARTIFACT_S3_ACCESS_KEY: 'k', ARTIFACT_S3_SECRET_KEY: 's', S3_BUCKET: 'b' };
    it('is off/valid when unset', () => {
      withEnv(validEnv, () => { expect(() => validateConfig()).not.toThrow(); });
    });
    it('rejects a non-boolean value', () => {
      withEnv({ ...validEnv, BREEZE_AI_ARTIFACT_CAPTURE_ENABLED: 'maybe' }, () => {
        expect(() => validateConfig()).toThrow(/BREEZE_AI_ARTIFACT_CAPTURE_ENABLED must be a boolean/);
      });
    });
    it('refuses true with no blob store configured (self-hosted included)', () => {
      withEnv({ ...validEnv, IS_HOSTED: 'false', BREEZE_AI_ARTIFACT_CAPTURE_ENABLED: 'true' }, () => {
        expect(() => validateConfig()).toThrow(/requires an artifact blob store/);
      });
    });
    it('still refuses self-hosted when both flags are true and no blob store (workspace flag is inert there)', () => {
      withEnv({ ...validEnv, IS_HOSTED: 'false', BREEZE_AI_WORKSPACE_ENABLED: 'true', BREEZE_AI_ARTIFACT_CAPTURE_ENABLED: 'true' }, () => {
        expect(() => validateConfig()).toThrow(/artifact blob store/);
      });
    });
    it('accepts true with a blob store configured', () => {
      withEnv({ ...validEnv, IS_HOSTED: 'false', BREEZE_AI_ARTIFACT_CAPTURE_ENABLED: 'true', ...blob }, () => {
        expect(() => validateConfig()).not.toThrow();
      });
    });
  });

  describe('APPROVER_ASSURANCE_DEFAULT_ENFORCE_FROM', () => {
    it('is valid when unset or blank', () => {
      withEnv(validEnv, () => { expect(() => validateConfig()).not.toThrow(); });
      withEnv({ ...validEnv, APPROVER_ASSURANCE_DEFAULT_ENFORCE_FROM: '' }, () => {
        expect(() => validateConfig()).not.toThrow();
      });
    });
    it('accepts an ISO date or timestamp', () => {
      withEnv({ ...validEnv, APPROVER_ASSURANCE_DEFAULT_ENFORCE_FROM: '2027-01-15' }, () => {
        expect(() => validateConfig()).not.toThrow();
      });
      withEnv({ ...validEnv, APPROVER_ASSURANCE_DEFAULT_ENFORCE_FROM: '2027-01-15T09:00:00Z' }, () => {
        expect(() => validateConfig()).not.toThrow();
      });
    });
    it('refuses to boot on an unparseable value', () => {
      withEnv({ ...validEnv, APPROVER_ASSURANCE_DEFAULT_ENFORCE_FROM: 'next tuesday' }, () => {
        expect(() => validateConfig()).toThrow(/APPROVER_ASSURANCE_DEFAULT_ENFORCE_FROM/);
      });
    });
  });

  describe('AGENT_ENROLL_RATE_WINDOW_SECONDS upper bound (#9457)', () => {
    // The window is the /enroll 429 Retry-After; W09 agents cap at 300 s after x1.3 jitter.
    it('accepts 230 and refuses 231', () => {
      withEnv({ ...validEnv, AGENT_ENROLL_RATE_WINDOW_SECONDS: '230' }, () => { expect(() => validateConfig()).not.toThrow(); });
      withEnv({ ...validEnv, AGENT_ENROLL_RATE_WINDOW_SECONDS: '231' }, () => {
        expect(() => validateConfig()).toThrow(/AGENT_ENROLL_RATE_WINDOW_SECONDS/);
      });
    });
  });

  describe.each(['AGENT_ENROLL_RATE_LIMIT', 'AGENT_ENROLL_RATE_WINDOW_SECONDS'])('%s (#7472)', (name) => {
    it('is valid when unset, blank, or a positive integer', () => {
      withEnv(validEnv, () => { expect(() => validateConfig()).not.toThrow(); });
      withEnv({ ...validEnv, [name]: '' }, () => { expect(() => validateConfig()).not.toThrow(); });
      withEnv({ ...validEnv, [name]: '120' }, () => { expect(() => validateConfig()).not.toThrow(); });
    });
    it('accepts surrounding whitespace', () => {
      withEnv({ ...validEnv, [name]: ' 10 ' }, () => { expect(() => validateConfig()).not.toThrow(); });
    });
    it.each(['0', '-1', 'ten', '1.5', '+5', '007', '99999999999999999999'])('refuses to boot on %s', (bad) => {
      withEnv({ ...validEnv, [name]: bad }, () => {
        expect(() => validateConfig()).toThrow(new RegExp(name));
      });
    });
  });

  it('does not require IP classification provider configuration', () => {
    const previousProvider = process.env.IP_CLASSIFY_PROVIDER;
    const previousKey = process.env.IP_CLASSIFY_API_KEY;
    delete process.env.IP_CLASSIFY_PROVIDER;
    delete process.env.IP_CLASSIFY_API_KEY;
    try {
      withEnv(validEnv, () => expect(() => validateConfig()).not.toThrow());
    } finally {
      if (previousProvider === undefined) delete process.env.IP_CLASSIFY_PROVIDER;
      else process.env.IP_CLASSIFY_PROVIDER = previousProvider;
      if (previousKey === undefined) delete process.env.IP_CLASSIFY_API_KEY;
      else process.env.IP_CLASSIFY_API_KEY = previousKey;
    }
  });

  it('accepts terminal preparation because guarded issuance is unconditional', () => {
    withEnv({
      ...validEnv,
      AUTH_BROWSER_TERMINAL_PREPARATION_ENABLED: 'true',
    }, () => {
      expect(() => validateConfig()).not.toThrow();
    });
  });

  it.each([
    'trusted.cloudflareaccess.com@evil.example',
    'trusted.cloudflareaccess.com:443',
    'trusted.cloudflareaccess.com/path',
    'trusted.cloudflareaccess.com?next=evil',
    'trusted.cloudflareaccess.com#fragment',
    'trusted.cloudflareaccess.com.evil.example',
    'evil.example',
    'TRUSTED.cloudflareaccess.com',
    'trusted.cloudflareaccess.com.',
  ])('rejects non-canonical or untrusted CF Access team domain %s', (teamDomain) => {
    withEnv({
      ...validEnv,
      CF_ACCESS_TRUST_ENABLED: 'true',
      CF_ACCESS_TEAM_DOMAIN: teamDomain,
      CF_ACCESS_AUD: 'aud-app-1234567890abcdef',
    }, () => {
      expect(() => validateConfig()).toThrow(/CF_ACCESS_TEAM_DOMAIN/);
    });
  });

  it('accepts a canonical lowercase Cloudflare Access team hostname', () => {
    withEnv({
      ...validEnv,
      CF_ACCESS_TRUST_ENABLED: 'true',
      CF_ACCESS_TEAM_DOMAIN: 'trusted-team.cloudflareaccess.com',
      CF_ACCESS_AUD: 'aud-app-1234567890abcdef',
    }, () => {
      expect(() => validateConfig()).not.toThrow();
    });
  });

  it.each([
    ['AUTH_BROWSER_TERMINAL_PREPARATION_ENABLED', 'enabled'],
  ])('rejects an invalid boolean rollout value for %s', (key, value) => {
    withEnv({ ...validEnv, [key]: value }, () => {
      expect(() => validateConfig()).toThrow(new RegExp(key));
    });
  });

  it('passes with valid config in production', () => {
    withEnv({
      ...validEnv,
      NODE_ENV: 'production',
      CORS_ALLOWED_ORIGINS: 'https://app.breeze.io',
      TRUST_PROXY_HEADERS: 'true',
    }, () => {
      const config = validateConfig();
      expect(config.NODE_ENV).toBe('production');
    });
  });

  it('accepts a dedicated base64-encoded 32-byte partner export cursor key in production', () => {
    withEnv({
      ...validEnv,
      NODE_ENV: 'production',
      CORS_ALLOWED_ORIGINS: 'https://app.breeze.io',
      TRUST_PROXY_HEADERS: 'true',
    }, () => {
      const config = validateConfig();
      expect(config.PARTNER_API_CURSOR_SIGNING_KEY).toBe(validEnv.PARTNER_API_CURSOR_SIGNING_KEY);
    });
  });

  it('rejects a missing partner export cursor signing key in production', () => {
    withEnv({
      ...validEnv,
      NODE_ENV: 'production',
      PARTNER_API_CURSOR_SIGNING_KEY: '',
      CORS_ALLOWED_ORIGINS: 'https://app.breeze.io',
      TRUST_PROXY_HEADERS: 'true',
    }, () => {
      expect(() => validateConfig()).toThrow('PARTNER_API_CURSOR_SIGNING_KEY');
    });
  });

  it('rejects invalid or shorter-than-32-byte partner export cursor keys in production', () => {
    for (const key of ['not valid base64***', Buffer.alloc(31, 7).toString('base64')]) {
      withEnv({
        ...validEnv,
        NODE_ENV: 'production',
        PARTNER_API_CURSOR_SIGNING_KEY: key,
        CORS_ALLOWED_ORIGINS: 'https://app.breeze.io',
        TRUST_PROXY_HEADERS: 'true',
      }, () => {
        expect(() => validateConfig()).toThrow('PARTNER_API_CURSOR_SIGNING_KEY');
        expect(() => validateConfig()).toThrow('32 bytes');
      });
    }
  });

  it('rejects reusing JWT_SECRET as the partner export cursor signing key', () => {
    withEnv({
      ...validEnv,
      NODE_ENV: 'production',
      JWT_SECRET: validEnv.PARTNER_API_CURSOR_SIGNING_KEY,
      CORS_ALLOWED_ORIGINS: 'https://app.breeze.io',
      TRUST_PROXY_HEADERS: 'true',
    }, () => {
      expect(() => validateConfig()).toThrow('must not reuse secret material');
      expect(() => validateConfig()).toThrow('PARTNER_API_CURSOR_SIGNING_KEY');
    });
  });

  it('rejects cursor bytes that equal UTF-8 JWT_SECRET despite different encodings', () => {
    const jwtSecret = '0123456789abcdef0123456789ABCDEF';
    withEnv({
      ...validEnv,
      NODE_ENV: 'production',
      JWT_SECRET: jwtSecret,
      PARTNER_API_CURSOR_SIGNING_KEY: Buffer.from(jwtSecret, 'utf8').toString('base64'),
      CORS_ALLOWED_ORIGINS: 'https://app.breeze.io',
      TRUST_PROXY_HEADERS: 'true',
    }, () => {
      expect(() => validateConfig()).toThrow('PARTNER_API_CURSOR_SIGNING_KEY');
      expect(() => validateConfig()).toThrow('JWT_SECRET key material');
    });
  });

  describe('M365 customer Graph-read onboarding', () => {
    const descriptorEnv = (signingJwkFile: string) => ({
      M365_CUSTOMER_GRAPH_READ_ONBOARDING_ENABLED: 'true',
      M365_CUSTOMER_GRAPH_READ_CLIENT_ID: '33333333-3333-4333-8333-333333333333',
      M365_CUSTOMER_GRAPH_READ_VAULT_REF:
        'akv://customer-vault.vault.azure.net/m365-customer-graph-read/0123456789abcdef0123456789abcdef',
      M365_CUSTOMER_GRAPH_READ_CREDENTIAL_VERSION: '0123456789abcdef0123456789abcdef',
      M365_CUSTOMER_GRAPH_READ_ONBOARDING_ORG_IDS: '11111111-1111-4111-8111-111111111111',
      M365_GRAPH_READ_EXECUTOR_URL: 'https://m365-graph-read.internal.example.test',
      M365_GRAPH_READ_EXECUTOR_AUDIENCE: 'm365-graph-read-executor',
      M365_GRAPH_READ_EXECUTOR_SIGNING_PRIVATE_JWK_FILE: signingJwkFile,
      M365_GRAPH_READ_EXECUTOR_SIGNING_KID: 'graph-read-api-1',
      PUBLIC_URL: 'https://console.example.test',
    });

    it('refuses boot when onboarding is enabled without a complete descriptor', () => {
      withEnv({
        ...validEnv,
        M365_CUSTOMER_GRAPH_READ_ONBOARDING_ENABLED: 'true',
        M365_CUSTOMER_GRAPH_READ_CLIENT_ID: '',
      }, () => {
        expect(() => validateConfig()).toThrow(/M365_CUSTOMER_GRAPH_READ_CLIENT_ID/);
      });
    });

    it('validates the complete descriptor at boot when onboarding is enabled', () => {
      const dir = mkdtempSync(join(tmpdir(), 'breeze-m365-boot-'));
      const signingJwkFile = join(dir, 'signing.jwk');
      writeFileSync(signingJwkFile, JSON.stringify({
        kty: 'OKP',
        crv: 'Ed25519',
        alg: 'EdDSA',
        use: 'sig',
        kid: 'graph-read-api-1',
        x: Buffer.alloc(32, 1).toString('base64url'),
        d: Buffer.alloc(32, 2).toString('base64url'),
      }), { mode: 0o600 });
      chmodSync(signingJwkFile, 0o600);

      try {
        withEnv({ ...validEnv, ...descriptorEnv(signingJwkFile) }, () => {
          expect(() => validateConfig()).not.toThrow();
        });
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it('does not require or parse descriptor fields when onboarding is disabled', () => {
      withEnv({
        ...validEnv,
        M365_CUSTOMER_GRAPH_READ_ONBOARDING_ENABLED: 'false',
        M365_CUSTOMER_GRAPH_READ_CLIENT_ID: 'not-a-uuid',
        M365_GRAPH_READ_EXECUTOR_SIGNING_PRIVATE_JWK_FILE: '/missing/signing.jwk',
      }, () => {
        expect(() => validateConfig()).not.toThrow();
      });
    });
  });

  describe('Portal Entra app (portal registration W4)', () => {
    const portalEntra = {
      PORTAL_ENTRA_CLIENT_ID: '44444444-4444-4444-8444-444444444444',
      PORTAL_ENTRA_CLIENT_SECRET: 'portal-entra-secret',
    };

    it('refuses boot when the app is configured with a malformed callback base', () => {
      withEnv({ ...validEnv, ...portalEntra, PORTAL_ENTRA_CALLBACK_BASE_URL: 'https://portal.example.test/sub/path' }, () => {
        expect(() => validateConfig()).toThrow(/PORTAL_ENTRA_CALLBACK_BASE_URL/);
      });
    });

    it('boots with a valid base, and ignores the base entirely when the app is not configured', () => {
      withEnv({ ...validEnv, ...portalEntra, PORTAL_ENTRA_CALLBACK_BASE_URL: 'https://portal.example.test' }, () => {
        expect(() => validateConfig()).not.toThrow();
      });
      withEnv({ ...validEnv, PORTAL_ENTRA_CLIENT_ID: '', PORTAL_ENTRA_CALLBACK_BASE_URL: 'not a url' }, () => {
        expect(() => validateConfig()).not.toThrow();
      });
    });
  });

  describe('Portal Google client (portal registration W7)', () => {
    const portalGoogle = {
      PORTAL_GOOGLE_CLIENT_ID: '123456789012-abcdefghijklmnop.apps.googleusercontent.com',
      PORTAL_GOOGLE_CLIENT_SECRET: 'portal-google-secret',
    };

    it('refuses boot when the client is configured with a malformed callback base or client id', () => {
      withEnv({ ...validEnv, ...portalGoogle, PORTAL_GOOGLE_CALLBACK_BASE_URL: 'https://portal.example.test/sub/path' }, () => {
        expect(() => validateConfig()).toThrow(/PORTAL_GOOGLE_CALLBACK_BASE_URL/);
      });
      withEnv({ ...validEnv, ...portalGoogle, PORTAL_GOOGLE_CLIENT_ID: 'not-a-google-client' }, () => {
        expect(() => validateConfig()).toThrow(/PORTAL_GOOGLE_CLIENT_ID/);
      });
    });

    it('boots with a valid base, and ignores the base entirely when the client is not configured', () => {
      withEnv({ ...validEnv, ...portalGoogle, PORTAL_GOOGLE_CALLBACK_BASE_URL: 'https://portal.example.test' }, () => {
        expect(() => validateConfig()).not.toThrow();
      });
      withEnv({ ...validEnv, PORTAL_GOOGLE_CLIENT_ID: '', PORTAL_GOOGLE_CALLBACK_BASE_URL: 'not a url' }, () => {
        expect(() => validateConfig()).not.toThrow();
      });
    });
  });

  describe('PORTAL_SELF_REGISTRATION_ENABLED (portal registration W6)', () => {
    it('boots when unset, empty, true, 1, false or 0', () => {
      // Unset is the base validEnv case every other test boots with.
      for (const value of ['', 'true', '1', 'false', '0', 'TRUE', ' false ']) {
        withEnv({ ...validEnv, PORTAL_SELF_REGISTRATION_ENABLED: value }, () => {
          expect(() => validateConfig()).not.toThrow();
        });
      }
    });

    it('refuses boot on any other value', () => {
      for (const value of ['yes', 'off', '2']) {
        withEnv({ ...validEnv, PORTAL_SELF_REGISTRATION_ENABLED: value }, () => {
          expect(() => validateConfig()).toThrow(/PORTAL_SELF_REGISTRATION_ENABLED/);
        });
      }
    });
  });

  describe('M365 customer Graph-actions onboarding + reveal key', () => {
    it('refuses boot when actions onboarding is enabled without a complete descriptor', () => {
      withEnv({
        ...validEnv,
        M365_CUSTOMER_GRAPH_ACTIONS_ONBOARDING_ENABLED: 'true',
        M365_CUSTOMER_GRAPH_ACTIONS_CLIENT_ID: '',
      }, () => {
        expect(() => validateConfig()).toThrow(/M365_CUSTOMER_GRAPH_ACTIONS_CLIENT_ID/);
      });
    });

    it('warns (but does not refuse boot) when APP_ENCRYPTION_KEY_ID is unset in production', () => {
      // No feature flag gates /integrations/{communication,monitoring,ticketing,psa}
      // — they are mounted unconditionally under the default BREEZE_ROLE 'all' —
      // but this is deliberately a WARNING, not a hard error: guided-setup.sh
      // has never generated APP_ENCRYPTION_KEY_ID, so refusing boot would brick
      // every existing self-hosted upgrade and every fresh guided install. The
      // failure lands at the point of use instead (503 from the seal site).
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      withEnv({
        ...validEnv,
        NODE_ENV: 'production',
        CORS_ALLOWED_ORIGINS: 'https://app.breeze.io',
        TRUST_PROXY_HEADERS: 'false',
        APP_ENCRYPTION_KEY_ID: '',
      }, () => {
        expect(() => validateConfig()).not.toThrow();
        expect(warnSpy).toHaveBeenCalledWith(
          expect.stringContaining('APP_ENCRYPTION_KEY_ID'),
        );
        const sealWarnings = warnSpy.mock.calls
          .flat()
          .filter((m) => typeof m === 'string' && m.includes('APP_ENCRYPTION_KEY_ID'));
        expect(sealWarnings.join('\n')).toContain('503');
      });
      warnSpy.mockRestore();
    });

    it('does not warn about APP_ENCRYPTION_KEY_ID outside production, or when it is set', () => {
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      withEnv({
        ...validEnv,
        NODE_ENV: 'development',
        APP_ENCRYPTION_KEY_ID: '',
      }, () => {
        expect(() => validateConfig()).not.toThrow();
        expect(
          warnSpy.mock.calls
            .flat()
            .filter((m) => typeof m === 'string' && m.includes('APP_ENCRYPTION_KEY_ID')),
        ).toHaveLength(0);
      });
      warnSpy.mockClear();
      withEnv({
        ...validEnv,
        NODE_ENV: 'production',
        CORS_ALLOWED_ORIGINS: 'https://app.breeze.io',
        TRUST_PROXY_HEADERS: 'false',
      }, () => {
        validateConfig();
        expect(
          warnSpy.mock.calls
            .flat()
            .filter((m) => typeof m === 'string' && m.includes('APP_ENCRYPTION_KEY_ID')),
        ).toHaveLength(0);
      });
      warnSpy.mockRestore();
    });

    it('requires APP_ENCRYPTION_KEY_ID when write-action tools are enabled', () => {
      // Tools-enabled boot also validates the full actions executor descriptor
      // (Task 4's validateM365CustomerGraphActionsRuntimeConfigAtBoot) — supply
      // a complete, valid descriptor here so this test isolates the
      // APP_ENCRYPTION_KEY_ID rule rather than tripping the descriptor check.
      //
      // Since #3374 the key-id rule lives in the schema superRefine, so it now
      // fires during safeParse — BEFORE the descriptor validator rather than
      // after it. The descriptor below is therefore no longer load-bearing for
      // this assertion; it is kept so the test still fails for the RIGHT reason
      // if the rule ever moves back to a post-parse position.
      const dir = mkdtempSync(join(tmpdir(), 'breeze-m365-actions-boot-'));
      const signingJwkFile = join(dir, 'signing.jwk');
      writeFileSync(signingJwkFile, JSON.stringify({
        kty: 'OKP',
        crv: 'Ed25519',
        alg: 'EdDSA',
        use: 'sig',
        kid: 'graph-actions-api-1',
        x: Buffer.alloc(32, 1).toString('base64url'),
        d: Buffer.alloc(32, 2).toString('base64url'),
      }), { mode: 0o600 });
      chmodSync(signingJwkFile, 0o600);

      try {
        withEnv({
          ...validEnv,
          M365_GRAPH_ACTIONS_TOOLS_ENABLED: 'true',
          M365_GRAPH_ACTIONS_TOOLS_ORG_IDS: '*',
          M365_CUSTOMER_GRAPH_ACTIONS_CLIENT_ID: '33333333-3333-4333-8333-333333333333',
          M365_CUSTOMER_GRAPH_ACTIONS_CREDENTIAL_VERSION: '0123456789abcdef0123456789abcdef',
          M365_CUSTOMER_GRAPH_ACTIONS_VAULT_REF:
            'akv://customer-vault.vault.azure.net/m365-customer-graph-actions/0123456789abcdef0123456789abcdef',
          M365_GRAPH_ACTIONS_EXECUTOR_URL: 'https://m365-graph-actions.internal.example.test',
          M365_GRAPH_ACTIONS_EXECUTOR_AUDIENCE: 'm365-graph-actions-executor',
          M365_GRAPH_ACTIONS_EXECUTOR_SIGNING_PRIVATE_JWK_FILE: signingJwkFile,
          M365_GRAPH_ACTIONS_EXECUTOR_SIGNING_KID: 'graph-actions-api-1',
          PUBLIC_URL: 'https://console.example.test',
          APP_ENCRYPTION_KEY_ID: '',
        }, () => {
          expect(() => validateConfig()).toThrow(/APP_ENCRYPTION_KEY_ID/);
        });
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });

  describe('M365 communications-delegated (comms) boot validation', () => {
    it('fails boot when comms onboarding is enabled without a client id', () => {
      withEnv({
        ...validEnv,
        M365_COMMS_ONBOARDING_ENABLED: 'true',
        M365_COMMS_CLIENT_ID: '',
      }, () => {
        expect(() => validateConfig()).toThrow(/M365_COMMS_CLIENT_ID is required/);
      });
    });

    it('fails boot when comms tools are enabled without a user allowlist', () => {
      // The loader never reads the tools allowlist (it's on the hot
      // tool-registration path), so the boot validator must check it
      // explicitly — this proves the call site in validate.ts is wired.
      const dir = mkdtempSync(join(tmpdir(), 'breeze-m365-comms-boot-'));
      const signingJwkFile = join(dir, 'signing.jwk');
      writeFileSync(signingJwkFile, JSON.stringify({
        kty: 'OKP',
        crv: 'Ed25519',
        alg: 'EdDSA',
        use: 'sig',
        kid: 'comms-kid-1',
        x: Buffer.alloc(32, 1).toString('base64url'),
        d: Buffer.alloc(32, 2).toString('base64url'),
      }), { mode: 0o600 });
      chmodSync(signingJwkFile, 0o600);

      try {
        withEnv({
          ...validEnv,
          M365_COMMS_TOOLS_ENABLED: 'true',
          M365_COMMS_CLIENT_ID: '33333333-3333-4333-8333-333333333333',
          M365_COMMS_EXECUTOR_URL: 'https://comms-executor.internal.example.test',
          M365_COMMS_EXECUTOR_AUDIENCE: 'm365-communications-executor',
          M365_COMMS_EXECUTOR_SIGNING_PRIVATE_JWK_FILE: signingJwkFile,
          M365_COMMS_EXECUTOR_SIGNING_KID: 'comms-kid-1',
          PUBLIC_URL: 'https://console.example.test',
        }, () => {
          expect(() => validateConfig()).toThrow(/M365_COMMS_TOOLS_USER_IDS/);
        });
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });

  it('rejects production with only the administrator DATABASE_URL', () => {
    withEnv({
      ...validEnv,
      NODE_ENV: 'production',
      DATABASE_URL_APP: '',
      BREEZE_APP_DB_PASSWORD: '',
      POSTGRES_PASSWORD: '',
      CORS_ALLOWED_ORIGINS: 'https://app.breeze.io',
      TRUST_PROXY_HEADERS: 'true',
    }, () => {
      expect(() => validateConfig()).toThrow(
        /DATABASE_URL_APP.*BREEZE_APP_DB_PASSWORD.*POSTGRES_PASSWORD/i,
      );
    });
  });

  it.each([
    ['DATABASE_URL_APP', 'postgresql://breeze_app:request-secret@localhost:5432/breeze'],
    ['BREEZE_APP_DB_PASSWORD', 'request-secret'],
    ['POSTGRES_PASSWORD', 'request-secret'],
  ] as const)('accepts the %s request-role credential path in production', (key, value) => {
    withEnv({
      ...validEnv,
      NODE_ENV: 'production',
      DATABASE_URL_APP: '',
      BREEZE_APP_DB_PASSWORD: '',
      POSTGRES_PASSWORD: '',
      [key]: value,
      CORS_ALLOWED_ORIGINS: 'https://app.breeze.io',
      TRUST_PROXY_HEADERS: 'true',
    }, () => {
      expect(validateConfig()[key]).toBe(value);
    });
  });

  it('accepts explicit production bootstrap admin credentials', () => {
    withEnv({
      ...validEnv,
      NODE_ENV: 'production',
      CORS_ALLOWED_ORIGINS: 'https://app.breeze.io',
      TRUST_PROXY_HEADERS: 'true',
      BREEZE_BOOTSTRAP_ADMIN_EMAIL: 'owner@example.test',
      BREEZE_BOOTSTRAP_ADMIN_PASSWORD: 'operator-generated-credential-32-chars',
    }, () => {
      const config = validateConfig();
      expect(config.BREEZE_BOOTSTRAP_ADMIN_EMAIL).toBe('owner@example.test');
    });
  });

  it('rejects partial production bootstrap admin credentials', () => {
    withEnv({
      ...validEnv,
      NODE_ENV: 'production',
      CORS_ALLOWED_ORIGINS: 'https://app.breeze.io',
      TRUST_PROXY_HEADERS: 'true',
      BREEZE_BOOTSTRAP_ADMIN_PASSWORD: 'operator-generated-credential-32-chars',
    }, () => {
      expect(() => validateConfig()).toThrow('BREEZE_BOOTSTRAP_ADMIN_EMAIL');
    });
  });

  it('rejects production bootstrap admin development defaults', () => {
    withEnv({
      ...validEnv,
      NODE_ENV: 'production',
      CORS_ALLOWED_ORIGINS: 'https://app.breeze.io',
      TRUST_PROXY_HEADERS: 'true',
      BREEZE_BOOTSTRAP_ADMIN_EMAIL: 'admin@breeze.local',
      BREEZE_BOOTSTRAP_ADMIN_PASSWORD: 'BreezeAdmin123!',
    }, () => {
      expect(() => validateConfig()).toThrow('development default');
    });
  });

  it('throws when DATABASE_URL is missing', () => {
    withEnv({ ...validEnv, DATABASE_URL: '' }, () => {
      expect(() => validateConfig()).toThrow('DATABASE_URL');
    });
  });

  it('throws when DATABASE_URL has invalid format', () => {
    withEnv({ ...validEnv, DATABASE_URL: 'mysql://localhost/db' }, () => {
      expect(() => validateConfig()).toThrow('postgres');
    });
  });

  it('accepts postgres:// prefix', () => {
    withEnv({ ...validEnv, DATABASE_URL: 'postgres://user:pass@localhost/db' }, () => {
      const config = validateConfig();
      expect(config.DATABASE_URL).toContain('postgres://');
    });
  });

  it('throws when JWT_SECRET is missing', () => {
    const env = { ...validEnv };
    delete (env as any).JWT_SECRET;
    withEnv({ ...env, JWT_SECRET: '' }, () => {
      expect(() => validateConfig()).toThrow('JWT_SECRET');
    });
  });

  it('throws when APP_ENCRYPTION_KEY is missing', () => {
    withEnv({ ...validEnv, APP_ENCRYPTION_KEY: '' }, () => {
      expect(() => validateConfig()).toThrow('APP_ENCRYPTION_KEY');
    });
  });

  it('throws when MFA_ENCRYPTION_KEY is missing', () => {
    withEnv({ ...validEnv, MFA_ENCRYPTION_KEY: '' }, () => {
      expect(() => validateConfig()).toThrow('MFA_ENCRYPTION_KEY');
    });
  });

  it('rejects insecure JWT_SECRET in production', () => {
    withEnv({
      ...validEnv,
      NODE_ENV: 'production',
      JWT_SECRET: 'changeme',
      CORS_ALLOWED_ORIGINS: 'https://app.breeze.io',
      TRUST_PROXY_HEADERS: 'true',
    }, () => {
      expect(() => validateConfig()).toThrow('insecure');
    });
  });

  it('rejects known placeholder values in production', () => {
    withEnv({
      ...validEnv,
      NODE_ENV: 'production',
      JWT_SECRET: 'your-super-secret-jwt-key-change-in-production-must-be-at-least-32-chars',
      CORS_ALLOWED_ORIGINS: 'https://app.breeze.io',
      TRUST_PROXY_HEADERS: 'true',
    }, () => {
      expect(() => validateConfig()).toThrow('insecure');
    });
  });

  it('rejects malformed APP_ENCRYPTION_KEY in production', () => {
    withEnv({
      ...validEnv,
      NODE_ENV: 'production',
      APP_ENCRYPTION_KEY: 'short-non-placeholder-key-material',
      CORS_ALLOWED_ORIGINS: 'https://app.breeze.io',
      TRUST_PROXY_HEADERS: 'true',
    }, () => {
      expect(() => validateConfig()).toThrow('APP_ENCRYPTION_KEY');
      expect(() => validateConfig()).toThrow('32 random bytes');
    });
  });

  it('rejects low-entropy encryption keys in production', () => {
    withEnv({
      ...validEnv,
      NODE_ENV: 'production',
      APP_ENCRYPTION_KEY: '0'.repeat(64),
      CORS_ALLOWED_ORIGINS: 'https://app.breeze.io',
      TRUST_PROXY_HEADERS: 'true',
    }, () => {
      expect(() => validateConfig()).toThrow('low-entropy');
    });
  });

  it('rejects structured sequential encryption keys in production', () => {
    withEnv({
      ...validEnv,
      NODE_ENV: 'production',
      APP_ENCRYPTION_KEY: '000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f',
      MFA_ENCRYPTION_KEY: 'BggflybQysOuzKYNrLNdVFyWG3bw7ntqMUJS3Qdv2xM=',
      CORS_ALLOWED_ORIGINS: 'https://app.breeze.io',
      TRUST_PROXY_HEADERS: 'true',
    }, () => {
      expect(() => validateConfig()).toThrow('low-entropy');
    });
  });

  it('rejects repeated-block encryption keys in production', () => {
    withEnv({
      ...validEnv,
      NODE_ENV: 'production',
      APP_ENCRYPTION_KEY: '440e7e4bafb77c92440e7e4bafb77c92440e7e4bafb77c92440e7e4bafb77c92',
      CORS_ALLOWED_ORIGINS: 'https://app.breeze.io',
      TRUST_PROXY_HEADERS: 'true',
    }, () => {
      expect(() => validateConfig()).toThrow('low-entropy');
    });
  });

  it('rejects reused encryption key domains in production', () => {
    withEnv({
      ...validEnv,
      NODE_ENV: 'production',
      MFA_ENCRYPTION_KEY: validEnv.APP_ENCRYPTION_KEY,
      CORS_ALLOWED_ORIGINS: 'https://app.breeze.io',
      TRUST_PROXY_HEADERS: 'true',
    }, () => {
      expect(() => validateConfig()).toThrow('must not reuse secret material');
    });
  });

  it('rejects reused encryption key material across different encodings in production', () => {
    withEnv({
      ...validEnv,
      NODE_ENV: 'production',
      MFA_ENCRYPTION_KEY: 'RA5+S6+3fJLMOPgYyQrS5MFVCJpDjmp5BXKjKOUytgo=',
      CORS_ALLOWED_ORIGINS: 'https://app.breeze.io',
      TRUST_PROXY_HEADERS: 'true',
    }, () => {
      expect(() => validateConfig()).toThrow('key material');
    });
  });

  it('rejects encryption keys reused with configured peppers in production', () => {
    withEnv({
      ...validEnv,
      NODE_ENV: 'production',
      ENROLLMENT_KEY_PEPPER: validEnv.APP_ENCRYPTION_KEY,
      CORS_ALLOWED_ORIGINS: 'https://app.breeze.io',
      TRUST_PROXY_HEADERS: 'true',
    }, () => {
      expect(() => validateConfig()).toThrow('must not reuse secret material');
    });
  });

  it('requires a release artifact manifest public key for production GitHub binaries', () => {
    withEnv({
      ...validEnv,
      NODE_ENV: 'production',
      BINARY_SOURCE: 'github',
      RELEASE_ARTIFACT_MANIFEST_PUBLIC_KEYS: '',
      BREEZE_RELEASE_ARTIFACT_MANIFEST_PUBLIC_KEYS: '',
      CORS_ALLOWED_ORIGINS: 'https://app.breeze.io',
      TRUST_PROXY_HEADERS: 'true',
    }, () => {
      expect(() => validateConfig()).toThrow('RELEASE_ARTIFACT_MANIFEST_PUBLIC_KEYS');
    });
  });

  // Task 27 / audit HIGH-2: previously the validator only required
  // RELEASE_ARTIFACT_MANIFEST_PUBLIC_KEYS when BINARY_SOURCE=github. A
  // self-hosted deploy that switched to BINARY_SOURCE=local without the
  // trust key would silently fall back to unsigned manifest acceptance —
  // agents would then trust update manifests with no signature verification.
  // The check now fires for BOTH github and local in production.
  it('refuses BINARY_SOURCE=local without RELEASE_ARTIFACT_MANIFEST_PUBLIC_KEYS in production', () => {
    withEnv({
      ...validEnv,
      NODE_ENV: 'production',
      BINARY_SOURCE: 'local',
      RELEASE_ARTIFACT_MANIFEST_PUBLIC_KEYS: '',
      BREEZE_RELEASE_ARTIFACT_MANIFEST_PUBLIC_KEYS: '',
      CORS_ALLOWED_ORIGINS: 'https://app.breeze.io',
      TRUST_PROXY_HEADERS: 'true',
    }, () => {
      expect(() => validateConfig()).toThrow(/RELEASE_ARTIFACT_MANIFEST_PUBLIC_KEYS/i);
    });
  });

  it('boots when BINARY_SOURCE=local AND the manifest pubkey is set in production', () => {
    withEnv({
      ...validEnv,
      NODE_ENV: 'production',
      BINARY_SOURCE: 'local',
      RELEASE_ARTIFACT_MANIFEST_PUBLIC_KEYS: 'prod-test-release-manifest-public-key',
      CORS_ALLOWED_ORIGINS: 'https://app.breeze.io',
      TRUST_PROXY_HEADERS: 'true',
    }, () => {
      const config = validateConfig();
      expect(config.NODE_ENV).toBe('production');
    });
  });

  it('accepts BREEZE_RELEASE_ARTIFACT_MANIFEST_PUBLIC_KEYS as a fallback when BINARY_SOURCE=local', () => {
    withEnv({
      ...validEnv,
      NODE_ENV: 'production',
      BINARY_SOURCE: 'local',
      RELEASE_ARTIFACT_MANIFEST_PUBLIC_KEYS: '',
      BREEZE_RELEASE_ARTIFACT_MANIFEST_PUBLIC_KEYS: 'prod-test-release-manifest-public-key',
      CORS_ALLOWED_ORIGINS: 'https://app.breeze.io',
      TRUST_PROXY_HEADERS: 'true',
    }, () => {
      const config = validateConfig();
      expect(config.NODE_ENV).toBe('production');
    });
  });

  it('does not require manifest pubkey for BINARY_SOURCE=local outside production', () => {
    withEnv({
      ...validEnv,
      NODE_ENV: 'development',
      BINARY_SOURCE: 'local',
      RELEASE_ARTIFACT_MANIFEST_PUBLIC_KEYS: '',
      BREEZE_RELEASE_ARTIFACT_MANIFEST_PUBLIC_KEYS: '',
    }, () => {
      expect(() => validateConfig()).not.toThrow();
    });
  });

  describe('BINARY_GITHUB_REPOSITORY (BYO signing, spec 3a)', () => {
    const prodBase = {
      ...validEnv,
      NODE_ENV: 'production' as const,
      CORS_ALLOWED_ORIGINS: 'https://app.breeze.io',
      TRUST_PROXY_HEADERS: 'true',
    };

    it('refuses to boot on a malformed repository in any environment', () => {
      withEnv({ ...validEnv, BINARY_GITHUB_REPOSITORY: 'not-a-repo' }, () => {
        expect(() => validateConfig()).toThrow(/BINARY_GITHUB_REPOSITORY/);
      });
    });

    it('refuses to boot on a malformed legacy GITHUB_REPO alias in any environment', () => {
      withEnv({ ...validEnv, GITHUB_REPO: 'not-a-repo' }, () => {
        expect(() => validateConfig()).toThrow(/GITHUB_REPO/);
      });
    });

    it('treats an empty string (compose ${VAR:-} interpolation) as unset', () => {
      withEnv({ ...validEnv, BINARY_GITHUB_REPOSITORY: '' }, () => {
        expect(() => validateConfig()).not.toThrow();
      });
    });

    it('production: overriding the release source requires the manifest trust root', () => {
      withEnv(
        {
          ...prodBase,
          BINARY_GITHUB_REPOSITORY: 'acme/breeze-selfhost-signing',
          RELEASE_ARTIFACT_MANIFEST_PUBLIC_KEYS: '',
          BREEZE_RELEASE_ARTIFACT_MANIFEST_PUBLIC_KEYS: '',
        },
        () => {
          expect(() => validateConfig()).toThrow(/BINARY_GITHUB_REPOSITORY/);
        },
      );
    });

    it('production: overriding via legacy GITHUB_REPO requires the manifest trust root', () => {
      withEnv(
        {
          ...prodBase,
          GITHUB_REPO: 'acme/breeze-selfhost-signing',
          RELEASE_ARTIFACT_MANIFEST_PUBLIC_KEYS: '',
          BREEZE_RELEASE_ARTIFACT_MANIFEST_PUBLIC_KEYS: '',
        },
        () => {
          expect(() => validateConfig()).toThrow(/overrides the release source/);
        },
      );
    });

    it('production: override boots when the trust root is set to the self-hoster key', () => {
      withEnv(
        {
          ...prodBase,
          BINARY_GITHUB_REPOSITORY: 'acme/breeze-selfhost-signing',
          // A key that is NOT the official one — what the signing workflow's
          // run summary actually prints.
          RELEASE_ARTIFACT_MANIFEST_PUBLIC_KEYS: 'kR2Ql8tXvN4mJ7cB1aZfP0sYuE6dW3gH9iL5nO8rT2A=',
        },
        () => {
          expect(() => validateConfig()).not.toThrow();
        },
      );
    });

    // deploy/.env.example ships the official key as an ACTIVE line directly
    // above the BINARY_GITHUB_REPOSITORY hint, so repointing while leaving it
    // in place is the DEFAULT mistake. It used to satisfy the "trust root is
    // set" rule (which only tested non-empty), boot clean, and then fail every
    // sync closed — freezing the fleet behind one console.error.
    it('production: override with ONLY the official key is rejected at boot', () => {
      withEnv(
        {
          ...prodBase,
          BINARY_GITHUB_REPOSITORY: 'acme/breeze-selfhost-signing',
          RELEASE_ARTIFACT_MANIFEST_PUBLIC_KEYS: 'yzx8ftmcls6uBetFC5SYnZhBo+cbur3IX50TbBthTso=',
        },
        () => {
          expect(() => validateConfig()).toThrow(/still \(only\) the official Breeze key/);
        },
      );
    });

    it('production: legacy GITHUB_REPO override with ONLY the official key is rejected too', () => {
      withEnv(
        {
          ...prodBase,
          GITHUB_REPO: 'acme/breeze-selfhost-signing',
          RELEASE_ARTIFACT_MANIFEST_PUBLIC_KEYS: 'yzx8ftmcls6uBetFC5SYnZhBo+cbur3IX50TbBthTso=',
        },
        () => {
          expect(() => validateConfig()).toThrow(/still \(only\) the official Breeze key/);
        },
      );
    });

    // Keeping the official key alongside your own is legitimate: it lets an
    // instance verify official releases during a migration.
    it('production: override boots when the official key is present ALONGSIDE the self-hoster key', () => {
      withEnv(
        {
          ...prodBase,
          BINARY_GITHUB_REPOSITORY: 'acme/breeze-selfhost-signing',
          RELEASE_ARTIFACT_MANIFEST_PUBLIC_KEYS:
            'yzx8ftmcls6uBetFC5SYnZhBo+cbur3IX50TbBthTso=,kR2Ql8tXvN4mJ7cB1aZfP0sYuE6dW3gH9iL5nO8rT2A=',
        },
        () => {
          expect(() => validateConfig()).not.toThrow();
        },
      );
    });

    // The official repository is not an "override" — the official key is
    // exactly right there, and this must keep booting.
    it('production: official repository with the official key is unaffected', () => {
      withEnv(
        {
          ...prodBase,
          BINARY_GITHUB_REPOSITORY: 'lanternops/breeze',
          RELEASE_ARTIFACT_MANIFEST_PUBLIC_KEYS: 'yzx8ftmcls6uBetFC5SYnZhBo+cbur3IX50TbBthTso=',
        },
        () => {
          expect(() => validateConfig()).not.toThrow();
        },
      );
    });

    it.each([
      ['owner/..', 'dot-dot repository segment'],
      ['owner/.', 'single-dot repository segment'],
    ])('rejects %s (%s) — the pattern alone allows it', (value) => {
      withEnv({ ...prodBase, BINARY_GITHUB_REPOSITORY: value }, () => {
        expect(() => validateConfig()).toThrow(/BINARY_GITHUB_REPOSITORY/);
      });
    });

    it('treats an empty legacy GITHUB_REPO as unset (compose always injects the key)', () => {
      withEnv({ ...prodBase, GITHUB_REPO: '' }, () => {
        expect(() => validateConfig()).not.toThrow();
      });
    });
  });

  describe('BINARY_EDITION (hosted fail-closed)', () => {
    const prodBase = {
      ...validEnv,
      NODE_ENV: 'production' as const,
      CORS_ALLOWED_ORIGINS: 'https://app.breeze.io',
      TRUST_PROXY_HEADERS: 'true',
    };

    it('default (unset) boots unchanged in development', () => {
      withEnv(validEnv, () => {
        expect(() => validateConfig()).not.toThrow();
      });
    });

    it('default (unset) boots unchanged in production', () => {
      withEnv(prodBase, () => {
        expect(() => validateConfig()).not.toThrow();
      });
    });

    it('BINARY_EDITION=self-host boots unchanged in production', () => {
      withEnv({ ...prodBase, BINARY_EDITION: 'self-host' }, () => {
        expect(() => validateConfig()).not.toThrow();
      });
    });

    it('BINARY_EDITION=hosted has no effect in development (production-only rule)', () => {
      withEnv({ ...validEnv, BINARY_EDITION: 'hosted', BINARY_SOURCE: 'github' }, () => {
        expect(() => validateConfig()).not.toThrow();
      });
    });

    it('production: BINARY_EDITION=hosted with BINARY_SOURCE=github refuses to boot', () => {
      withEnv(
        { ...prodBase, BINARY_EDITION: 'hosted', BINARY_SOURCE: 'github' },
        () => {
          expect(() => validateConfig()).toThrow(/BINARY_EDITION=hosted requires BINARY_SOURCE=local/);
        },
      );
    });

    it('production: BINARY_EDITION=hosted with BINARY_SOURCE unset (defaults to github) refuses to boot', () => {
      withEnv(
        { ...prodBase, BINARY_EDITION: 'hosted' },
        () => {
          expect(() => validateConfig()).toThrow(/BINARY_EDITION=hosted requires BINARY_SOURCE=local/);
        },
      );
    });

    it('production: BINARY_EDITION=hosted with BINARY_SOURCE=local but no manifest trust root refuses to boot', () => {
      withEnv(
        {
          ...prodBase,
          BINARY_EDITION: 'hosted',
          BINARY_SOURCE: 'local',
          RELEASE_ARTIFACT_MANIFEST_PUBLIC_KEYS: '',
          BREEZE_RELEASE_ARTIFACT_MANIFEST_PUBLIC_KEYS: '',
        },
        () => {
          expect(() => validateConfig()).toThrow(/BINARY_EDITION=hosted requires RELEASE_ARTIFACT_MANIFEST_PUBLIC_KEYS/);
        },
      );
    });

    it('production: BINARY_EDITION=hosted with BINARY_SOURCE=local and a trust root boots cleanly', () => {
      withEnv(
        {
          ...prodBase,
          BINARY_EDITION: 'hosted',
          BINARY_SOURCE: 'local',
          RELEASE_ARTIFACT_MANIFEST_PUBLIC_KEYS: 'yzx8ftmcls6uBetFC5SYnZhBo+cbur3IX50TbBthTso=',
        },
        () => {
          expect(() => validateConfig()).not.toThrow();
        },
      );
    });
  });

  describe('AGENT_BACKUP_SERVER_URL', () => {
    it('accepts a valid https URL', () => {
      withEnv({ ...validEnv, AGENT_BACKUP_SERVER_URL: 'https://new.example.com' }, () => {
        expect(() => validateConfig()).not.toThrow();
      });
    });

    it('accepts http for localhost (dev)', () => {
      withEnv({ ...validEnv, AGENT_BACKUP_SERVER_URL: 'http://localhost:3001' }, () => {
        expect(() => validateConfig()).not.toThrow();
      });
    });

    it('refuses http for non-localhost', () => {
      withEnv({ ...validEnv, AGENT_BACKUP_SERVER_URL: 'http://new.example.com' }, () => {
        expect(() => validateConfig()).toThrow('AGENT_BACKUP_SERVER_URL');
      });
    });

    it('refuses a malformed value (never silently ignored)', () => {
      withEnv({ ...validEnv, AGENT_BACKUP_SERVER_URL: 'not a url' }, () => {
        expect(() => validateConfig()).toThrow('AGENT_BACKUP_SERVER_URL');
      });
    });

    it('unset is fine', () => {
      withEnv({ ...validEnv, AGENT_BACKUP_SERVER_URL: '' }, () => {
        expect(() => validateConfig()).not.toThrow();
      });
    });
  });

  it('accepts documented 32-byte base64 encryption keys in production', () => {
    withEnv({
      ...validEnv,
      NODE_ENV: 'production',
      APP_ENCRYPTION_KEY: 'BggflybQysOuzKYNrLNdVFyWG3bw7ntqMUJS3Qdv2xM=',
      MFA_ENCRYPTION_KEY: 'uA8dTOTNSgE+XrFrurrahEYdyGwdJu6IU5eDXDsXIJ8=',
      CORS_ALLOWED_ORIGINS: 'https://app.breeze.io',
      TRUST_PROXY_HEADERS: 'true',
    }, () => {
      const config = validateConfig();
      expect(config.NODE_ENV).toBe('production');
    });
  });

  it('allows any JWT_SECRET value in development', () => {
    withEnv({
      ...validEnv,
      NODE_ENV: 'development',
      JWT_SECRET: 'changeme',
    }, () => {
      const config = validateConfig();
      expect(config.JWT_SECRET).toBe('changeme');
    });
  });

  it('allows any JWT_SECRET value in test', () => {
    withEnv({
      ...validEnv,
      NODE_ENV: 'test',
      JWT_SECRET: 'e2e-test-jwt-key-with-the-word-changeme',
    }, () => {
      const config = validateConfig();
      expect(config.NODE_ENV).toBe('test');
    });
  });

  it('rejects wildcard CORS in production', () => {
    withEnv({
      ...validEnv,
      NODE_ENV: 'production',
      CORS_ALLOWED_ORIGINS: '*',
      TRUST_PROXY_HEADERS: 'true',
    }, () => {
      expect(() => validateConfig()).toThrow('CORS_ALLOWED_ORIGINS');
    });
  });

  it('rejects missing CORS in production', () => {
    withEnv({
      ...validEnv,
      NODE_ENV: 'production',
      TRUST_PROXY_HEADERS: 'true',
    }, () => {
      expect(() => validateConfig()).toThrow('CORS_ALLOWED_ORIGINS');
    });
  });

  it('requires explicit TRUST_PROXY_HEADERS in production', () => {
    withEnv({
      ...validEnv,
      NODE_ENV: 'production',
      CORS_ALLOWED_ORIGINS: 'https://app.breeze.io',
    }, () => {
      expect(() => validateConfig()).toThrow('TRUST_PROXY_HEADERS');
    });
  });

  // CRIT-1 / Task 25: when TRUST_PROXY_HEADERS=true in production, missing
  // TRUSTED_PROXY_CIDRS used to fall back to loopback-only with a warning.
  // That fallback means `isTrustedProxySource` rejects every upstream — the
  // API then returns the socket IP (the proxy itself), so every request
  // collapses to one fingerprint and per-IP rate limits stop functioning.
  // Boot-refuse the misconfig so a single env-var typo can't enable
  // unlimited credential stuffing against a self-hosted deploy.
  it('refuses boot when TRUST_PROXY_HEADERS=true but TRUSTED_PROXY_CIDRS is empty in production', () => {
    withEnv({
      ...validEnv,
      NODE_ENV: 'production',
      CORS_ALLOWED_ORIGINS: 'https://app.breeze.io',
      TRUST_PROXY_HEADERS: 'true',
      TRUSTED_PROXY_CIDRS: '',
    }, () => {
      expect(() => validateConfig()).toThrow(/TRUSTED_PROXY_CIDRS/i);
    });
  });

  it('rejects broad private trusted proxy CIDRs in production', () => {
    withEnv({
      ...validEnv,
      NODE_ENV: 'production',
      CORS_ALLOWED_ORIGINS: 'https://app.breeze.io',
      TRUST_PROXY_HEADERS: 'true',
      TRUSTED_PROXY_CIDRS: '172.30.0.0/24',
    }, () => {
      expect(() => validateConfig()).toThrow('Private-network trusted proxies');
    });
  });

  it('allows proxy trust without CIDRs when proxy headers are disabled in production', () => {
    withEnv({
      ...validEnv,
      NODE_ENV: 'production',
      CORS_ALLOWED_ORIGINS: 'https://app.breeze.io',
      TRUST_PROXY_HEADERS: 'false',
      TRUSTED_PROXY_CIDRS: '',
    }, () => {
      const config = validateConfig();
      expect(config.TRUST_PROXY_HEADERS).toBe('false');
    });
  });

  // #570 defense-in-depth: IS_HOSTED gates the email-verification path in
  // register.ts. A misconfigured deploy (env not mapped through compose)
  // would silently drop new partners to status='active' and skip the
  // verify gate. Fail loud at startup instead.
  it('throws when IS_HOSTED is missing in production', () => {
    // Empty string ↔ unset for this check (`(data.IS_HOSTED ?? '').trim()`),
    // so this also covers the unset case without depending on shell state.
    withEnv({
      ...validEnv,
      NODE_ENV: 'production',
      CORS_ALLOWED_ORIGINS: 'https://app.breeze.io',
      TRUST_PROXY_HEADERS: 'true',
      IS_HOSTED: '',
    }, () => {
      expect(() => validateConfig()).toThrow('IS_HOSTED');
    });
  });

  it('throws when IS_HOSTED is set to a non-boolean string in production', () => {
    withEnv({
      ...validEnv,
      NODE_ENV: 'production',
      CORS_ALLOWED_ORIGINS: 'https://app.breeze.io',
      TRUST_PROXY_HEADERS: 'true',
      IS_HOSTED: 'maybe',
    }, () => {
      expect(() => validateConfig()).toThrow('IS_HOSTED');
    });
  });

  it.each(['true', 'false', '1', '0', 'yes', 'no', 'on', 'off'])(
    'accepts IS_HOSTED=%j in production',
    (value) => {
      withEnv({
        ...validEnv,
        NODE_ENV: 'production',
        CORS_ALLOWED_ORIGINS: 'https://app.breeze.io',
        TRUST_PROXY_HEADERS: 'true',
        IS_HOSTED: value,
      }, () => {
        expect(() => validateConfig()).not.toThrow();
      });
    },
  );

  it('does not require IS_HOSTED outside production', () => {
    withEnv({ ...validEnv, IS_HOSTED: '' }, () => {
      expect(() => validateConfig()).not.toThrow();
    });
  });

  it('allows missing CORS in development', () => {
    withEnv(validEnv, () => {
      const config = validateConfig();
      expect(config.CORS_ALLOWED_ORIGINS).toBeUndefined();
    });
  });

  it('parses API_PORT correctly', () => {
    withEnv({ ...validEnv, API_PORT: '8080' }, () => {
      const config = validateConfig();
      expect(config.API_PORT).toBe(8080);
    });
  });

  it('rejects invalid API_PORT', () => {
    withEnv({ ...validEnv, API_PORT: '99999' }, () => {
      expect(() => validateConfig()).toThrow();
    });
  });

  it('rejects non-numeric API_PORT', () => {
    withEnv({ ...validEnv, API_PORT: 'abc' }, () => {
      expect(() => validateConfig()).toThrow();
    });
  });

  it('defaults API_PORT to 3001', () => {
    withEnv(validEnv, () => {
      const config = validateConfig();
      expect(config.API_PORT).toBe(3001);
    });
  });

  it('logs warnings for insecure optional secrets', () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    withEnv({
      ...validEnv,
      AGENT_ENROLLMENT_SECRET: 'changeme',
    }, () => {
      validateConfig();
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining('AGENT_ENROLLMENT_SECRET')
      );
    });
    warnSpy.mockRestore();
  });

  it('warns at boot, naming the variable, when INSTALLER_BOOTSTRAP_TOKEN_TTL_MINUTES exceeds 30 days', () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    withEnv({
      ...validEnv,
      INSTALLER_BOOTSTRAP_TOKEN_TTL_MINUTES: '129600',
    }, () => {
      validateConfig();
      const ttlWarnings = warnSpy.mock.calls
        .map((args) => String(args[0]))
        .filter((line) => line.includes('INSTALLER_BOOTSTRAP_TOKEN_TTL_MINUTES'));
      expect(ttlWarnings).toHaveLength(1);
      expect(ttlWarnings[0]).toContain('43200');
    });
    warnSpy.mockRestore();
  });

  it.each(['43200', '10080', '', 'forever'])(
    'does not warn about INSTALLER_BOOTSTRAP_TOKEN_TTL_MINUTES=%j',
    (value) => {
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      withEnv({
        ...validEnv,
        INSTALLER_BOOTSTRAP_TOKEN_TTL_MINUTES: value,
      }, () => {
        validateConfig();
        expect(
          warnSpy.mock.calls.some((args) => String(args[0]).includes('INSTALLER_BOOTSTRAP_TOKEN_TTL_MINUTES')),
        ).toBe(false);
      });
      warnSpy.mockRestore();
    },
  );

  // #8313 W1 review finding 6.
  it.each(['2e9', '2GiB', '2_147_483_648', '12abc', '0'])(
    'warns at boot, naming the variable, when TICKET_IMPORT_MAX_BYTES_PER_HOUR=%j is not a plain positive integer',
    (value) => {
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      withEnv({ ...validEnv, TICKET_IMPORT_MAX_BYTES_PER_HOUR: value }, () => {
        validateConfig();
        const lines = warnSpy.mock.calls.map((args) => String(args[0])).filter((line) => line.includes('TICKET_IMPORT_MAX_BYTES_PER_HOUR'));
        expect(lines).toHaveLength(1);
        expect(lines[0]).toContain('2147483648');
      });
      warnSpy.mockRestore();
    },
  );

  // Portal registration W8 (#11385, plan D7): an unrecognised value reports only; say so at boot.
  it.each(['yes', 'on', 'enforce', '2'])(
    'warns at boot, naming the variable, when PORTAL_DIRECTORY_DEPROVISION_ENFORCE=%j is not true/1/false/0',
    (value) => {
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      withEnv({ ...validEnv, PORTAL_DIRECTORY_DEPROVISION_ENFORCE: value }, () => {
        validateConfig();
        const lines = warnSpy.mock.calls.map((args) => String(args[0])).filter((line) => line.includes('PORTAL_DIRECTORY_DEPROVISION_ENFORCE'));
        expect(lines).toHaveLength(1);
        expect(lines[0]).toContain('report-only');
      });
      warnSpy.mockRestore();
    },
  );

  it.each(['true', '1', 'false', '0', '', ' TRUE '])('does not warn about PORTAL_DIRECTORY_DEPROVISION_ENFORCE=%j', (value) => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    withEnv({ ...validEnv, PORTAL_DIRECTORY_DEPROVISION_ENFORCE: value }, () => {
      validateConfig();
      expect(warnSpy.mock.calls.some((args) => String(args[0]).includes('PORTAL_DIRECTORY_DEPROVISION_ENFORCE'))).toBe(false);
    });
    warnSpy.mockRestore();
  });

  // Retention enforce-by-default (the operational-telemetry jobs): the boot
  // log must say what the unset default now does, and how to opt out.
  const ENFORCE_BY_DEFAULT_RETENTION = [
    'AGENT_HEALTH_OBSERVATION_RETENTION_ENFORCE',
    'SOFTWARE_INVENTORY_OBSERVATION_RETENTION_ENFORCE',
    'FILESYSTEM_SNAPSHOT_RETENTION_ENFORCE',
    'USER_NOTIFICATION_READ_RETENTION_ENFORCE',
    'RESTART_BITLOCKER_EVENT_RECEIPT_RETENTION_ENFORCE',
  ];
  const retentionLines = (warnSpy: { mock: { calls: unknown[][] } }) =>
    warnSpy.mock.calls.map((args) => String(args[0])).filter((line) => line.includes('RETENTION_ENFORCE'));

  it('states at boot, naming each variable, that unset retention flags ENFORCE by default and how to opt out', () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    withEnv({ ...validEnv }, () => {
      validateConfig();
      const lines = retentionLines(warnSpy);
      expect(lines).toHaveLength(1);
      for (const name of ENFORCE_BY_DEFAULT_RETENTION) expect(lines[0]).toContain(name);
      expect(lines[0]).toContain('ENFORCE by default');
      expect(lines[0]).toContain('<NAME>=false');
    });
    warnSpy.mockRestore();
  });

  it('lists only the retention flags still on the enforcing default', () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    withEnv({ ...validEnv, FILESYSTEM_SNAPSHOT_RETENTION_ENFORCE: 'false', USER_NOTIFICATION_READ_RETENTION_ENFORCE: '1' }, () => {
      validateConfig();
      const lines = retentionLines(warnSpy);
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain('AGENT_HEALTH_OBSERVATION_RETENTION_ENFORCE');
      expect(lines[0]).not.toContain('FILESYSTEM_SNAPSHOT_RETENTION_ENFORCE');
      expect(lines[0]).not.toContain('USER_NOTIFICATION_READ_RETENTION_ENFORCE');
    });
    warnSpy.mockRestore();
  });

  it('is silent when every enforcing-default retention flag is set explicitly', () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const explicit = Object.fromEntries(ENFORCE_BY_DEFAULT_RETENTION.map((name) => [name, 'false']));
    withEnv({ ...validEnv, ...explicit }, () => {
      validateConfig();
      expect(retentionLines(warnSpy)).toHaveLength(0);
    });
    warnSpy.mockRestore();
  });

  it('names the same flags the code enforces by default', () => {
    expect([...RETENTION_ENFORCE_BY_DEFAULT_FLAGS]).toEqual(ENFORCE_BY_DEFAULT_RETENTION);
  });

  it.each(ENFORCE_BY_DEFAULT_RETENTION.flatMap((name) => ['yes', 'on', 'no'].map((value) => [name, value])))(
    'warns that %s=%j runs report-only despite the enforcing default',
    (name, value) => {
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      withEnv({ ...validEnv, [name]: value }, () => {
        validateConfig();
        const lines = retentionLines(warnSpy).filter((l) => l.includes(`"${value}"`));
        expect(lines).toHaveLength(1);
        expect(lines[0]).toContain(name);
        expect(lines[0]).toContain('report-only');
      });
      warnSpy.mockRestore();
    },
  );

  it.each(['2147483648', '52428800', ''])('does not warn about TICKET_IMPORT_MAX_BYTES_PER_HOUR=%j', (value) => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    withEnv({ ...validEnv, TICKET_IMPORT_MAX_BYTES_PER_HOUR: value }, () => {
      validateConfig();
      expect(warnSpy.mock.calls.some((args) => String(args[0]).includes('TICKET_IMPORT_MAX_BYTES_PER_HOUR'))).toBe(false);
    });
    warnSpy.mockRestore();
  });

  // Network Proxy rewrite size bound (routes/tunnelHttpRewriteBody.ts).
  it.each([
    ['TUNNEL_REWRITE_MAX_BYTES', '2MiB', /not a plain positive integer/],
    ['TUNNEL_REWRITE_MAX_BYTES', '0', /not a plain positive integer/],
    ['TUNNEL_REWRITE_MAX_BYTES', '1024', /below the minimum of 65536/],
    ['TUNNEL_REWRITE_MAX_BYTES', '67108864', /above the maximum of 33554432/],
    ['TUNNEL_REWRITE_OVERSIZE', 'block', /not passthrough or refuse/],
  ])('warns at boot when %s=%j', (key, value, message) => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    withEnv({ ...validEnv, [key]: value }, () => {
      validateConfig();
      const lines = warnSpy.mock.calls.map((args) => String(args[0])).filter((line) => line.includes(key));
      expect(lines).toHaveLength(1);
      expect(lines[0]).toMatch(message);
    });
    warnSpy.mockRestore();
  });

  it.each([
    ['TUNNEL_REWRITE_MAX_BYTES', '2097152'],
    ['TUNNEL_REWRITE_MAX_BYTES', ''],
    ['TUNNEL_REWRITE_OVERSIZE', 'passthrough'],
    ['TUNNEL_REWRITE_OVERSIZE', 'Refuse'],
    ['TUNNEL_REWRITE_OVERSIZE', ''],
  ])('does not warn about %s=%j', (key, value) => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    withEnv({ ...validEnv, [key]: value }, () => {
      validateConfig();
      expect(warnSpy.mock.calls.some((args) => String(args[0]).includes(key))).toBe(false);
    });
    warnSpy.mockRestore();
  });

  it('declares the rewrite size bound settings in the schema', () => {
    expect(ENV_SCHEMA_KEYS).toEqual(expect.arrayContaining(['TUNNEL_REWRITE_MAX_BYTES', 'TUNNEL_REWRITE_OVERSIZE']));
  });

  // #8313 W4: the ticket import worker's knobs.
  it.each([
    ['TICKET_IMPORT_SLICE_MS', '5min'],
    ['TICKET_IMPORT_LEASE_MS', '-1'],
    ['TICKET_IMPORT_MAX_TICKET_BYTES', '256MiB'],
    ['TICKET_IMPORT_MAX_TICKET_ARTICLES', '10k'],
    ['TICKET_IMPORT_MAX_TICKET_READ_BYTES', '256MiB'],
  ])('warns at boot when %s=%j is not a plain positive integer', (key, value) => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    withEnv({ ...validEnv, [key]: value }, () => {
      validateConfig();
      expect(warnSpy.mock.calls.filter((args) => String(args[0]).includes(key))).toHaveLength(1);
    });
    warnSpy.mockRestore();
  });

  it('warns when the import lease cap is not below the worker concurrency, and not otherwise', () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    withEnv({ ...validEnv, TICKET_IMPORT_WORKER_CONCURRENCY: '3', TICKET_IMPORT_GLOBAL_CONCURRENCY: '3' }, () => {
      validateConfig();
      const lines = warnSpy.mock.calls.map((args) => String(args[0])).filter((line) => line.includes('TICKET_IMPORT_GLOBAL_CONCURRENCY'));
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain('2 applies');
    });
    warnSpy.mockClear();
    withEnv({ ...validEnv, TICKET_IMPORT_WORKER_CONCURRENCY: '4', TICKET_IMPORT_GLOBAL_CONCURRENCY: '3' }, () => {
      validateConfig();
      expect(warnSpy.mock.calls.some((args) => String(args[0]).includes('TICKET_IMPORT_'))).toBe(false);
    });
    warnSpy.mockRestore();
  });

  it('rejects short AGENT_ENROLLMENT_SECRET in production when configured', () => {
    withEnv({
      ...validEnv,
      NODE_ENV: 'production',
      CORS_ALLOWED_ORIGINS: 'https://app.breeze.io',
      TRUST_PROXY_HEADERS: 'true',
      AGENT_ENROLLMENT_SECRET: 'too-short',
    }, () => {
      expect(() => validateConfig()).toThrow('AGENT_ENROLLMENT_SECRET');
    });
  });

  it('rejects placeholder AGENT_ENROLLMENT_SECRET in production when configured', () => {
    withEnv({
      ...validEnv,
      NODE_ENV: 'production',
      CORS_ALLOWED_ORIGINS: 'https://app.breeze.io',
      TRUST_PROXY_HEADERS: 'true',
      AGENT_ENROLLMENT_SECRET: 'your-enrollment-secret-change-in-production',
    }, () => {
      expect(() => validateConfig()).toThrow('AGENT_ENROLLMENT_SECRET');
    });
  });

  it('rejects missing AGENT_ENROLLMENT_SECRET in production (fail-loud)', () => {
    withEnv({
      ...validEnv,
      NODE_ENV: 'production',
      CORS_ALLOWED_ORIGINS: 'https://app.breeze.io',
      TRUST_PROXY_HEADERS: 'true',
      AGENT_ENROLLMENT_SECRET: '',
    }, () => {
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      expect(() => validateConfig()).toThrow('AGENT_ENROLLMENT_SECRET');
      warnSpy.mockRestore();
    });
  });

  it('allows missing AGENT_ENROLLMENT_SECRET in development', () => {
    withEnv({
      ...validEnv,
      NODE_ENV: 'development',
      AGENT_ENROLLMENT_SECRET: '',
    }, () => {
      const config = validateConfig();
      expect(config.NODE_ENV).toBe('development');
      // withEnv writes '' (not undefined) into the env. The validator
      // accepts both in dev — assert the validator did not throw.
      expect(config.AGENT_ENROLLMENT_SECRET ?? '').toBe('');
    });
  });

  it('rejects short ENROLLMENT_KEY_PEPPER in production when configured', () => {
    withEnv({
      ...validEnv,
      NODE_ENV: 'production',
      CORS_ALLOWED_ORIGINS: 'https://app.breeze.io',
      TRUST_PROXY_HEADERS: 'true',
      ENROLLMENT_KEY_PEPPER: 'short-pepper',
    }, () => {
      expect(() => validateConfig()).toThrow('ENROLLMENT_KEY_PEPPER');
    });
  });

  it('rejects placeholder ENROLLMENT_KEY_PEPPER in production when configured', () => {
    withEnv({
      ...validEnv,
      NODE_ENV: 'production',
      CORS_ALLOWED_ORIGINS: 'https://app.breeze.io',
      TRUST_PROXY_HEADERS: 'true',
      ENROLLMENT_KEY_PEPPER: 'generate-a-random-hex-string-for-production',
    }, () => {
      expect(() => validateConfig()).toThrow('ENROLLMENT_KEY_PEPPER');
    });
  });

  it('rejects missing ENROLLMENT_KEY_PEPPER in production', () => {
    withEnv({
      ...validEnv,
      NODE_ENV: 'production',
      CORS_ALLOWED_ORIGINS: 'https://app.breeze.io',
      TRUST_PROXY_HEADERS: 'true',
      ENROLLMENT_KEY_PEPPER: '',
    }, () => {
      expect(() => validateConfig()).toThrow('ENROLLMENT_KEY_PEPPER');
    });
  });

  it('rejects missing MFA_RECOVERY_CODE_PEPPER in production', () => {
    withEnv({
      ...validEnv,
      NODE_ENV: 'production',
      CORS_ALLOWED_ORIGINS: 'https://app.breeze.io',
      TRUST_PROXY_HEADERS: 'true',
      MFA_RECOVERY_CODE_PEPPER: '',
    }, () => {
      expect(() => validateConfig()).toThrow('MFA_RECOVERY_CODE_PEPPER');
    });
  });

  it('logs FORCE_HTTPS warning in production', () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    withEnv({
      ...validEnv,
      NODE_ENV: 'production',
      CORS_ALLOWED_ORIGINS: 'https://app.breeze.io',
      TRUST_PROXY_HEADERS: 'true',
    }, () => {
      validateConfig();
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining('FORCE_HTTPS')
      );
    });
    warnSpy.mockRestore();
  });

  it('warns when proxy trust is on but TRUST_CF_CONNECTING_IP is off in production (SR2-16)', () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    withEnv({
      ...validEnv,
      NODE_ENV: 'production',
      CORS_ALLOWED_ORIGINS: 'https://app.breeze.io',
      TRUST_PROXY_HEADERS: 'true',
    }, () => {
      validateConfig();
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining('TRUST_CF_CONNECTING_IP')
      );
    });
    warnSpy.mockRestore();
  });

  it('does not warn about TRUST_CF_CONNECTING_IP when it is enabled', () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    withEnv({
      ...validEnv,
      NODE_ENV: 'production',
      CORS_ALLOWED_ORIGINS: 'https://app.breeze.io',
      TRUST_PROXY_HEADERS: 'true',
      TRUST_CF_CONNECTING_IP: 'true',
    }, () => {
      validateConfig();
      const cfWarnings = warnSpy.mock.calls
        .flat()
        .filter((m) => typeof m === 'string' && m.includes('TRUST_CF_CONNECTING_IP'));
      expect(cfWarnings).toHaveLength(0);
    });
    warnSpy.mockRestore();
  });

  it('accepts optional Stripe env vars (API-key model — no Connect OAuth)', () => {
    withEnv({
      ...validEnv,
      STRIPE_SECRET_KEY: 'sk_test_x',
      STRIPE_WEBHOOK_SECRET: 'whsec_test_x',
    }, () => {
      const config = validateConfig();
      expect(config.STRIPE_SECRET_KEY).toBe('sk_test_x');
      expect(config.STRIPE_WEBHOOK_SECRET).toBe('whsec_test_x');
    });
  });

  it('boots without any Stripe env (feature dormant)', () => {
    withEnv(validEnv, () => {
      expect(() => validateConfig()).not.toThrow();
    });
  });

  it('includes formatted error banner on failure', () => {
    withEnv({ ...validEnv, DATABASE_URL: '' }, () => {
      try {
        validateConfig();
        expect.fail('should have thrown');
      } catch (err: any) {
        expect(err.message).toContain('CONFIGURATION VALIDATION FAILED');
        expect(err.message).toContain('Hint:');
      }
    });
  });

  // W06 (#7604, D6): the env path bootstraps per-partner rows for EVERY
  // partner, so it is self-host only — affirmatively declared, fail closed.
  const openAiCompatibleEnv = {
    ...validEnv,
    IS_HOSTED: 'false',
    MCP_LLM_PROVIDER: 'openai-compatible',
    MCP_LLM_BASE_URL: 'http://10.0.0.5:8000/v1',
    MCP_LLM_MODEL: 'test-model',
    MCP_LLM_API_KEY: 'sk-test-key',
  };

  it('refuses MCP_LLM_PROVIDER=openai-compatible on hosted, pointing at the per-partner connection', () => {
    withEnv({ ...openAiCompatibleEnv, IS_HOSTED: 'true' }, () => {
      expect(() => validateConfig()).toThrow(/MCP_LLM_PROVIDER=openai-compatible is for self-hosted Breeze/);
      expect(() => validateConfig()).toThrow(/Partner Settings → AI Providers & Models/);
    });
  });

  it('refuses MCP_LLM_PROVIDER=openai-compatible when IS_HOSTED is unset or unrecognised (fail closed)', () => {
    for (const IS_HOSTED of ['', 'maybe']) {
      withEnv({ ...openAiCompatibleEnv, IS_HOSTED }, () => {
        expect(() => validateConfig()).toThrow(/MCP_LLM_PROVIDER=openai-compatible is for self-hosted Breeze/);
      });
    }
  });

  it('accepts a keyless openai-compatible endpoint (local model server)', () => {
    const { MCP_LLM_API_KEY: _, ...rest } = openAiCompatibleEnv;
    withEnv(rest as Record<string, string>, () => {
      const config = validateConfig();
      expect(config.MCP_LLM_PROVIDER).toBe('openai-compatible');
    });
    withEnv({ ...openAiCompatibleEnv, MCP_LLM_API_KEY: '' }, () => {
      expect(validateConfig().MCP_LLM_PROVIDER).toBe('openai-compatible');
    });
  });

  it('refuses an MCP_LLM_API_KEY shorter than 8 characters without echoing it', () => {
    withEnv({ ...openAiCompatibleEnv, MCP_LLM_API_KEY: 'sk-Q7z' }, () => {
      let message = '';
      try {
        validateConfig();
      } catch (err) {
        message = (err as Error).message;
      }
      expect(message).toContain('MCP_LLM_API_KEY');
      expect(message).toContain('at least 8 characters');
      expect(message).not.toContain('sk-Q7z');
    });
  });

  it('requires MCP_LLM_MODEL when MCP_LLM_PROVIDER is openai-compatible', () => {
    const { MCP_LLM_MODEL: _, ...rest } = openAiCompatibleEnv;
    withEnv(rest as Record<string, string>, () => {
      expect(() => validateConfig()).toThrow('MCP_LLM_MODEL');
    });
  });

  it('requires non-empty MCP_LLM_MODEL when MCP_LLM_PROVIDER is openai-compatible', () => {
    withEnv({ ...openAiCompatibleEnv, MCP_LLM_MODEL: '   ' }, () => {
      expect(() => validateConfig()).toThrow('MCP_LLM_MODEL');
    });
  });

  it('requires MCP_LLM_BASE_URL when MCP_LLM_PROVIDER is openai-compatible', () => {
    const { MCP_LLM_BASE_URL: _, ...rest } = openAiCompatibleEnv;
    withEnv(rest as Record<string, string>, () => {
      expect(() => validateConfig()).toThrow('MCP_LLM_BASE_URL');
    });
  });

  it('accepts openai-compatible when base URL, model, and API key are set', () => {
    withEnv(openAiCompatibleEnv, () => {
      const config = validateConfig();
      expect(config.MCP_LLM_PROVIDER).toBe('openai-compatible');
      expect(config.MCP_LLM_MODEL).toBe('test-model');
      expect(config.MCP_LLM_API_KEY).toBe('sk-test-key');
    });
  });

  // ---- Security remediation Wave 5, Task 6 — agent certificate/device
  // binding mode --------------------------------------------------------
  describe('AGENT_MTLS_BINDING_MODE', () => {
    it('defaults to off when unset', () => {
      withEnv(validEnv, () => {
        const config = validateConfig();
        expect(config.AGENT_MTLS_BINDING_MODE).toBe('off');
      });
    });

    it('accepts audit', () => {
      withEnv({ ...validEnv, AGENT_MTLS_BINDING_MODE: 'audit' }, () => {
        const config = validateConfig();
        expect(config.AGENT_MTLS_BINDING_MODE).toBe('audit');
      });
    });

    it('accepts enforce', () => {
      withEnv({ ...validEnv, AGENT_MTLS_BINDING_MODE: 'enforce' }, () => {
        const config = validateConfig();
        expect(config.AGENT_MTLS_BINDING_MODE).toBe('enforce');
      });
    });

    it('boot-refuses an invalid value instead of silently falling back', () => {
      withEnv({ ...validEnv, AGENT_MTLS_BINDING_MODE: 'bogus' }, () => {
        expect(() => validateConfig()).toThrow('AGENT_MTLS_BINDING_MODE');
      });
    });

    it('an absent value keeps production booting (default stays off)', () => {
      withEnv({ ...validEnv, NODE_ENV: 'production', CORS_ALLOWED_ORIGINS: 'https://app.breeze.io', TRUST_PROXY_HEADERS: 'false' }, () => {
        const config = validateConfig();
        expect(config.AGENT_MTLS_BINDING_MODE).toBe('off');
      });
    });
  });

  // ---- Security remediation Wave 6, Task 9 — agent manifest-signing-key-ID
  // compatibility control. Explicit boolean: only 'true'/'false' are valid,
  // default 'false'. This is one of the two variables Task 9 owns. Declaring it
  // in envSchema is now sufficient to validate it — validateConfig() derives its
  // parse input from the schema (#2896). It used to also require a matching
  // entry in a hand-maintained pick list, and a missing entry meant the value
  // silently never reached the parser.
  describe('AGENT_REQUIRE_MANIFEST_SIGNING_KEY_ID', () => {
    it('defaults to false when unset', () => {
      withEnv(validEnv, () => {
        const config = validateConfig();
        expect(config.AGENT_REQUIRE_MANIFEST_SIGNING_KEY_ID).toBe('false');
      });
    });

    it('accepts an explicit false', () => {
      withEnv({ ...validEnv, AGENT_REQUIRE_MANIFEST_SIGNING_KEY_ID: 'false' }, () => {
        const config = validateConfig();
        expect(config.AGENT_REQUIRE_MANIFEST_SIGNING_KEY_ID).toBe('false');
      });
    });

    it('accepts an explicit true', () => {
      withEnv({ ...validEnv, AGENT_REQUIRE_MANIFEST_SIGNING_KEY_ID: 'true' }, () => {
        const config = validateConfig();
        expect(config.AGENT_REQUIRE_MANIFEST_SIGNING_KEY_ID).toBe('true');
      });
    });

    // Also guards the exact bug class named in the task: a value that never
    // reaches the parser is undefined at parse time, so the schema default
    // silently wins and an invalid value is accepted at boot instead of
    // refusing to start. A bare `.toThrow()` regression-guard variant of this
    // test would add nothing beyond the message assertion below, since a thrown
    // error already proves the value reached the parser — so only one test.
    it('boot-refuses an invalid value instead of silently falling back to false', () => {
      withEnv({ ...validEnv, AGENT_REQUIRE_MANIFEST_SIGNING_KEY_ID: 'yes' }, () => {
        expect(() => validateConfig()).toThrow('AGENT_REQUIRE_MANIFEST_SIGNING_KEY_ID');
      });
    });

    it('an absent value keeps production booting (default stays false)', () => {
      withEnv({ ...validEnv, NODE_ENV: 'production', CORS_ALLOWED_ORIGINS: 'https://app.breeze.io', TRUST_PROXY_HEADERS: 'false' }, () => {
        const config = validateConfig();
        expect(config.AGENT_REQUIRE_MANIFEST_SIGNING_KEY_ID).toBe('false');
      });
    });
  });

  // ---- #8616 heartbeat retain-state kill switch. Default on; 'false' makes
  // the heartbeat answer every agent with the legacy payload.
  describe('HEARTBEAT_RETAIN_STATE_ENABLED', () => {
    it('defaults to true when unset', () => {
      withEnv(validEnv, () => {
        expect(validateConfig().HEARTBEAT_RETAIN_STATE_ENABLED).toBe('true');
      });
    });

    it('accepts an explicit false', () => {
      withEnv({ ...validEnv, HEARTBEAT_RETAIN_STATE_ENABLED: 'false' }, () => {
        expect(validateConfig().HEARTBEAT_RETAIN_STATE_ENABLED).toBe('false');
      });
    });

    it('boot-refuses an invalid value instead of silently staying on', () => {
      withEnv({ ...validEnv, HEARTBEAT_RETAIN_STATE_ENABLED: 'off' }, () => {
        expect(() => validateConfig()).toThrow('HEARTBEAT_RETAIN_STATE_ENABLED');
      });
    });
  });

  // ---- Security remediation Wave 6, Task 9 (approved deviation D1) —
  // managed-software destination policy mode. compat is the default and the
  // safe state (Task 5 always fails closed on a private destination for a
  // capability-0 device); enforce is the fleet-upgraded end state.
  describe('MANAGED_SOFTWARE_POLICY_MODE', () => {
    it('defaults to compat when unset', () => {
      withEnv(validEnv, () => {
        const config = validateConfig();
        expect(config.MANAGED_SOFTWARE_POLICY_MODE).toBe('compat');
      });
    });

    it('accepts an explicit compat', () => {
      withEnv({ ...validEnv, MANAGED_SOFTWARE_POLICY_MODE: 'compat' }, () => {
        const config = validateConfig();
        expect(config.MANAGED_SOFTWARE_POLICY_MODE).toBe('compat');
      });
    });

    it('accepts enforce', () => {
      withEnv({ ...validEnv, MANAGED_SOFTWARE_POLICY_MODE: 'enforce' }, () => {
        const config = validateConfig();
        expect(config.MANAGED_SOFTWARE_POLICY_MODE).toBe('enforce');
      });
    });

    // Also guards the same drift bug class as
    // AGENT_REQUIRE_MANIFEST_SIGNING_KEY_ID above (see that describe block's
    // comment): a value that stops reaching the parser boots silently on the
    // schema default instead of refusing. A bare `.toThrow()` regression-guard
    // variant would add nothing over the message assertion below, so only one
    // test.
    it('boot-refuses an invalid value instead of silently falling back to compat', () => {
      withEnv({ ...validEnv, MANAGED_SOFTWARE_POLICY_MODE: 'strict' }, () => {
        expect(() => validateConfig()).toThrow('MANAGED_SOFTWARE_POLICY_MODE');
      });
    });

    it('an absent value keeps production booting (default stays compat)', () => {
      withEnv({ ...validEnv, NODE_ENV: 'production', CORS_ALLOWED_ORIGINS: 'https://app.breeze.io', TRUST_PROXY_HEADERS: 'false' }, () => {
        const config = validateConfig();
        expect(config.MANAGED_SOFTWARE_POLICY_MODE).toBe('compat');
      });
    });
  });

  // ---- Security remediation Wave 5, Task 8 (TRANSPORT-001) — canonical
  // PUBLIC_API_URL form, required only when FORCE_HTTPS=true --------------
  describe('PUBLIC_API_URL canonical form (gated on FORCE_HTTPS)', () => {
    it('is not required when FORCE_HTTPS is unset — does not retroactively boot-refuse existing deployments', () => {
      withEnv(validEnv, () => {
        expect(() => validateConfig()).not.toThrow();
      });
    });

    it('is not required when FORCE_HTTPS is explicitly false', () => {
      withEnv({ ...validEnv, FORCE_HTTPS: 'false' }, () => {
        expect(() => validateConfig()).not.toThrow();
      });
    });

    it('boot-refuses when FORCE_HTTPS=true and PUBLIC_API_URL is missing', () => {
      withEnv({ ...validEnv, FORCE_HTTPS: 'true' }, () => {
        expect(() => validateConfig()).toThrow('PUBLIC_API_URL');
      });
    });

    it('boot-refuses when FORCE_HTTPS=1 and PUBLIC_API_URL is missing (accepts the "1" truthy form too)', () => {
      withEnv({ ...validEnv, FORCE_HTTPS: '1' }, () => {
        expect(() => validateConfig()).toThrow('PUBLIC_API_URL');
      });
    });

    it('boot-refuses a non-https PUBLIC_API_URL when FORCE_HTTPS=true', () => {
      withEnv({ ...validEnv, FORCE_HTTPS: 'true', PUBLIC_API_URL: 'http://api.example.com' }, () => {
        expect(() => validateConfig()).toThrow('PUBLIC_API_URL');
      });
    });

    it('boot-refuses a PUBLIC_API_URL with embedded userinfo when FORCE_HTTPS=true', () => {
      withEnv({ ...validEnv, FORCE_HTTPS: 'true', PUBLIC_API_URL: 'https://user:pass@api.example.com' }, () => {
        expect(() => validateConfig()).toThrow('PUBLIC_API_URL');
      });
    });

    it('boot-refuses a PUBLIC_API_URL with a query string when FORCE_HTTPS=true', () => {
      withEnv({ ...validEnv, FORCE_HTTPS: 'true', PUBLIC_API_URL: 'https://api.example.com?x=1' }, () => {
        expect(() => validateConfig()).toThrow('PUBLIC_API_URL');
      });
    });

    it('boot-refuses a PUBLIC_API_URL with a fragment when FORCE_HTTPS=true', () => {
      withEnv({ ...validEnv, FORCE_HTTPS: 'true', PUBLIC_API_URL: 'https://api.example.com#section' }, () => {
        expect(() => validateConfig()).toThrow('PUBLIC_API_URL');
      });
    });

    it('boot-refuses a malformed PUBLIC_API_URL when FORCE_HTTPS=true', () => {
      withEnv({ ...validEnv, FORCE_HTTPS: 'true', PUBLIC_API_URL: 'not a url' }, () => {
        expect(() => validateConfig()).toThrow('PUBLIC_API_URL');
      });
    });

    it('accepts a canonical https PUBLIC_API_URL when FORCE_HTTPS=true', () => {
      withEnv({
        ...validEnv,
        NODE_ENV: 'production',
        CORS_ALLOWED_ORIGINS: 'https://app.breeze.io',
        TRUST_PROXY_HEADERS: 'true',
        FORCE_HTTPS: 'true',
        PUBLIC_API_URL: 'https://api.breeze.example.com',
      }, () => {
        const config = validateConfig();
        expect(config.PUBLIC_API_URL).toBe('https://api.breeze.example.com');
      });
    });

    it('accepts a canonical https PUBLIC_API_URL with a non-default port when FORCE_HTTPS=true', () => {
      withEnv({ ...validEnv, FORCE_HTTPS: 'true', PUBLIC_API_URL: 'https://api.example.com:8443' }, () => {
        const config = validateConfig();
        expect(config.PUBLIC_API_URL).toBe('https://api.example.com:8443');
      });
    });
  });

  // ---- OAuth DCR (Dynamic Client Registration) hardening (Task 21) -------
  // When DCR is on in production it must declare an anti-spam posture: EITHER
  // gate registration behind an initial-access-token (OAUTH_DCR_REQUIRE_IAT)
  // OR deliberately allow anonymous DCR (OAUTH_DCR_ALLOW_ANONYMOUS — required
  // for public MCP clients like Claude, which cannot supply an IAT). Boot must
  // refuse only when DCR is enabled with neither posture chosen.
  describe('OAuth DCR config validation', () => {
    it('refuses boot in production when OAUTH_DCR_ENABLED=true with neither IAT nor anonymous posture', () => {
      withEnv({
        ...validEnv,
        NODE_ENV: 'production',
        CORS_ALLOWED_ORIGINS: 'https://app.breeze.io',
        TRUST_PROXY_HEADERS: 'true',
        OAUTH_DCR_ENABLED: 'true',
        OAUTH_DCR_REQUIRE_IAT: '',
        OAUTH_DCR_ALLOW_ANONYMOUS: '',
      }, () => {
        expect(() => validateConfig()).toThrow(/OAUTH_DCR_REQUIRE_IAT|OAUTH_DCR_ALLOW_ANONYMOUS/i);
      });
    });

    it('boots in production when OAUTH_DCR_ENABLED=true and OAUTH_DCR_ALLOW_ANONYMOUS=true (public MCP posture)', () => {
      withEnv({
        ...validEnv,
        NODE_ENV: 'production',
        CORS_ALLOWED_ORIGINS: 'https://app.breeze.io',
        TRUST_PROXY_HEADERS: 'true',
        OAUTH_DCR_ENABLED: 'true',
        OAUTH_DCR_REQUIRE_IAT: '',
        OAUTH_DCR_ALLOW_ANONYMOUS: 'true',
      }, () => {
        expect(() => validateConfig()).not.toThrow();
      });
    });

    // Security invariant: the posture flags are an explicit truthy-allowlist,
    // NOT a mere presence/non-empty check. A non-empty-but-falsy value must
    // still count as "no posture chosen" and boot-refuse — otherwise a
    // `OAUTH_DCR_ALLOW_ANONYMOUS=false` deploy would silently open an ungated
    // POST /oauth/reg, the exact misconfig this gate exists to prevent.
    it.each(['false', '0', 'no', 'off', 'disabled'])(
      'refuses boot in production when OAUTH_DCR_ALLOW_ANONYMOUS=%s (falsy) and no IAT',
      (falsyValue) => {
        withEnv({
          ...validEnv,
          NODE_ENV: 'production',
          CORS_ALLOWED_ORIGINS: 'https://app.breeze.io',
          TRUST_PROXY_HEADERS: 'true',
          OAUTH_DCR_ENABLED: 'true',
          OAUTH_DCR_REQUIRE_IAT: '',
          OAUTH_DCR_ALLOW_ANONYMOUS: falsyValue,
        }, () => {
          expect(() => validateConfig()).toThrow(/OAUTH_DCR_REQUIRE_IAT|OAUTH_DCR_ALLOW_ANONYMOUS/i);
        });
      },
    );

    // Availability: the truthy aliases accepted for the sibling flags must
    // also boot the public-MCP posture, so an operator setting `=1`/`yes`/`on`
    // doesn't hit a surprise boot-refuse on the exact config this feature ships.
    it.each(['1', 'yes', 'on'])(
      'boots in production when OAUTH_DCR_ALLOW_ANONYMOUS=%s (truthy alias)',
      (truthyValue) => {
        withEnv({
          ...validEnv,
          NODE_ENV: 'production',
          CORS_ALLOWED_ORIGINS: 'https://app.breeze.io',
          TRUST_PROXY_HEADERS: 'true',
          OAUTH_DCR_ENABLED: 'true',
          OAUTH_DCR_REQUIRE_IAT: '',
          OAUTH_DCR_ALLOW_ANONYMOUS: truthyValue,
        }, () => {
          expect(() => validateConfig()).not.toThrow();
        });
      },
    );

    it('boots in production when BOTH OAUTH_DCR_REQUIRE_IAT and OAUTH_DCR_ALLOW_ANONYMOUS are true (IAT wins at provider)', () => {
      withEnv({
        ...validEnv,
        NODE_ENV: 'production',
        CORS_ALLOWED_ORIGINS: 'https://app.breeze.io',
        TRUST_PROXY_HEADERS: 'true',
        OAUTH_DCR_ENABLED: 'true',
        OAUTH_DCR_REQUIRE_IAT: 'true',
        OAUTH_DCR_ALLOW_ANONYMOUS: 'true',
      }, () => {
        expect(() => validateConfig()).not.toThrow();
      });
    });

    it('boots in production when OAUTH_DCR_ENABLED=true and OAUTH_DCR_REQUIRE_IAT=true', () => {
      withEnv({
        ...validEnv,
        NODE_ENV: 'production',
        CORS_ALLOWED_ORIGINS: 'https://app.breeze.io',
        TRUST_PROXY_HEADERS: 'true',
        OAUTH_DCR_ENABLED: 'true',
        OAUTH_DCR_REQUIRE_IAT: 'true',
      }, () => {
        expect(() => validateConfig()).not.toThrow();
      });
    });

    it('boots in production when OAUTH_DCR_ENABLED is unset (default false)', () => {
      withEnv({
        ...validEnv,
        NODE_ENV: 'production',
        CORS_ALLOWED_ORIGINS: 'https://app.breeze.io',
        TRUST_PROXY_HEADERS: 'true',
        OAUTH_DCR_ENABLED: '',
        OAUTH_DCR_REQUIRE_IAT: '',
      }, () => {
        expect(() => validateConfig()).not.toThrow();
      });
    });

    it('boots in production when OAUTH_DCR_ENABLED=false (IAT not required)', () => {
      withEnv({
        ...validEnv,
        NODE_ENV: 'production',
        CORS_ALLOWED_ORIGINS: 'https://app.breeze.io',
        TRUST_PROXY_HEADERS: 'true',
        OAUTH_DCR_ENABLED: 'false',
        OAUTH_DCR_REQUIRE_IAT: '',
      }, () => {
        expect(() => validateConfig()).not.toThrow();
      });
    });

    it('boots in development with OAUTH_DCR_ENABLED=true and no IAT (dev exception)', () => {
      withEnv({
        ...validEnv,
        NODE_ENV: 'development',
        OAUTH_DCR_ENABLED: 'true',
        OAUTH_DCR_REQUIRE_IAT: '',
      }, () => {
        expect(() => validateConfig()).not.toThrow();
      });
    });
  });

  // ---- Wave 3 live-authorization rollout controls -------------------------
  // OAUTH_AUTH_EPOCH_ENFORCE_AFTER and EVENT_PERMISSION_EPOCH_MODE decide how
  // long pre-Wave-3 OAuth tokens and version-one event tickets keep working.
  // Both refusals live here rather than in config/env.ts: env.ts is imported
  // by this validator, by jobs, by seeds and by scripts, so a module-scope
  // throw there would preempt this aggregated report and take down unrelated
  // processes that never touch OAuth or event sockets.
  describe('live authorization rollout config', () => {
    const prodEnv = {
      ...validEnv,
      NODE_ENV: 'production',
      CORS_ALLOWED_ORIGINS: 'https://app.breeze.io',
      TRUST_PROXY_HEADERS: 'true',
    };

    it('refuses boot in production when EVENT_PERMISSION_EPOCH_MODE is missing', () => {
      withEnv({ ...prodEnv, EVENT_PERMISSION_EPOCH_MODE: '' }, () => {
        expect(() => validateConfig()).toThrow(/EVENT_PERMISSION_EPOCH_MODE/i);
      });
    });

    it.each(['compat', 'enforce'])(
      'boots in production with EVENT_PERMISSION_EPOCH_MODE=%s',
      (mode) => {
        withEnv({ ...prodEnv, EVENT_PERMISSION_EPOCH_MODE: mode }, () => {
          expect(() => validateConfig()).not.toThrow();
        });
      },
    );

    // Shape is enforced in EVERY environment — an unrecognized mode would
    // otherwise fall back to the closed value at import and silently change
    // ticket acceptance.
    it.each(['development', 'production'])(
      'refuses boot in %s when EVENT_PERMISSION_EPOCH_MODE is not compat or enforce',
      (nodeEnv) => {
        withEnv({ ...prodEnv, NODE_ENV: nodeEnv, EVENT_PERMISSION_EPOCH_MODE: 'strict' }, () => {
          expect(() => validateConfig()).toThrow(/EVENT_PERMISSION_EPOCH_MODE must be compat or enforce/i);
        });
      },
    );

    it('refuses boot in production when MCP_OAUTH_ENABLED=true and OAUTH_AUTH_EPOCH_ENFORCE_AFTER is missing', () => {
      withEnv({ ...prodEnv, MCP_OAUTH_ENABLED: 'true', OAUTH_AUTH_EPOCH_ENFORCE_AFTER: '' }, () => {
        expect(() => validateConfig()).toThrow(/OAUTH_AUTH_EPOCH_ENFORCE_AFTER/i);
      });
    });

    it('does not require OAUTH_AUTH_EPOCH_ENFORCE_AFTER when OAuth is disabled', () => {
      withEnv({ ...prodEnv, MCP_OAUTH_ENABLED: 'false', OAUTH_AUTH_EPOCH_ENFORCE_AFTER: '' }, () => {
        expect(() => validateConfig()).not.toThrow();
      });
    });

    // A local timestamp would move the compatibility boundary with the host
    // timezone, so an explicit UTC/offset suffix is mandatory everywhere.
    it.each(['development', 'production'])(
      'refuses boot in %s when OAUTH_AUTH_EPOCH_ENFORCE_AFTER has no UTC/offset suffix',
      (nodeEnv) => {
        withEnv({
          ...prodEnv,
          NODE_ENV: nodeEnv,
          OAUTH_AUTH_EPOCH_ENFORCE_AFTER: '2026-08-06T00:30:00',
        }, () => {
          expect(() => validateConfig()).toThrow(/OAUTH_AUTH_EPOCH_ENFORCE_AFTER/i);
        });
      },
    );

    it('accepts an absolute UTC OAUTH_AUTH_EPOCH_ENFORCE_AFTER in production', () => {
      withEnv({
        ...prodEnv,
        MCP_OAUTH_ENABLED: 'true',
        OAUTH_JWKS_PRIVATE_JWK: '{"kty":"oct"}',
        OAUTH_COOKIE_SECRET: 'prod-test-oauth-cookie-secret-32-chars-min-strong-random',
        OAUTH_AUTH_EPOCH_ENFORCE_AFTER: '2026-08-06T00:30:00Z',
      }, () => {
        expect(() => validateConfig()).not.toThrow();
      });
    });
  });

  // ---- TRUST_PROXY_HEADERS / TRUSTED_PROXY_CIDRS hardening (CRIT-1, Task 25) ----
  // When the API runs behind a reverse proxy in production, both
  //   TRUST_PROXY_HEADERS=true AND a non-empty TRUSTED_PROXY_CIDRS
  // are required. Without TRUSTED_PROXY_CIDRS, the proxy-trust path falls
  // back to loopback-only — which means `isTrustedProxySource` rejects the
  // real upstream proxy and `getTrustedClientIp` returns the proxy's own
  // socket address for every request. Per-IP rate limits then collapse onto
  // a single fingerprint and credential stuffing becomes unbounded.
  describe('TRUST_PROXY_HEADERS validation', () => {
    it('refuses to boot in production when TRUST_PROXY_HEADERS is missing', () => {
      withEnv({
        ...validEnv,
        NODE_ENV: 'production',
        CORS_ALLOWED_ORIGINS: 'https://app.breeze.io',
        TRUST_PROXY_HEADERS: '',
      }, () => {
        expect(() => validateConfig()).toThrow(/TRUST_PROXY_HEADERS/i);
      });
    });

    it('refuses to boot when TRUST_PROXY_HEADERS=true but TRUSTED_PROXY_CIDRS is empty', () => {
      withEnv({
        ...validEnv,
        NODE_ENV: 'production',
        CORS_ALLOWED_ORIGINS: 'https://app.breeze.io',
        TRUST_PROXY_HEADERS: 'true',
        TRUSTED_PROXY_CIDRS: '',
      }, () => {
        expect(() => validateConfig()).toThrow(/TRUSTED_PROXY_CIDRS/i);
      });
    });

    it('refuses to boot when TRUST_PROXY_HEADERS=true but TRUSTED_PROXY_CIDRS is whitespace-only', () => {
      withEnv({
        ...validEnv,
        NODE_ENV: 'production',
        CORS_ALLOWED_ORIGINS: 'https://app.breeze.io',
        TRUST_PROXY_HEADERS: 'true',
        TRUSTED_PROXY_CIDRS: '   ',
      }, () => {
        expect(() => validateConfig()).toThrow(/TRUSTED_PROXY_CIDRS/i);
      });
    });

    it.each(['true', '1', 'yes', 'on'])(
      'refuses to boot when TRUST_PROXY_HEADERS=%j but TRUSTED_PROXY_CIDRS is empty',
      (truthy) => {
        withEnv({
          ...validEnv,
          NODE_ENV: 'production',
          CORS_ALLOWED_ORIGINS: 'https://app.breeze.io',
          TRUST_PROXY_HEADERS: truthy,
          TRUSTED_PROXY_CIDRS: '',
        }, () => {
          expect(() => validateConfig()).toThrow(/TRUSTED_PROXY_CIDRS/i);
        });
      },
    );

    it('boots when both TRUST_PROXY_HEADERS=true and TRUSTED_PROXY_CIDRS are set in production', () => {
      withEnv({
        ...validEnv,
        NODE_ENV: 'production',
        CORS_ALLOWED_ORIGINS: 'https://app.breeze.io',
        TRUST_PROXY_HEADERS: 'true',
        TRUSTED_PROXY_CIDRS: '172.30.0.11/32',
      }, () => {
        expect(() => validateConfig()).not.toThrow();
      });
    });

    it('boots when TRUST_PROXY_HEADERS=false (proxy headers explicitly distrusted) regardless of CIDRs', () => {
      withEnv({
        ...validEnv,
        NODE_ENV: 'production',
        CORS_ALLOWED_ORIGINS: 'https://app.breeze.io',
        TRUST_PROXY_HEADERS: 'false',
        TRUSTED_PROXY_CIDRS: '',
      }, () => {
        expect(() => validateConfig()).not.toThrow();
      });
    });

    it('does not require TRUSTED_PROXY_CIDRS in development when TRUST_PROXY_HEADERS is unset', () => {
      withEnv({
        ...validEnv,
        NODE_ENV: 'development',
        TRUST_PROXY_HEADERS: '',
        TRUSTED_PROXY_CIDRS: '',
      }, () => {
        expect(() => validateConfig()).not.toThrow();
      });
    });

    it('does not require TRUSTED_PROXY_CIDRS in development even when TRUST_PROXY_HEADERS=true', () => {
      withEnv({
        ...validEnv,
        NODE_ENV: 'development',
        TRUST_PROXY_HEADERS: 'true',
        TRUSTED_PROXY_CIDRS: '',
      }, () => {
        expect(() => validateConfig()).not.toThrow();
      });
    });
  });

  // ---------------------------------------------------------------------------
  // Task 26 (audit H-3): feature-flagged secrets must be present in production.
  //
  // Several "boot-or-die" secrets are read directly at first feature use and
  // silently 500 the request rather than failing at boot. The validator now
  // enforces them in production whenever the corresponding feature flag (or
  // soft-enable indicator — see below) is set.
  //
  // Important: this codebase does NOT use a uniform `<FEATURE>_ENABLED` flag
  // pattern. The actual indicators are:
  //   - Billing (breeze-billing service-to-service):     BREEZE_BILLING_URL set
  //   - Billing (AI cost tracking via partner service):  BILLING_SERVICE_URL set
  //   - OAuth (MCP DCR + JWT):                           MCP_OAUTH_ENABLED=true
  //   - S3 / object storage:                             S3_BUCKET set
  //   - Email (Resend):                                  EMAIL_PROVIDER=resend
  //                                                       OR (auto + RESEND_API_KEY)
  //   - Cloudflare mTLS:                                 CLOUDFLARE_API_TOKEN set
  //
  // Stripe is NOT present in apps/api (it lives in the separate breeze-billing
  // service). The audit plan listed STRIPE_SECRET_KEY / STRIPE_WEBHOOK_SECRET
  // speculatively; the API-side enforcement here covers BILLING_SERVICE_API_KEY
  // and BREEZE_BILLING_URL's companion secrets instead.
  describe('Feature-flagged production secrets (H-3)', () => {
    const prodBase = {
      ...validEnv,
      NODE_ENV: 'production' as const,
      CORS_ALLOWED_ORIGINS: 'https://app.breeze.io',
      TRUST_PROXY_HEADERS: 'true',
    };

    // --- OAuth (MCP_OAUTH_ENABLED) ------------------------------------------
    it('refuses to boot when MCP_OAUTH_ENABLED=true but OAUTH_JWKS_PRIVATE_JWK is missing', () => {
      withEnv({
        ...prodBase,
        MCP_OAUTH_ENABLED: 'true',
        OAUTH_JWKS_PRIVATE_JWK: '',
        OAUTH_COOKIE_SECRET: 'a-strong-random-cookie-secret-32-chars-min',
      }, () => {
        expect(() => validateConfig()).toThrow(/OAUTH_JWKS_PRIVATE_JWK/);
      });
    });

    it('refuses to boot when MCP_OAUTH_ENABLED=true but OAUTH_COOKIE_SECRET is missing', () => {
      withEnv({
        ...prodBase,
        MCP_OAUTH_ENABLED: 'true',
        OAUTH_JWKS_PRIVATE_JWK: '{"keys":[{"kty":"OKP"}]}',
        OAUTH_COOKIE_SECRET: '',
      }, () => {
        expect(() => validateConfig()).toThrow(/OAUTH_COOKIE_SECRET/);
      });
    });

    it('does not require OAuth secrets when MCP_OAUTH_ENABLED is false', () => {
      withEnv({
        ...prodBase,
        MCP_OAUTH_ENABLED: 'false',
        OAUTH_JWKS_PRIVATE_JWK: '',
        OAUTH_COOKIE_SECRET: '',
      }, () => {
        expect(() => validateConfig()).not.toThrow();
      });
    });

    it('boots when MCP_OAUTH_ENABLED=true and both OAuth secrets are set', () => {
      withEnv({
        ...prodBase,
        MCP_OAUTH_ENABLED: 'true',
        OAUTH_JWKS_PRIVATE_JWK: '{"keys":[{"kty":"OKP"}]}',
        OAUTH_COOKIE_SECRET: 'a-strong-random-cookie-secret-32-chars-min',
        // Wave 3: enabling OAuth in production also requires the absolute
        // auth-epoch compatibility deadline. Asserted on its own in the
        // "live authorization rollout config" suite above.
        OAUTH_AUTH_EPOCH_ENFORCE_AFTER: '2026-08-06T00:30:00Z',
      }, () => {
        expect(() => validateConfig()).not.toThrow();
      });
    });

    // --- Billing (BREEZE_BILLING_URL + BILLING_SERVICE_URL) -----------------
    it('refuses to boot when BREEZE_BILLING_URL is set but BREEZE_BILLING_API_KEY is missing', () => {
      withEnv({
        ...prodBase,
        BREEZE_BILLING_URL: 'https://billing.2breeze.app',
        BREEZE_BILLING_API_KEY: '',
      }, () => {
        expect(() => validateConfig()).toThrow(/BREEZE_BILLING_API_KEY/);
      });
    });

    it('refuses to boot when BILLING_SERVICE_URL is set but BILLING_SERVICE_API_KEY is missing', () => {
      withEnv({
        ...prodBase,
        BILLING_SERVICE_URL: 'https://billing.internal',
        BILLING_SERVICE_API_KEY: '',
      }, () => {
        expect(() => validateConfig()).toThrow(/BILLING_SERVICE_API_KEY/);
      });
    });

    it('does not require billing secrets when billing URLs are unset', () => {
      withEnv({
        ...prodBase,
        BREEZE_BILLING_URL: '',
        BILLING_SERVICE_URL: '',
      }, () => {
        expect(() => validateConfig()).not.toThrow();
      });
    });

    // --- S3 / object storage (S3_BUCKET) ------------------------------------
    it('refuses to boot when S3_BUCKET is set but S3_SECRET_KEY is missing', () => {
      withEnv({
        ...prodBase,
        S3_BUCKET: 'breeze-binaries',
        S3_ACCESS_KEY: 'AKIAEXAMPLE',
        S3_SECRET_KEY: '',
      }, () => {
        expect(() => validateConfig()).toThrow(/S3_SECRET_KEY/);
      });
    });

    it('refuses to boot when S3_BUCKET is set but S3_ACCESS_KEY is missing', () => {
      withEnv({
        ...prodBase,
        S3_BUCKET: 'breeze-binaries',
        S3_ACCESS_KEY: '',
        S3_SECRET_KEY: 'shhh',
      }, () => {
        expect(() => validateConfig()).toThrow(/S3_ACCESS_KEY/);
      });
    });

    it('does not require S3 credentials when S3_BUCKET is unset', () => {
      withEnv({
        ...prodBase,
        S3_BUCKET: '',
        S3_ACCESS_KEY: '',
        S3_SECRET_KEY: '',
      }, () => {
        expect(() => validateConfig()).not.toThrow();
      });
    });

    // --- Email (EMAIL_PROVIDER=resend) --------------------------------------
    it('refuses to boot when EMAIL_PROVIDER=resend but RESEND_API_KEY is missing', () => {
      withEnv({
        ...prodBase,
        EMAIL_PROVIDER: 'resend',
        RESEND_API_KEY: '',
      }, () => {
        expect(() => validateConfig()).toThrow(/RESEND_API_KEY/);
      });
    });

    it('refuses to boot when EMAIL_PROVIDER=smtp but SMTP_HOST is missing', () => {
      withEnv({
        ...prodBase,
        EMAIL_PROVIDER: 'smtp',
        SMTP_HOST: '',
      }, () => {
        expect(() => validateConfig()).toThrow(/SMTP_HOST/);
      });
    });

    it('refuses to boot when EMAIL_PROVIDER=mailgun but MAILGUN_API_KEY is missing', () => {
      withEnv({
        ...prodBase,
        EMAIL_PROVIDER: 'mailgun',
        MAILGUN_API_KEY: '',
        MAILGUN_DOMAIN: 'mg.example.com',
      }, () => {
        expect(() => validateConfig()).toThrow(/MAILGUN_API_KEY/);
      });
    });

    it('does not require Resend key when EMAIL_PROVIDER is unset/auto', () => {
      withEnv({
        ...prodBase,
        EMAIL_PROVIDER: '',
        RESEND_API_KEY: '',
      }, () => {
        expect(() => validateConfig()).not.toThrow();
      });
    });

    it('boots when EMAIL_PROVIDER=resend and RESEND_API_KEY is set', () => {
      withEnv({
        ...prodBase,
        EMAIL_PROVIDER: 'resend',
        RESEND_API_KEY: 're_test_strong_key_value',
      }, () => {
        expect(() => validateConfig()).not.toThrow();
      });
    });

    // --- Partner sending domains (EMAIL_DOMAINS_*) ---------------------------
    // Deployment-mode matrix, spec §14. The load-bearing property is the FIRST
    // case: an upgrade with none of these set must boot unchanged.
    it('boots with every EMAIL_DOMAINS_* variable unset (upgrade is a no-op)', () => {
      withEnv({ ...prodBase }, () => {
        expect(() => validateConfig()).not.toThrow();
      });
    });

    it('boots with the auto-suspension thresholds unset (upgrade is a no-op)', () => {
      withEnv({ ...prodBase }, () => {
        expect(() => validateConfig()).not.toThrow();
      });
    });

    it('never requires an auto-suspension threshold, even with the provider set', () => {
      withEnv({
        ...prodBase,
        EMAIL_DOMAINS_PROVIDER: 'resend',
        EMAIL_DOMAINS_RESEND_API_KEY: 're_partner_lane',
      }, () => {
        expect(() => validateConfig()).not.toThrow();
      });
    });

    it('boots with EMAIL_DOMAINS_PROVIDER empty — compose maps optional vars as ${VAR:-}', () => {
      withEnv({ ...prodBase, EMAIL_DOMAINS_PROVIDER: '' }, () => {
        expect(() => validateConfig()).not.toThrow();
      });
    });

    it('refuses an unrecognised EMAIL_DOMAINS_PROVIDER value', () => {
      withEnv({ ...prodBase, EMAIL_DOMAINS_PROVIDER: 'mailgun' }, () => {
        expect(() => validateConfig()).toThrow(/EMAIL_DOMAINS_PROVIDER/);
      });
    });

    it('refuses EMAIL_DOMAINS_PROVIDER=resend without EMAIL_DOMAINS_RESEND_API_KEY', () => {
      withEnv({ ...prodBase, EMAIL_DOMAINS_PROVIDER: 'resend', EMAIL_DOMAINS_RESEND_API_KEY: '' }, () => {
        expect(() => validateConfig()).toThrow(/EMAIL_DOMAINS_RESEND_API_KEY/);
      });
    });

    it('accepts EMAIL_DOMAINS_PROVIDER=resend with its own key', () => {
      withEnv({
        ...prodBase,
        EMAIL_DOMAINS_PROVIDER: 'resend',
        RESEND_API_KEY: 're_platform',
        EMAIL_DOMAINS_RESEND_API_KEY: 're_partner_lane',
      }, () => {
        expect(() => validateConfig()).not.toThrow();
      });
    });

    it('refuses EMAIL_DOMAINS_PROVIDER=fake in production', () => {
      withEnv({ ...prodBase, EMAIL_DOMAINS_PROVIDER: 'fake' }, () => {
        expect(() => validateConfig()).toThrow(/EMAIL_DOMAINS_PROVIDER/);
      });
    });

    it('accepts EMAIL_DOMAINS_PROVIDER=fake outside production', () => {
      withEnv({ ...validEnv, NODE_ENV: 'development', EMAIL_DOMAINS_PROVIDER: 'fake' }, () => {
        expect(() => validateConfig()).not.toThrow();
      });
    });

    it('refuses EMAIL_DOMAINS_PROVIDER=static when IS_HOSTED=true', () => {
      withEnv({ ...prodBase, IS_HOSTED: 'true', EMAIL_DOMAINS_PROVIDER: 'static' }, () => {
        expect(() => validateConfig()).toThrow(/EMAIL_DOMAINS_PROVIDER/);
      });
    });

    it('accepts EMAIL_DOMAINS_PROVIDER=static when self-hosted', () => {
      withEnv({
        ...prodBase,
        IS_HOSTED: 'false',
        EMAIL_DOMAINS_PROVIDER: 'static',
        EMAIL_DOMAINS_STATIC_ALLOWED: 'acme.com,other.com:other-slug',
      }, () => {
        expect(() => validateConfig()).not.toThrow();
      });
    });

    it('refuses an EMAIL_DOMAINS_RESEND_API_KEY identical to RESEND_API_KEY when hosted', () => {
      withEnv({
        ...prodBase,
        IS_HOSTED: 'true',
        EMAIL_DOMAINS_PROVIDER: 'resend',
        RESEND_API_KEY: 're_same',
        EMAIL_DOMAINS_RESEND_API_KEY: 're_same',
      }, () => {
        expect(() => validateConfig()).toThrow(/EMAIL_DOMAINS_RESEND_API_KEY/);
      });
    });

    it('accepts identical keys when self-hosted, and says so once', () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const info = vi.spyOn(console, 'info').mockImplementation(() => {});
      withEnv({
        ...prodBase,
        IS_HOSTED: 'false',
        EMAIL_DOMAINS_PROVIDER: 'resend',
        RESEND_API_KEY: 're_same',
        EMAIL_DOMAINS_RESEND_API_KEY: 're_same',
      }, () => {
        expect(() => validateConfig()).not.toThrow();
        const lines = [...warn.mock.calls, ...info.mock.calls].map((c) => String(c[0]));
        expect(lines.filter((l) => l.includes('EMAIL_DOMAINS_RESEND_API_KEY'))).toHaveLength(1);
      });
      warn.mockRestore();
      info.mockRestore();
    });

    it.each(['us-east-1', 'eu-west-1', 'sa-east-1', 'ap-northeast-1'])(
      'accepts EMAIL_DOMAINS_REGION=%s with the resend provider',
      (region) => {
        withEnv({
          ...prodBase,
          EMAIL_DOMAINS_PROVIDER: 'resend',
          EMAIL_DOMAINS_RESEND_API_KEY: 're_partner_lane',
          EMAIL_DOMAINS_REGION: region,
        }, () => {
          expect(() => validateConfig()).not.toThrow();
        });
      },
    );

    it('refuses an EMAIL_DOMAINS_REGION Resend does not have — the adapter would throw on first create', () => {
      withEnv({
        ...prodBase,
        EMAIL_DOMAINS_PROVIDER: 'resend',
        EMAIL_DOMAINS_RESEND_API_KEY: 're_partner_lane',
        EMAIL_DOMAINS_REGION: 'mars-1',
      }, () => {
        expect(() => validateConfig()).toThrow(/EMAIL_DOMAINS_REGION/);
      });
    });

    it('treats an empty EMAIL_DOMAINS_REGION as "use the default"', () => {
      withEnv({
        ...prodBase,
        EMAIL_DOMAINS_PROVIDER: 'resend',
        EMAIL_DOMAINS_RESEND_API_KEY: 're_partner_lane',
        EMAIL_DOMAINS_REGION: '',
      }, () => {
        expect(() => validateConfig()).not.toThrow();
      });
    });

    it('ignores EMAIL_DOMAINS_REGION when the provider is not resend — it is a Resend-only concept', () => {
      withEnv({
        ...prodBase,
        IS_HOSTED: 'false',
        EMAIL_DOMAINS_PROVIDER: 'static',
        EMAIL_DOMAINS_REGION: 'mars-1',
      }, () => {
        expect(() => validateConfig()).not.toThrow();
      });
    });

    it('never keys any EMAIL_DOMAINS requirement on EMAIL_PROVIDER', () => {
      // The self-host regression this guards: a Resend self-host that upgrades
      // must not be asked for a partner-lane key it has never heard of.
      withEnv({ ...prodBase, EMAIL_PROVIDER: 'resend', RESEND_API_KEY: 're_platform' }, () => {
        expect(() => validateConfig()).not.toThrow();
      });
    });

    it.each([
      'EMAIL_DOMAINS_PROVIDER',
      'EMAIL_DOMAINS_STATIC_ALLOWED',
      'EMAIL_DOMAINS_RESEND_API_KEY',
      'EMAIL_DOMAINS_RESEND_SENDING_KEY',
      'EMAIL_DOMAINS_REGION',
      'EMAIL_DOMAINS_MAX_PER_PARTNER',
      'EMAIL_DOMAINS_DAILY_SEND_CAP',
      'EMAIL_DOMAINS_PARTNER_ALLOWLIST',
      'EMAIL_DOMAINS_DENYLIST',
      'EMAIL_DOMAINS_WEBHOOK_SECRET',
    ])('%s is declared in the env schema', (name) => {
      expect(ENV_SCHEMA_KEYS).toContain(name);
    });

    // --- Cloudflare (CLOUDFLARE_API_TOKEN set) ------------------------------
    it('refuses to boot when CLOUDFLARE_API_TOKEN is set but CLOUDFLARE_ZONE_ID is missing', () => {
      withEnv({
        ...prodBase,
        CLOUDFLARE_API_TOKEN: 'cf-token-xxx',
        CLOUDFLARE_ZONE_ID: '',
      }, () => {
        expect(() => validateConfig()).toThrow(/CLOUDFLARE_ZONE_ID/);
      });
    });

    it('does not require Cloudflare zone id when token is unset', () => {
      withEnv({
        ...prodBase,
        CLOUDFLARE_API_TOKEN: '',
        CLOUDFLARE_ZONE_ID: '',
      }, () => {
        expect(() => validateConfig()).not.toThrow();
      });
    });

    it('MSI_SIGNING_URL is inert: production boots without MSI_SIGNING_CF_ACCESS_SECRET', () => {
      withEnv({
        ...prodBase,
        MSI_SIGNING_URL: 'https://sign.example.com/sign-breeze-agent',
        MSI_SIGNING_CF_ACCESS_SECRET: '',
      }, () => {
        expect(() => validateConfig()).not.toThrow();
      });
    });

    // --- Delegant M365 (DELEGANT_BASE_URL as soft-enable indicator) ----------
    it('refuses to boot when DELEGANT_BASE_URL is set but a companion secret is missing', () => {
      withEnv({
        ...prodBase,
        DELEGANT_BASE_URL: 'https://delegant.internal',
        DELEGANT_SERVICE_TOKEN: 'svc',
        DELEGANT_PRINCIPAL_SIGNING_KEY: '',
        DELEGANT_PRINCIPAL_KID: 'kid-1',
      }, () => {
        expect(() => validateConfig()).toThrow(/DELEGANT_PRINCIPAL_SIGNING_KEY/);
      });
    });

    it('does not require Delegant secrets when DELEGANT_BASE_URL is unset', () => {
      withEnv({
        ...prodBase,
        DELEGANT_BASE_URL: '',
        DELEGANT_SERVICE_TOKEN: '',
        DELEGANT_PRINCIPAL_SIGNING_KEY: '',
        DELEGANT_PRINCIPAL_KID: '',
      }, () => {
        expect(() => validateConfig()).not.toThrow();
      });
    });

    // --- Dev mode never enforces ----------------------------------------------
    it('does not enforce feature-flagged secrets in development', () => {
      withEnv({
        ...validEnv,
        NODE_ENV: 'development',
        MCP_OAUTH_ENABLED: 'true',
        OAUTH_JWKS_PRIVATE_JWK: '',
        OAUTH_COOKIE_SECRET: '',
        BREEZE_BILLING_URL: 'https://billing.internal',
        BREEZE_BILLING_API_KEY: '',
        S3_BUCKET: 'breeze',
        S3_SECRET_KEY: '',
        EMAIL_PROVIDER: 'resend',
        RESEND_API_KEY: '',
        CLOUDFLARE_API_TOKEN: 'cf',
        CLOUDFLARE_ZONE_ID: '',
      }, () => {
        expect(() => validateConfig()).not.toThrow();
      });
    });
  });

  // ---------------------------------------------------------------------------
  // MCP_UNATTENDED_TIER3_PRINCIPALS boot visibility
  // ---------------------------------------------------------------------------
  describe('MCP_UNATTENDED_TIER3_PRINCIPALS boot warnings', () => {
    const principalWarnings = (value: string | undefined): string[] => {
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      let calls: string[] = [];
      withEnv({ ...validEnv, ...(value === undefined ? {} : { MCP_UNATTENDED_TIER3_PRINCIPALS: value }) }, () => {
        expect(() => validateConfig()).not.toThrow();
        calls = warnSpy.mock.calls
          .map((args) => args[0] as string)
          .filter((msg) => msg.includes('MCP_UNATTENDED_TIER3_PRINCIPALS'));
      });
      warnSpy.mockRestore();
      return calls;
    };

    it('lists the configured principals at boot', () => {
      const calls = principalWarnings('api_key:11111111-1111-4111-8111-111111111111, oauth_client_user:client-a/22222222-2222-4222-8222-222222222222');
      expect(calls).toHaveLength(1);
      expect(calls[0]).toMatch(/LIFTED for Tier 3 tools for 2 principal\(s\)/);
      expect(calls[0]).toContain('api_key:11111111-1111-4111-8111-111111111111');
      expect(calls[0]).toContain('oauth_client_user:client-a/22222222-2222-4222-8222-222222222222');
    });

    it('warns separately about entries that can never match', () => {
      const good = 'api_key:33333333-3333-4333-8333-333333333333';
      const calls = principalWarnings(`${good},api_key:ok-1,apikey:typo,oauth_client_user:client-only,oauth_client_user:client-a/not-a-uuid,client-b/user`);
      expect(calls.join('\n')).toMatch(new RegExp(`1 principal\\(s\\): ${good}\\.`));
      expect(calls.join('\n')).toMatch(/ignoring 5 malformed entries that can never match: api_key:ok-1, apikey:typo, oauth_client_user:client-only, oauth_client_user:client-a\/not-a-uuid, client-b\/user/);
    });

    it('stays silent when unset or empty', () => {
      expect(principalWarnings(undefined)).toEqual([]);
      expect(principalWarnings(' , ')).toEqual([]);
    });
  });

  // TURN over TLS pairing warnings (#6163)
  // ---------------------------------------------------------------------------
  describe('TURN TLS pairing warnings (#6163)', () => {
    const turnWarnings = (extra: Record<string, string>): string[] => {
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      let calls: string[] = [];
      withEnv({ ...validEnv, ...extra }, () => {
        expect(() => validateConfig()).not.toThrow();
        calls = warnSpy.mock.calls
          .map((args) => args[0] as string)
          .filter((msg) => msg.includes('TURN_TLS_'));
      });
      warnSpy.mockRestore();
      return calls;
    };

    it('warns when TURN_TLS_HOST is set without TURN_TLS_DIR (turns: advertised, nothing listening)', () => {
      const calls = turnWarnings({ TURN_HOST: '203.0.113.10', TURN_TLS_HOST: 'turn.example.com' });
      expect(calls.join('\n')).toMatch(/TURN_TLS_HOST is set but TURN_TLS_DIR is not/);
    });

    it('warns when TURN_TLS_DIR is set without TURN_TLS_HOST (listener nobody is told about)', () => {
      const calls = turnWarnings({ TURN_HOST: '203.0.113.10', TURN_TLS_DIR: '/opt/breeze/coturn-tls' });
      expect(calls.join('\n')).toMatch(/TURN_TLS_DIR is set but TURN_TLS_HOST is not/);
    });

    it('names the configured TURN_TLS_PORT in the warnings, not a fixed 5349 (#11838)', () => {
      const hostOnly = turnWarnings({ TURN_HOST: '203.0.113.10', TURN_TLS_HOST: 'turn.example.com', TURN_TLS_PORT: '443' });
      expect(hostOnly.join('\n')).toMatch(/will not bind 443\b/);
      expect(hostOnly.join('\n')).not.toContain('5349');
      const dirOnly = turnWarnings({ TURN_HOST: '203.0.113.10', TURN_TLS_DIR: '/opt/breeze/coturn-tls', TURN_TLS_PORT: '443' });
      expect(dirOnly.join('\n')).toMatch(/serve TURNS on 443\b/);
      const defaults = turnWarnings({ TURN_HOST: '203.0.113.10', TURN_TLS_HOST: 'turn.example.com' });
      expect(defaults.join('\n')).toMatch(/will not bind 5349\b/);
    });

    it('warns when TURN_TLS_HOST is set but TURN_HOST is empty (no TURN advertised at all)', () => {
      const calls = turnWarnings({
        TURN_HOST: '',
        TURN_TLS_HOST: 'turn.example.com',
        TURN_TLS_DIR: '/opt/breeze/coturn-tls',
      });
      expect(calls.join('\n')).toMatch(/TURN_TLS_HOST is set but TURN_HOST is empty/);
    });

    it('stays silent when both halves are set together', () => {
      expect(
        turnWarnings({
          TURN_HOST: '203.0.113.10',
          TURN_TLS_HOST: 'turn.example.com',
          TURN_TLS_DIR: '/opt/breeze/coturn-tls',
        }),
      ).toEqual([]);
    });

    it('stays silent when TURN TLS is not configured at all', () => {
      expect(turnWarnings({ TURN_HOST: '203.0.113.10' })).toEqual([]);
    });
  });

  // ENABLE_2FA=false warning (Finding #3)
  // ---------------------------------------------------------------------------
  describe('ENABLE_2FA=false warning', () => {
    it('emits ENABLE_2FA warning in production when ENABLE_2FA=false', () => {
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      withEnv({
        ...validEnv,
        NODE_ENV: 'production',
        CORS_ALLOWED_ORIGINS: 'https://app.breeze.io',
        TRUST_PROXY_HEADERS: 'true',
        ENABLE_2FA: 'false',
      }, () => {
        // Must NOT throw — this is warn-only
        expect(() => validateConfig()).not.toThrow();
        // Must emit a warning mentioning ENABLE_2FA, requireMfa, and clarify it's not just /auth/mfa
        const calls = warnSpy.mock.calls.map(args => args[0] as string);
        const enable2faWarning = calls.find(msg => msg.includes('ENABLE_2FA'));
        expect(enable2faWarning).toBeDefined();
        expect(enable2faWarning).toContain('requireMfa');
        expect(enable2faWarning).not.toMatch(/only.*\/auth\/mfa/i);
      });
      warnSpy.mockRestore();
    });

    it('emits ENABLE_2FA warning with "0" value', () => {
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      withEnv({
        ...validEnv,
        NODE_ENV: 'production',
        CORS_ALLOWED_ORIGINS: 'https://app.breeze.io',
        TRUST_PROXY_HEADERS: 'true',
        ENABLE_2FA: '0',
      }, () => {
        expect(() => validateConfig()).not.toThrow();
        const calls = warnSpy.mock.calls.map(args => args[0] as string);
        expect(calls.some(msg => msg.includes('ENABLE_2FA'))).toBe(true);
      });
      warnSpy.mockRestore();
    });

    it('emits ENABLE_2FA warning for a non-standard falsy value (envFlag disables on any non-truthy value)', () => {
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      withEnv({
        ...validEnv,
        NODE_ENV: 'production',
        CORS_ALLOWED_ORIGINS: 'https://app.breeze.io',
        TRUST_PROXY_HEADERS: 'true',
        ENABLE_2FA: 'disabled',
      }, () => {
        expect(() => validateConfig()).not.toThrow();
        const calls = warnSpy.mock.calls.map(args => args[0] as string);
        expect(calls.some(msg => msg.includes('ENABLE_2FA'))).toBe(true);
      });
      warnSpy.mockRestore();
    });

    it('does NOT emit ENABLE_2FA warning when ENABLE_2FA=true', () => {
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      withEnv({
        ...validEnv,
        NODE_ENV: 'production',
        CORS_ALLOWED_ORIGINS: 'https://app.breeze.io',
        TRUST_PROXY_HEADERS: 'true',
        ENABLE_2FA: 'true',
      }, () => {
        expect(() => validateConfig()).not.toThrow();
        const calls = warnSpy.mock.calls.map(args => args[0] as string);
        expect(calls.some(msg => msg.includes('ENABLE_2FA'))).toBe(false);
      });
      warnSpy.mockRestore();
    });

    it('does NOT emit ENABLE_2FA warning when ENABLE_2FA is unset', () => {
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      withEnv({
        ...validEnv,
        NODE_ENV: 'production',
        CORS_ALLOWED_ORIGINS: 'https://app.breeze.io',
        TRUST_PROXY_HEADERS: 'true',
      }, () => {
        // Ensure ENABLE_2FA is not set
        const orig = process.env.ENABLE_2FA;
        delete process.env.ENABLE_2FA;
        try {
          expect(() => validateConfig()).not.toThrow();
          const calls = warnSpy.mock.calls.map(args => args[0] as string);
          expect(calls.some(msg => msg.includes('ENABLE_2FA'))).toBe(false);
        } finally {
          if (orig !== undefined) process.env.ENABLE_2FA = orig;
        }
      });
      warnSpy.mockRestore();
    });
  });

  // #1412: ANTHROPIC_BASE_URL lets a self-hosted operator point the AI Agent
  // at an Anthropic-compatible /v1/messages backend (vLLM / LiteLLM). It must
  // be a well-formed http(s) URL, and is FAIL-CLOSED: honored only when
  // self-host is affirmatively declared (IS_HOSTED explicitly false/0/no/off).
  // Unset / empty / garbage / truthy IS_HOSTED all refuse it, so a stray value
  // or an unmapped IS_HOSTED (the #570 footgun) can never redirect AI traffic.
  describe('ANTHROPIC_BASE_URL (#1412)', () => {
    it.each(['false', '0', 'no', 'off'])(
      'accepts a well-formed http(s) base URL when self-host is declared (IS_HOSTED=%j)',
      (isHosted) => {
        withEnv({ ...validEnv, IS_HOSTED: isHosted, ANTHROPIC_BASE_URL: 'http://localhost:8000' }, () => {
          expect(validateConfig().ANTHROPIC_BASE_URL).toBe('http://localhost:8000');
        });
      },
    );

    it('accepts an https URL with a port and path on a self-hosted deployment', () => {
      withEnv({ ...validEnv, IS_HOSTED: 'false', ANTHROPIC_BASE_URL: 'https://litellm.internal:8443/v1' }, () => {
        expect(validateConfig().ANTHROPIC_BASE_URL).toBe('https://litellm.internal:8443/v1');
      });
    });

    it('allows ANTHROPIC_BASE_URL unset on the hosted platform', () => {
      withEnv({ ...validEnv, IS_HOSTED: 'true' }, () => {
        expect(() => validateConfig()).not.toThrow();
      });
    });

    it.each(['', '   '])(
      'treats an empty/whitespace ANTHROPIC_BASE_URL as unset (no error, no value) (%j)',
      (value) => {
        withEnv({ ...validEnv, IS_HOSTED: 'true', ANTHROPIC_BASE_URL: value }, () => {
          // Empty/whitespace short-circuits before the fail-closed gate even on
          // a hosted deploy — it is "unset", not a misconfig.
          expect(() => validateConfig()).not.toThrow();
        });
      },
    );

    it.each(['ftp://example.com', 'not-a-url', 'ws://localhost:8000'])(
      'rejects a non-http(s) ANTHROPIC_BASE_URL (%j)',
      (value) => {
        withEnv({ ...validEnv, IS_HOSTED: 'false', ANTHROPIC_BASE_URL: value }, () => {
          expect(() => validateConfig()).toThrow('ANTHROPIC_BASE_URL');
        });
      },
    );

    // Fail-closed: every non-affirmative-self-host IS_HOSTED value must refuse a
    // set base URL. 'true'/'1' = hosted; '' = unmapped (#570); 'maybe' = garbage.
    it.each(['true', '1', '', 'maybe'])(
      'boot-refuses ANTHROPIC_BASE_URL when IS_HOSTED is not an affirmative self-host signal (%j)',
      (isHosted) => {
        withEnv({ ...validEnv, IS_HOSTED: isHosted, ANTHROPIC_BASE_URL: 'https://litellm.internal/v1' }, () => {
          expect(() => validateConfig()).toThrow('ANTHROPIC_BASE_URL');
        });
      },
    );
  });

  describe('APNs push (all-or-none)', () => {
    const apnsFull = {
      APNS_AUTH_KEY: '-----BEGIN PRIVATE KEY-----\\nMIG...\\n-----END PRIVATE KEY-----',
      APNS_KEY_ID: 'ABC123KEYID',
      APNS_TEAM_ID: 'TEAM123456',
      APNS_BUNDLE_ID: 'app.breeze.mobile',
    };

    it('passes when no APNS_* variable is set (push disabled)', () => {
      withEnv(validEnv, () => {
        expect(() => validateConfig()).not.toThrow();
      });
    });

    it('passes when all four credentials are set (environment defaulted)', () => {
      withEnv({ ...validEnv, ...apnsFull }, () => {
        expect(() => validateConfig()).not.toThrow();
      });
    });

    it('passes when the optional APNS_ENVIRONMENT is also set', () => {
      withEnv({ ...validEnv, ...apnsFull, APNS_ENVIRONMENT: 'sandbox' }, () => {
        const config = validateConfig();
        expect(config.APNS_ENVIRONMENT).toBe('sandbox');
      });
    });

    // Compose maps these as `${APNS_*:-}`, so an operator who has not configured
    // push still gets every key injected as "". That must read as "unset", not as
    // an opted-in partial set, and the ENVIRONMENT enum must not reject "".
    it('treats an all-empty APNS_* set as unset (compose injects "" for each)', () => {
      withEnv(
        {
          ...validEnv,
          APNS_AUTH_KEY: '',
          APNS_KEY_ID: '',
          APNS_TEAM_ID: '',
          APNS_BUNDLE_ID: '',
          APNS_ENVIRONMENT: '',
        },
        () => {
          const config = validateConfig();
          expect(config.APNS_ENVIRONMENT).toBeUndefined();
        }
      );
    });

    it('treats an empty APNS_ENVIRONMENT as unset when credentials are configured', () => {
      withEnv({ ...validEnv, ...apnsFull, APNS_ENVIRONMENT: '' }, () => {
        const config = validateConfig();
        expect(config.APNS_ENVIRONMENT).toBeUndefined();
      });
    });

    it('still refuses boot on an invalid APNS_ENVIRONMENT', () => {
      withEnv({ ...validEnv, ...apnsFull, APNS_ENVIRONMENT: 'staging' }, () => {
        expect(() => validateConfig()).toThrow('APNS_ENVIRONMENT');
      });
    });

    it('still refuses boot on a partial set even when the empty keys are present', () => {
      withEnv(
        {
          ...validEnv,
          APNS_TEAM_ID: 'TEAM123456',
          APNS_BUNDLE_ID: 'app.breeze.mobile',
          APNS_AUTH_KEY: '',
          APNS_KEY_ID: '',
          APNS_ENVIRONMENT: '',
        },
        () => {
          expect(() => validateConfig()).toThrow('APNS_AUTH_KEY');
        }
      );
    });

    it.each(['APNS_AUTH_KEY', 'APNS_KEY_ID', 'APNS_TEAM_ID', 'APNS_BUNDLE_ID'])(
      'refuses boot when %s is missing but other APNS_* are set',
      (missing) => {
        const partial: Record<string, string> = { ...apnsFull };
        delete partial[missing];
        withEnv({ ...validEnv, ...partial }, () => {
          expect(() => validateConfig()).toThrow(missing);
        });
      },
    );

    it('refuses boot when only APNS_ENVIRONMENT is set (opts in without credentials)', () => {
      withEnv({ ...validEnv, APNS_ENVIRONMENT: 'production' }, () => {
        expect(() => validateConfig()).toThrow('APNS_AUTH_KEY');
      });
    });

    it('rejects an invalid APNS_ENVIRONMENT value', () => {
      withEnv({ ...validEnv, ...apnsFull, APNS_ENVIRONMENT: 'staging' }, () => {
        expect(() => validateConfig()).toThrow('APNS_ENVIRONMENT');
      });
    });
  });

  // Execution plane W02 (spec §8 "Hosted only", §2.2 D-I). The workspace flag
  // spends LanternOps' own money in LanternOps' own Vercel tenant, so a
  // production deploy that turns it on without a backend and credentials must
  // die at boot, not at the first analysis run.
  const workspaceProdEnv = {
    ...validEnv,
    NODE_ENV: 'production',
    CORS_ALLOWED_ORIGINS: 'https://app.breeze.io',
    TRUST_PROXY_HEADERS: 'true',
    IS_HOSTED: 'true',
  };

  it('boots in production when the workspace flag is off, whatever else is unset', () => {
    withEnv({
      ...workspaceProdEnv,
      BREEZE_AI_WORKSPACE_ENABLED: 'false',
      AI_WORKSPACE_BACKEND: '',
      VERCEL_SANDBOX_TOKEN: '',
      VERCEL_TEAM_ID: '',
      VERCEL_PROJECT_ID: '',
    }, () => {
      expect(() => validateConfig()).not.toThrow();
    });
  });

  it('refuses BREEZE_AI_WORKSPACE_ENABLED in production without AI_WORKSPACE_BACKEND', () => {
    withEnv({
      ...workspaceProdEnv,
      BREEZE_AI_WORKSPACE_ENABLED: 'true',
      AI_WORKSPACE_BACKEND: '',
      VERCEL_SANDBOX_TOKEN: 'prod-test-vercel-sandbox-token',
      VERCEL_TEAM_ID: 'team_xxx',
      VERCEL_PROJECT_ID: 'prj_xxx',
    }, () => {
      expect(() => validateConfig()).toThrow(/AI_WORKSPACE_BACKEND/);
    });
  });

  it('refuses the fake backend in production with the workspace flag on', () => {
    withEnv({
      ...workspaceProdEnv,
      BREEZE_AI_WORKSPACE_ENABLED: 'true',
      AI_WORKSPACE_BACKEND: 'fake',
      VERCEL_SANDBOX_TOKEN: 'prod-test-vercel-sandbox-token',
      VERCEL_TEAM_ID: 'team_xxx',
      VERCEL_PROJECT_ID: 'prj_xxx',
    }, () => {
      expect(() => validateConfig()).toThrow(/AI_WORKSPACE_BACKEND/);
    });
  });

  it('refuses the workspace flag without IS_HOSTED=true', () => {
    withEnv({
      ...workspaceProdEnv,
      IS_HOSTED: 'false',
      BREEZE_AI_WORKSPACE_ENABLED: 'true',
      AI_WORKSPACE_BACKEND: 'vercel',
      VERCEL_SANDBOX_TOKEN: 'prod-test-vercel-sandbox-token',
      VERCEL_TEAM_ID: 'team_xxx',
      VERCEL_PROJECT_ID: 'prj_xxx',
    }, () => {
      expect(() => validateConfig()).toThrow(/IS_HOSTED/);
    });
  });

  it.each(['VERCEL_SANDBOX_TOKEN', 'VERCEL_TEAM_ID', 'VERCEL_PROJECT_ID'])(
    'refuses the workspace flag without %s',
    (missing) => {
      withEnv({
        ...workspaceProdEnv,
        BREEZE_AI_WORKSPACE_ENABLED: 'true',
        AI_WORKSPACE_BACKEND: 'vercel',
        VERCEL_SANDBOX_TOKEN: 'prod-test-vercel-sandbox-token',
        VERCEL_TEAM_ID: 'team_xxx',
        VERCEL_PROJECT_ID: 'prj_xxx',
        [missing]: '',
      }, () => {
        expect(() => validateConfig()).toThrow(new RegExp(missing));
      });
    },
  );

  it('accepts a fully configured hosted deployment', () => {
    withEnv({
      ...workspaceProdEnv,
      BREEZE_AI_WORKSPACE_ENABLED: 'true',
      AI_WORKSPACE_BACKEND: 'vercel',
      VERCEL_SANDBOX_TOKEN: 'prod-test-vercel-sandbox-token',
      VERCEL_TEAM_ID: 'team_xxx',
      VERCEL_PROJECT_ID: 'prj_xxx',
      // W01's artifact-store rule: a hosted workspace lane needs a blob bucket
      // for its region (validate.ts, BREEZE_AI_WORKSPACE_ENABLED hosted branch).
      ARTIFACT_S3_BUCKET_US: 'breeze-ai-artifacts-us',
      ARTIFACT_S3_ACCESS_KEY: 'artifact-access-key',
      ARTIFACT_S3_SECRET_KEY: 'artifact-secret-key',
    }, () => {
      const config = validateConfig();
      expect(config.NODE_ENV).toBe('production');
    });
  });

  // Wisp W02 (Wisp design §10): the deployment switch is hosted-only.
  it('refuses BREEZE_WISP_ENABLED=true in production without IS_HOSTED=true', () => {
    withEnv({ ...workspaceProdEnv, IS_HOSTED: 'false', BREEZE_WISP_ENABLED: 'true' }, () => {
      expect(() => validateConfig()).toThrow(/BREEZE_WISP_ENABLED=true requires IS_HOSTED=true/);
    });
  });

  it('accepts BREEZE_WISP_ENABLED=true in production when hosted', () => {
    withEnv({ ...workspaceProdEnv, BREEZE_WISP_ENABLED: 'true' }, () => {
      expect(() => validateConfig()).not.toThrow();
    });
  });

  it('refuses BREEZE_WISP_ENABLED=true in production with ENABLE_2FA=false (grants need step-up proof)', () => {
    withEnv({ ...workspaceProdEnv, BREEZE_WISP_ENABLED: 'true', ENABLE_2FA: 'false' }, () => {
      expect(() => validateConfig()).toThrow(/BREEZE_WISP_ENABLED=true requires ENABLE_2FA/);
    });
  });

  it('rejects a non-boolean BREEZE_WISP_ENABLED', () => {
    withEnv({ ...validEnv, BREEZE_WISP_ENABLED: 'maybe' }, () => {
      expect(() => validateConfig()).toThrow(/BREEZE_WISP_ENABLED must be a boolean/);
    });
  });

  // Wisp acting (#12956 W03b): a typo in the flag or the org list must refuse
  // the boot, not silently leave acting off (or aimed at the wrong tenant).
  it('rejects a non-boolean BREEZE_WISP_ASSESSMENT_ACT_ENABLED', () => {
    withEnv({ ...validEnv, BREEZE_WISP_ASSESSMENT_ACT_ENABLED: 'tru' }, () => {
      expect(() => validateConfig()).toThrow(/BREEZE_WISP_ASSESSMENT_ACT_ENABLED must be a boolean/);
    });
  });

  it.each(['true', 'false', '1', '0', 'yes', 'no', 'on', 'off', 'TRUE', ''])(
    'accepts BREEZE_WISP_ASSESSMENT_ACT_ENABLED=%j',
    (value) => {
      withEnv({ ...validEnv, BREEZE_WISP_ASSESSMENT_ACT_ENABLED: value }, () => {
        expect(() => validateConfig()).not.toThrow();
      });
    },
  );

  it('accepts a valid BREEZE_WISP_ACT_ORG_IDS list, with spaces and a trailing comma', () => {
    withEnv({
      ...validEnv,
      BREEZE_WISP_ACT_ORG_IDS: '11111111-1111-4111-8111-111111111111, 22222222-2222-4222-8222-222222222222,',
    }, () => {
      expect(() => validateConfig()).not.toThrow();
    });
  });

  it('accepts an empty BREEZE_WISP_ACT_ORG_IDS', () => {
    withEnv({ ...validEnv, BREEZE_WISP_ACT_ORG_IDS: '' }, () => {
      expect(() => validateConfig()).not.toThrow();
    });
  });

  it('rejects BREEZE_WISP_ACT_ORG_IDS with one bad entry', () => {
    withEnv({
      ...validEnv,
      BREEZE_WISP_ACT_ORG_IDS: '11111111-1111-4111-8111-111111111111,not-a-uuid',
    }, () => {
      expect(() => validateConfig()).toThrow(
        /BREEZE_WISP_ACT_ORG_IDS must be a comma-separated list of organization UUIDs/,
      );
    });
  });

  // Vendor updates (#11065): the lab override opens closed firmware gates, so it
  // never reaches production. A typo in the kill switch would silently not stop a lane.
  it('refuses BREEZE_OEM_UPDATES_LAB_DEVICE_IDS under NODE_ENV=production', () => {
    withEnv({ ...workspaceProdEnv, BREEZE_OEM_UPDATES_LAB_DEVICE_IDS: '11111111-1111-4111-8111-111111111111' }, () => {
      expect(() => validateConfig()).toThrow(/BREEZE_OEM_UPDATES_LAB_DEVICE_IDS must not be set in production/);
    });
  });

  it('allows BREEZE_OEM_UPDATES_LAB_DEVICE_IDS outside production', () => {
    withEnv({ ...validEnv, BREEZE_OEM_UPDATES_LAB_DEVICE_IDS: '11111111-1111-4111-8111-111111111111' }, () => {
      expect(() => validateConfig()).not.toThrow();
    });
  });

  it('validate rejects a non-boolean BREEZE_BROWSER_DESKTOP_ENABLED', () => {
    withEnv({ ...validEnv, BREEZE_BROWSER_DESKTOP_ENABLED: 'maybe' }, () => {
      expect(() => validateConfig()).toThrow(/BREEZE_BROWSER_DESKTOP_ENABLED must be a boolean/);
    });
  });

  it('rejects a non-boolean BREEZE_OEM_UPDATES_ENABLED', () => {
    withEnv({ ...validEnv, BREEZE_OEM_UPDATES_ENABLED: 'maybe' }, () => {
      expect(() => validateConfig()).toThrow(/BREEZE_OEM_UPDATES_ENABLED must be a boolean/);
    });
  });

  it('rejects a partner allowlist that parses to nothing: empty means every partner', () => {
    withEnv({ ...validEnv, BREEZE_OEM_UPDATES_PARTNER_ALLOWLIST: ' , ,' }, () => {
      expect(() => validateConfig()).toThrow(/BREEZE_OEM_UPDATES_PARTNER_ALLOWLIST/);
    });
  });

  it('rejects an unknown lane in BREEZE_OEM_UPDATES_DISABLED_LANES', () => {
    withEnv({ ...validEnv, BREEZE_OEM_UPDATES_DISABLED_LANES: 'dell,dels' }, () => {
      expect(() => validateConfig()).toThrow(/BREEZE_OEM_UPDATES_DISABLED_LANES.*dels/);
    });
    withEnv({ ...validEnv, BREEZE_OEM_UPDATES_DISABLED_LANES: 'dell, HP' }, () => {
      expect(() => validateConfig()).not.toThrow();
    });
  });

  // Vendor canary (#11065 observe-first): who may run best-guess vendor code.
  describe('BREEZE_AI_ACTION_REVIEW_SHADOW_PARTNER_IDS (#11990)', () => {
    const key = 'BREEZE_AI_ACTION_REVIEW_SHADOW_PARTNER_IDS';
    it.each(['', '11111111-1111-4111-8111-111111111111, 22222222-2222-4222-8222-222222222222'])('accepts %s', (value) => {
      withEnv({ ...validEnv, [key]: value }, () => { expect(() => validateConfig()).not.toThrow(); });
    });
    it('rejects a non-UUID entry', () => {
      withEnv({ ...validEnv, [key]: 'all' }, () => { expect(() => validateConfig()).toThrow(new RegExp(key)); });
    });
  });

  describe('BREEZE_VENDOR_CANARY_PARTNER_IDS', () => {
    const a = 'aaaaaaaa-0000-4000-8000-000000000001';
    const b = 'bbbbbbbb-0000-4000-8000-000000000002';
    const c = 'cccccccc-0000-4000-8000-000000000003';
    const d = 'dddddddd-0000-4000-8000-000000000004';

    it('malformed UUID fails validate', () => {
      withEnv({ ...validEnv, BREEZE_VENDOR_CANARY_PARTNER_IDS: `${a},not-a-uuid` }, () => {
        expect(() => validateConfig()).toThrow(/BREEZE_VENDOR_CANARY_PARTNER_IDS/);
      });
    });

    it('a value that parses to nothing fails validate', () => {
      withEnv({ ...validEnv, BREEZE_VENDOR_CANARY_PARTNER_IDS: ' , ' }, () => {
        expect(() => validateConfig()).toThrow(/BREEZE_VENDOR_CANARY_PARTNER_IDS/);
      });
    });

    it('more than 3 ids fails validate', () => {
      withEnv({ ...validEnv, BREEZE_VENDOR_CANARY_PARTNER_IDS: [a, b, c, d].join(',') }, () => {
        expect(() => validateConfig()).toThrow(/BREEZE_VENDOR_CANARY_PARTNER_IDS.*at most 3/);
      });
    });

    it('allowed under NODE_ENV=production', () => {
      withEnv({ ...workspaceProdEnv, BREEZE_VENDOR_CANARY_PARTNER_IDS: `${a}, ${b}` }, () => {
        expect(() => validateConfig()).not.toThrow();
      });
    });

    it('empty is allowed: every stage is off', () => {
      withEnv({ ...validEnv, BREEZE_VENDOR_CANARY_PARTNER_IDS: '' }, () => {
        expect(() => validateConfig()).not.toThrow();
      });
    });
  });

  it('rejects an unknown pair in BREEZE_VENDOR_CANARY_DISABLED: a typo would stop nothing', () => {
    withEnv({ ...validEnv, BREEZE_VENDOR_CANARY_DISABLED: 'oem_updates:hp,oem_update:lenovo' }, () => {
      expect(() => validateConfig()).toThrow(/BREEZE_VENDOR_CANARY_DISABLED.*oem_update:lenovo/);
    });
    withEnv({ ...validEnv, BREEZE_VENDOR_CANARY_DISABLED: 'oem_updates:HP, wake_on_lan:lenovo' }, () => {
      expect(() => validateConfig()).not.toThrow();
    });
  });

  // computePriceMultiplier() falls back to 1 for anything unparseable, silently.
  // Without a boot-time refusal a typo runs at 1x forever and only ever surfaces
  // as a margin discrepancy nobody traces back to an env var.
  it.each(['1.5x', 'abc', '0', '-2', 'NaN'])(
    'refuses a malformed AI_COMPUTE_PRICE_MULTIPLIER (%s) at boot',
    (bad) => {
      withEnv({ ...workspaceProdEnv, AI_COMPUTE_PRICE_MULTIPLIER: bad }, () => {
        expect(() => validateConfig()).toThrow(/AI_COMPUTE_PRICE_MULTIPLIER/);
      });
    },
  );

  it.each(['1', '1.25', '2.5'])('accepts a valid AI_COMPUTE_PRICE_MULTIPLIER (%s)', (good) => {
    withEnv({ ...workspaceProdEnv, AI_COMPUTE_PRICE_MULTIPLIER: good }, () => {
      expect(() => validateConfig()).not.toThrow();
    });
  });

  it('leaves AI_COMPUTE_PRICE_MULTIPLIER optional — unset means 1x', () => {
    withEnv({ ...workspaceProdEnv }, () => {
      expect(() => validateConfig()).not.toThrow();
    });
  });
});

// ---------------------------------------------------------------------------
// Issue #2896 — every key declared in envSchema must actually reach safeParse.
//
// `validateConfig()` used to build its parse input from a second,
// hand-maintained list of `KEY: env.KEY` lines. Seven keys had drifted out of
// it. A key missing from that list is `undefined` at parse time, so its rules
// never run: the schema default silently wins, an operator typo boots instead
// of failing, and `getConfig()` reports a value the runtime disagrees with.
// The input is now derived from the schema; these tests hold that line.
// ---------------------------------------------------------------------------

function withoutEnv(keys: string[], fn: () => void) {
  const original: Record<string, string | undefined> = {};
  for (const key of keys) {
    original[key] = process.env[key];
    delete process.env[key];
  }
  try {
    fn();
  } finally {
    for (const [key, val] of Object.entries(original)) {
      if (val !== undefined) process.env[key] = val;
    }
  }
}

describe('envSchema ↔ validateConfig parse-input contract (#2896)', () => {
  // THE acceptance test. Asserting `Object.keys(buildEnvParseInput(...))`
  // against ENV_SCHEMA_KEYS would be tautological — that helper is a loop over
  // ENV_SCHEMA_KEYS, so it passes for any key set including an empty one. Worse,
  // it would not notice the actual regression: someone reintroducing a
  // hand-picked object literal at the safeParse call site, which leaves
  // buildEnvParseInput as dead exported code while every such test stays green.
  //
  // So observe the real thing instead — swap process.env for a recording proxy
  // and assert validateConfig() actually TOUCHES every declared key. That fails
  // on a reintroduced pick list, on a key that stops reaching the parser, and on
  // an empty ENV_SCHEMA_KEYS.
  it('validateConfig() reads every declared key from process.env', () => {
    const read = new Set<string>();
    const realEnv = process.env;
    const target: Record<string, string | undefined> = { ...realEnv, ...validEnv };
    const recording = new Proxy(target, {
      get(t, prop) {
        if (typeof prop === 'string') read.add(prop);
        return Reflect.get(t, prop);
      },
    });

    Object.defineProperty(process, 'env', { value: recording, configurable: true, writable: true });
    try {
      validateConfig();
    } finally {
      Object.defineProperty(process, 'env', { value: realEnv, configurable: true, writable: true });
    }

    expect(ENV_SCHEMA_KEYS.filter((key) => !read.has(key))).toEqual([]);
  });

  it('declares a non-trivial key set (guards an empty or truncated schema shape)', () => {
    expect(ENV_SCHEMA_KEYS.length).toBeGreaterThan(90);
    expect(new Set(ENV_SCHEMA_KEYS).size).toBe(ENV_SCHEMA_KEYS.length);
  });

  // The exact seven that had drifted out of the old hand-maintained list.
  it.each([
    'IP_ALLOWLIST_ENFORCEMENT_MODE',
    'AGENT_AUTO_PROMOTE',
    'SSO_DOMAIN_VERIFICATION_STRICT',
    'QBO_CLIENT_ID',
    'QBO_CLIENT_SECRET',
    'QBO_REDIRECT_URI',
    'QBO_ENVIRONMENT',
    'QBO_WEBHOOK_VERIFIER_TOKEN',
  ])('validates %s (regression: silently dropped before #2896)', (key) => {
    expect(ENV_SCHEMA_KEYS).toContain(key);
    expect(buildEnvParseInput({ [key]: 'sentinel' })[key]).toBe('sentinel');
  });
});

describe('Xero env (W02)', () => {
  const KEYS = ['XERO_CLIENT_ID', 'XERO_CLIENT_SECRET', 'XERO_REDIRECT_URI', 'XERO_WEBHOOK_KEY', 'XERO_DAILY_CALL_LIMIT'] as const;
  it.each(KEYS)('declares %s in the env schema', (key) => {
    expect(ENV_SCHEMA_KEYS).toContain(key);
    expect(buildEnvParseInput({ [key]: 'sentinel' })[key]).toBe('sentinel');
  });
  it('boots with every Xero var unset (all optional)', () => {
    withEnv({ ...validEnv }, () => { expect(() => validateConfig()).not.toThrow(); });
  });
  it.each(['unlimited', '0', '-3', '12.5'])('refuses an invalid XERO_DAILY_CALL_LIMIT %s', (value) => {
    withEnv({ ...validEnv, XERO_DAILY_CALL_LIMIT: value }, () => {
      expect(() => validateConfig()).toThrow(/XERO_DAILY_CALL_LIMIT/);
    });
  });
});

// ---------------------------------------------------------------------------
// Issue #3374 — the CONVERSE of #2896: a key READ inside validateConfig() /
// collectWarnings() but never DECLARED in envSchema.
//
// #2896 closed "declared but never parsed". The mirror-image drift stayed open:
// a rule written directly against `env.SOME_KEY` gets no type, no default, no
// validation, and no place in the schema-derived contract above — so the value
// the validator acts on and the value getConfig() reports can disagree, and a
// typo boots silently. Three keys were in that state when #3374 was filed
// (M365_GRAPH_ACTIONS_TOOLS_ENABLED, APP_ENCRYPTION_KEY_ID,
// TRUST_CF_CONNECTING_IP).
//
// Source-level rather than behavioural on purpose: the point is to fail the
// NEXT undeclared read at authoring time, and there is no runtime observation
// that distinguishes "read a declared key" from "read an undeclared one".
// ---------------------------------------------------------------------------

/** Body of a top-level function in `source`, by brace matching from its header. */
export function functionBody(source: string, header: string): string {
  const start = source.indexOf(header);
  if (start === -1) throw new Error(`function header not found: ${header}`);
  const open = source.indexOf('{', start);
  if (open === -1) throw new Error(`no body for: ${header}`);
  let depth = 0;
  for (let i = open; i < source.length; i++) {
    if (source[i] === '{') depth++;
    else if (source[i] === '}') {
      depth--;
      if (depth === 0) return source.slice(open, i + 1);
    }
  }
  throw new Error(`unbalanced body for: ${header}`);
}

/**
 * SCREAMING_SNAKE keys read off the `env` parameter in `body` — `env.FOO`,
 * `env?.FOO`, `env['FOO']` — that are not in `declared`.
 *
 * Dynamic reads (`env[key]` over a local list, as the optional-secrets loop
 * does) are deliberately not matched: there is no literal to check, and those
 * keys are only inspected for placeholder-looking values, never acted on as
 * configuration.
 */
export function undeclaredEnvReads(body: string, declared: readonly string[]): string[] {
  const declaredSet = new Set(declared);
  const found = new Set<string>();
  const patterns = [
    /\benv\??\.([A-Z][A-Z0-9_]*)\b/g,
    /\benv\[\s*['"]([A-Z][A-Z0-9_]*)['"]\s*\]/g,
  ];
  for (const re of patterns) {
    for (const m of body.matchAll(re)) {
      const key = m[1];
      if (key && !declaredSet.has(key)) found.add(key);
    }
  }
  return [...found].sort();
}

describe('envSchema ↔ direct env reads contract (#3374)', () => {
  const source = readFileSync(new URL('./validate.ts', import.meta.url), 'utf8');

  it.each([
    ['collectWarnings', 'function collectWarnings('],
    ['validateConfig', 'export function validateConfig('],
  ])('%s reads no env key that envSchema does not declare', (_name, header) => {
    const undeclared = undeclaredEnvReads(functionBody(source, header), ENV_SCHEMA_KEYS);
    expect(
      undeclared,
      `These keys are read straight off \`env\` but are not declared in envSchema, so they get ` +
        `no validation, no default, and do not participate in the #2896 parse-input contract. ` +
        `Declare each in envObjectSchema (and read it from the parsed data where possible):\n  ` +
        undeclared.join('\n  '),
    ).toEqual([]);
  });

  // The exact three that were undeclared when #3374 was filed.
  it.each([
    'M365_GRAPH_ACTIONS_TOOLS_ENABLED',
    'APP_ENCRYPTION_KEY_ID',
    'TRUST_CF_CONNECTING_IP',
  ])('declares %s (regression: read but undeclared before #3374)', (key) => {
    expect(ENV_SCHEMA_KEYS).toContain(key);
    expect(buildEnvParseInput({ [key]: 'sentinel' })[key]).toBe('sentinel');
  });

  // Scope of the guard, stated precisely so nobody over-trusts it: it scans the
  // BODIES of those two functions for a literal `env.KEY`. It does NOT see keys
  // reached indirectly — `validateConfig()` passes `env` wholesale into the
  // three `*RuntimeConfigAtBoot` validators, which read ~23 further keys
  // (M365_GRAPH_ACTIONS_EXECUTOR_URL, M365_CUSTOMER_GRAPH_ACTIONS_CLIENT_ID, …)
  // that are deliberately lazily parsed and deliberately absent from AppConfig.
  // Nor does it see `const e = env; e.FOO` or a destructured read. It is a guard
  // against the specific drift #3374 fixed, not a proof of absence.
  it('does not see keys reached indirectly (documents the scan boundary)', () => {
    expect(undeclaredEnvReads('{ helper(env); }', [])).toEqual([]);
    expect(undeclaredEnvReads('{ const e = env; return e.SNEAKY; }', [])).toEqual([]);
  });

  // Guards the detector itself: a broken matcher would report [] forever and
  // the suite above would pass vacuously.
  it('detects an undeclared read (and ignores a declared one)', () => {
    const body = `{ const a = env.TOTALLY_UNDECLARED; const b = env['ALSO_UNDECLARED']; const c = env.NODE_ENV; }`;
    expect(undeclaredEnvReads(body, ['NODE_ENV'])).toEqual([
      'ALSO_UNDECLARED',
      'TOTALLY_UNDECLARED',
    ]);
  });

  it('extracts a function body by brace matching, not to the first closing brace', () => {
    const src = 'function f(a) {\n  if (a) { return 1; }\n  return 2;\n}\nconst after = 3;';
    const body = functionBody(src, 'function f(');
    expect(body).toContain('return 2;');
    expect(body).not.toContain('after');
  });
});

// ---------------------------------------------------------------------------
// The two boolean typo-guards added with #3374. Both keys were previously
// undeclared, so neither rule could exist at all; without these tests the
// guards can be deleted with the whole suite still green.
//
// Same class as AGENT_AUTO_PROMOTE / ABUSE_SIGNALS_ENABLED below: the runtime
// readers (services/clientIp.ts isTruthy, writeActionRuntimeConfig.ts
// flagEnabled) treat ANY unrecognized value as OFF, so a typo silently disables
// the feature the operator believed they had enabled.
// ---------------------------------------------------------------------------

describe('TRUST_CF_CONNECTING_IP boolean guard (#3374)', () => {
  it.each(['true', 'false', '1', '0', 'yes', 'no', 'on', 'off', 'TRUE', ' off '])(
    'accepts the recognized boolean %j',
    (value) => {
      withEnv({ ...validEnv, TRUST_CF_CONNECTING_IP: value }, () => {
        expect(validateConfig().TRUST_CF_CONNECTING_IP).toBe(value);
      });
    },
  );

  // Both compose files inject the key unconditionally (`${VAR:-}` in
  // docker-compose.yml, `${VAR:-true}` in deploy/docker-compose.prod.yml), so ""
  // is what a large share of stacks actually pass. Refusing boot on it would
  // break every one of them.
  it.each(['', '   '])('treats a compose-injected empty value (%j) as unset', (value) => {
    withEnv({ ...validEnv, TRUST_CF_CONNECTING_IP: value }, () => {
      expect(() => validateConfig()).not.toThrow();
    });
  });

  it.each(['ture', 'enabled', 'y', 'TRUE!'])(
    'refuses boot on %j, which the runtime would silently read as OFF',
    (value) => {
      withEnv({ ...validEnv, TRUST_CF_CONNECTING_IP: value }, () => {
        expect(() => validateConfig()).toThrow(/TRUST_CF_CONNECTING_IP/);
      });
    },
  );
});

describe('M365_GRAPH_ACTIONS_TOOLS_ENABLED boolean guard (#3374)', () => {
  // Only the FALSY spellings are exercised for the accept case: a truthy value
  // additionally requires APP_ENCRYPTION_KEY_ID and a full executor descriptor,
  // which would test the pairing rule instead of the format guard. The truthy
  // path is covered by the pairing test near the top of this file.
  it.each(['false', '0', 'no', 'off', 'FALSE', ' off '])(
    'accepts the recognized falsy boolean %j',
    (value) => {
      withEnv({ ...validEnv, M365_GRAPH_ACTIONS_TOOLS_ENABLED: value }, () => {
        expect(validateConfig().M365_GRAPH_ACTIONS_TOOLS_ENABLED).toBe(value);
      });
    },
  );

  it.each(['', '   '])('treats a compose-injected empty value (%j) as unset', (value) => {
    withEnv({ ...validEnv, M365_GRAPH_ACTIONS_TOOLS_ENABLED: value }, () => {
      expect(() => validateConfig()).not.toThrow();
    });
  });

  it.each(['ture', 'enabled', 'y'])(
    'refuses boot on %j, which would silently leave the Tier-3 tools dark',
    (value) => {
      withEnv({ ...validEnv, M365_GRAPH_ACTIONS_TOOLS_ENABLED: value }, () => {
        expect(() => validateConfig()).toThrow(/M365_GRAPH_ACTIONS_TOOLS_ENABLED/);
      });
    },
  );

  // The pairing rule now runs during safeParse, so it fires even with NO
  // executor descriptor configured at all — previously the descriptor validator
  // threw first and this exact combination reported a different key. Also pins
  // that a whitespace-only key id does not satisfy the requirement (`.trim()`);
  // APP_ENCRYPTION_KEY_ID carries no .min(1) of its own to catch that.
  it.each(['', '   '])(
    'requires a non-blank APP_ENCRYPTION_KEY_ID (%j) even with no descriptor configured',
    (keyId) => {
      withEnv({ ...validEnv, M365_GRAPH_ACTIONS_TOOLS_ENABLED: 'true' }, () => {
        withoutEnv(
          [
            'M365_GRAPH_ACTIONS_EXECUTOR_URL',
            'M365_CUSTOMER_GRAPH_ACTIONS_CLIENT_ID',
            'M365_GRAPH_ACTIONS_TOOLS_ORG_IDS',
          ],
          () => {
            withEnv({ APP_ENCRYPTION_KEY_ID: keyId }, () => {
              expect(() => validateConfig()).toThrow(/APP_ENCRYPTION_KEY_ID/);
            });
          },
        );
      });
    },
  );
});

describe('BREEZE_ROLE ↔ APP_ENCRYPTION_KEY_ID pairing (wave 3.5b, #4084)', () => {
  it.each(['api', 'worker'])(
    'refuses boot with BREEZE_ROLE=%s and no APP_ENCRYPTION_KEY_ID',
    (role) => {
      withEnv({ ...validEnv, BREEZE_ROLE: role }, () => {
        withoutEnv(['APP_ENCRYPTION_KEY_ID'], () => {
          expect(() => validateConfig()).toThrow(/APP_ENCRYPTION_KEY_ID/);
        });
      });
    },
  );

  it.each(['api', 'worker'])(
    'refuses boot with BREEZE_ROLE=%s and a whitespace-only APP_ENCRYPTION_KEY_ID',
    (role) => {
      withEnv({ ...validEnv, BREEZE_ROLE: role, APP_ENCRYPTION_KEY_ID: '   ' }, () => {
        expect(() => validateConfig()).toThrow(/APP_ENCRYPTION_KEY_ID/);
      });
    },
  );

  it.each(['api', 'worker'])(
    'passes with BREEZE_ROLE=%s when APP_ENCRYPTION_KEY_ID is set',
    (role) => {
      withEnv({ ...validEnv, BREEZE_ROLE: role, APP_ENCRYPTION_KEY_ID: 'current' }, () => {
        expect(() => validateConfig()).not.toThrow();
      });
    },
  );

  it('does not require APP_ENCRYPTION_KEY_ID when BREEZE_ROLE is unset (default "all")', () => {
    withEnv({ ...validEnv }, () => {
      withoutEnv(['BREEZE_ROLE', 'APP_ENCRYPTION_KEY_ID'], () => {
        expect(() => validateConfig()).not.toThrow();
      });
    });
  });

  it('does not require APP_ENCRYPTION_KEY_ID when BREEZE_ROLE=all explicitly', () => {
    withEnv({ ...validEnv, BREEZE_ROLE: 'all' }, () => {
      withoutEnv(['APP_ENCRYPTION_KEY_ID'], () => {
        expect(() => validateConfig()).not.toThrow();
      });
    });
  });
});

describe('BREEZE_INSTANCE_SLOT and BREEZE_REMOTE_TICKET_V3 (#13656 W3a1)', () => {
  it.each(['API-1', 'api/1', 'api_1', '-api', 'a'.repeat(33)])('refuses boot with BREEZE_INSTANCE_SLOT=%j', (slot) => {
    withEnv({ ...validEnv, BREEZE_INSTANCE_SLOT: slot }, () => {
      expect(() => validateConfig()).toThrow(/BREEZE_INSTANCE_SLOT/);
    });
  });

  it('refuses boot with a BREEZE_REMOTE_TICKET_V3 that is not a boolean', () => {
    withEnv({ ...validEnv, BREEZE_REMOTE_TICKET_V3: 'ture' }, () => {
      expect(() => validateConfig()).toThrow(/BREEZE_REMOTE_TICKET_V3/);
    });
  });

  it.each<Record<string, string>>([
    {}, { BREEZE_INSTANCE_SLOT: '', BREEZE_REMOTE_TICKET_V3: '' }, { BREEZE_INSTANCE_SLOT: 'api-1', BREEZE_REMOTE_TICKET_V3: 'true' },
  ])('accepts %j', (env) => {
    withEnv({ ...validEnv, ...env }, () => {
      expect(() => validateConfig()).not.toThrow();
    });
  });
});

describe('BREEZE_API_SLOTS (#13656 W3a2)', () => {
  // #13656 W5b: an API process with slots also needs a proxy list (a loopback one passes whatever the host's networks are).
  const slot1 = { BREEZE_INSTANCE_SLOT: 'api-1', BREEZE_REMOTE_TICKET_V3: 'true', TRUSTED_PROXY_CIDRS: '127.0.0.1/32' };

  it.each<[string, Record<string, string>, RegExp]>([
    ['an invalid name', { ...slot1, BREEZE_API_SLOTS: 'api-1,API-2' }, /must list different slot names/],
    ['a name too long for a tunnel host', { ...slot1, BREEZE_API_SLOTS: `api-1,${'a'.repeat(26)}` }, /must list different slot names/],
    ['a name twice', { ...slot1, BREEZE_API_SLOTS: 'api-1,api-1' }, /must list different slot names/],
    ['a list without this process', { ...slot1, BREEZE_API_SLOTS: 'api-2,api-3' }, /own BREEZE_INSTANCE_SLOT/],
    ['no slot of its own', { BREEZE_REMOTE_TICKET_V3: 'true', BREEZE_API_SLOTS: 'api-1' }, /own BREEZE_INSTANCE_SLOT/],
    ['V3 tickets off', { BREEZE_INSTANCE_SLOT: 'api-1', BREEZE_API_SLOTS: 'api-1,api-2' }, /needs BREEZE_REMOTE_TICKET_V3=true/],
    // #14260: separators the proxy renderer does not split on (it refuses these lists).
    ['a vertical tab between names', { ...slot1, BREEZE_API_SLOTS: 'api-1\u000bapi-2' }, /must list different slot names/],
    ['a no-break space between names', { ...slot1, BREEZE_API_SLOTS: 'api-1\u00a0api-2' }, /must list different slot names/],
    ['only a no-break space', { ...slot1, BREEZE_API_SLOTS: '\u00a0' }, /must list different slot names/],
  ])('refuses boot with %s', (_name, env, message) => {
    withEnv({ ...validEnv, ...env }, () => {
      expect(() => validateConfig()).toThrow(message);
    });
  });

  it.each<Record<string, string>>([
    { BREEZE_API_SLOTS: '' }, { ...slot1, BREEZE_API_SLOTS: 'api-1, api-2' },
    // The worker holds no agent socket, so it needs neither a slot nor tickets.
    { BREEZE_ROLE: 'worker', BREEZE_API_SLOTS: 'api-1,api-2' },
  ])('accepts %j', (env) => {
    withEnv({ ...validEnv, ...env }, () => {
      expect(() => validateConfig()).not.toThrow();
    });
  });
});

describe('BREEZE_API_DRAIN_TOKEN (#14262)', () => {
  // Proxy headers off: the trusted-proxy list rule for slots is tested on its own below.
  const slots = {
    BREEZE_INSTANCE_SLOT: 'api-1', BREEZE_REMOTE_TICKET_V3: 'true', BREEZE_API_SLOTS: 'api-1,api-2',
    TRUST_PROXY_HEADERS: 'false',
  };

  it.each<[string, string]>([
    ['too short to be a secret', 'short-drain-token'],
    ['31 characters', 'a'.repeat(31)],
    ['whitespace inside', `${'a'.repeat(20)} ${'b'.repeat(20)}`],
  ])('refuses boot with a token %s', (_name, token) => {
    withEnv({ ...validEnv, ...slots, BREEZE_API_DRAIN_TOKEN: token }, () => {
      expect(() => validateConfig()).toThrow(/BREEZE_API_DRAIN_TOKEN must be at least 32 characters/);
    });
  });

  it.each<Record<string, string>>([
    { ...slots }, { ...slots, BREEZE_API_DRAIN_TOKEN: '' }, { ...slots, BREEZE_API_DRAIN_TOKEN: 'x'.repeat(32) },
    // One process: the token is never read, and a set one changes nothing (main).
    { BREEZE_API_DRAIN_TOKEN: 'x'.repeat(48) }, { BREEZE_API_DRAIN_TOKEN: 'short' },
  ])('accepts %j', (env) => {
    withEnv({ ...validEnv, ...env }, () => {
      expect(() => validateConfig()).not.toThrow();
    });
  });
});

describe('trusted-proxy list with BREEZE_API_SLOTS (#13656 W5b)', () => {
  const slots = { BREEZE_INSTANCE_SLOT: 'api-1', BREEZE_REMOTE_TICKET_V3: 'true', BREEZE_API_SLOTS: 'api-1,api-2' };

  it('refuses boot for an API process with slots and no proxy list', () => {
    withEnv({ ...validEnv, ...slots, TRUSTED_PROXY_CIDRS: '' }, () => {
      expect(() => validateConfig()).toThrow(/\[proxy-trust\] TRUSTED_PROXY_CIDRS is missing/);
    });
  });

  it('accepts it with a list, or with proxy headers off', () => {
    withEnv({ ...validEnv, ...slots, TRUSTED_PROXY_CIDRS: '127.0.0.1/32' }, () => {
      expect(() => validateConfig()).not.toThrow();
    });
    withEnv({ ...validEnv, ...slots, TRUST_PROXY_HEADERS: 'false' }, () => {
      expect(() => validateConfig()).not.toThrow();
    });
  });

  it('a worker with slots, and a process without them, are not refused for a missing list', () => {
    withEnv({ ...validEnv, BREEZE_ROLE: 'worker', BREEZE_API_SLOTS: 'api-1,api-2', APP_ENCRYPTION_KEY_ID: 'k1' }, () => {
      expect(() => validateConfig()).not.toThrow();
    });
    withEnv({ ...validEnv }, () => {
      expect(() => validateConfig()).not.toThrow();
    });
  });
});

describe('BREEZE_AI_SLOT (#13656 W4d)', () => {
  const slots = { BREEZE_INSTANCE_SLOT: 'api-1', BREEZE_REMOTE_TICKET_V3: 'true', BREEZE_API_SLOTS: 'api-1,api-2', TRUSTED_PROXY_CIDRS: '127.0.0.1/32' };

  it.each<[string, Record<string, string>]>([
    ['a slot that is not listed', { ...slots, BREEZE_AI_SLOT: 'api-3' }],
    ['an invalid name', { ...slots, BREEZE_AI_SLOT: 'API-2' }],
    ['two names', { ...slots, BREEZE_AI_SLOT: 'api-1,api-2' }],
    ['a worker with a slot that is not listed', { BREEZE_ROLE: 'worker', BREEZE_API_SLOTS: 'api-1,api-2', BREEZE_AI_SLOT: 'api-3' }],
    // #14260: padding the proxy renderer does not trim (it refuses these values).
    ['a slot padded by a no-break space', { ...slots, BREEZE_AI_SLOT: '\u00a0api-2' }],
    ['a slot padded by a vertical tab', { ...slots, BREEZE_AI_SLOT: 'api-2\u000b' }],
  ])('refuses boot with %s', (_name, env) => {
    withEnv({ ...validEnv, ...env }, () => {
      expect(() => validateConfig()).toThrow(/BREEZE_AI_SLOT must be one of the slots in BREEZE_API_SLOTS/);
    });
  });

  it.each<Record<string, string>>([
    { ...slots }, { ...slots, BREEZE_AI_SLOT: '' }, { ...slots, BREEZE_AI_SLOT: 'api-2' }, { ...slots, BREEZE_AI_SLOT: ' api-1 ' },
    // With no slots it names nothing and is not read, as on main.
    { BREEZE_AI_SLOT: 'api-3' }, { BREEZE_AI_SLOT: 'NOT A SLOT' }, { BREEZE_API_SLOTS: ' ', BREEZE_AI_SLOT: 'x,y' },
  ])('accepts %j', (env) => {
    withEnv({ ...validEnv, ...env }, () => {
      expect(() => validateConfig()).not.toThrow();
    });
  });
});

describe('BREEZE_ROLE must be a known role', () => {
  it.each(['foo', 'workers', 'api,worker', 'both'])('refuses boot with BREEZE_ROLE=%j', (role) => {
    withEnv({ ...validEnv, BREEZE_ROLE: role }, () => {
      expect(() => validateConfig()).toThrow(/BREEZE_ROLE must be one of all, api or worker/);
    });
  });

  it.each(['', 'all', 'api', 'worker', 'API', ' Worker '])('accepts BREEZE_ROLE=%j', (role) => {
    withEnv({ ...validEnv, BREEZE_ROLE: role }, () => {
      expect(() => validateConfig()).not.toThrow();
    });
  });
});

// `isConfigInitialized()` gates ipAllowlistMode()'s pre-boot fallback. Its unit
// tests mock the whole config module, so without this the predicate itself is
// unexercised — and inverting it (`_config !== undefined`, always true for a
// `null`-initialised singleton) would make getConfig() throw on every pre-boot
// caller while the entire suite stayed green. Needs a fresh module registry
// because the singleton is process-wide and this file boots config ~200 times.
describe('isConfigInitialized (#2896)', () => {
  it('is false before validateConfig() and true after a successful run', async () => {
    vi.resetModules();
    const mod = await import('./validate');
    expect(mod.isConfigInitialized()).toBe(false);
    withEnv(validEnv, () => {
      mod.validateConfig();
    });
    expect(mod.isConfigInitialized()).toBe(true);
  });

  it('stays false when validateConfig() throws on invalid config', async () => {
    vi.resetModules();
    const mod = await import('./validate');
    withEnv({ ...validEnv, DATABASE_URL: 'not-a-postgres-url' }, () => {
      expect(() => mod.validateConfig()).toThrow();
    });
    expect(mod.isConfigInitialized()).toBe(false);
  });
});

describe('IP_ALLOWLIST_ENFORCEMENT_MODE (#2896)', () => {
  it('defaults to enforce when unset', () => {
    withEnv(validEnv, () => {
      withoutEnv(['IP_ALLOWLIST_ENFORCEMENT_MODE'], () => {
        expect(validateConfig().IP_ALLOWLIST_ENFORCEMENT_MODE).toBe('enforce');
      });
    });
  });

  it('carries an explicit off through to the config object', () => {
    withEnv({ ...validEnv, IP_ALLOWLIST_ENFORCEMENT_MODE: 'off' }, () => {
      expect(validateConfig().IP_ALLOWLIST_ENFORCEMENT_MODE).toBe('off');
    });
  });

  // Both compose files map this as `${IP_ALLOWLIST_ENFORCEMENT_MODE:-}`, so the
  // key is ALWAYS injected — as "" for the many operators who never set it.
  // Enforcing the enum without treating "" as unset would refuse boot on every
  // one of those stacks the moment this fix shipped.
  it.each(['', '   '])('treats a compose-injected empty value (%j) as unset', (value) => {
    withEnv({ ...validEnv, IP_ALLOWLIST_ENFORCEMENT_MODE: value }, () => {
      expect(validateConfig().IP_ALLOWLIST_ENFORCEMENT_MODE).toBe('enforce');
    });
  });

  // Before the fix every one of these booted and silently enforced.
  it.each(['Off', 'OFF', 'disabled', 'false', 'no'])(
    'refuses boot on the near-miss value %s',
    (value) => {
      withEnv({ ...validEnv, IP_ALLOWLIST_ENFORCEMENT_MODE: value }, () => {
        expect(() => validateConfig()).toThrow(/IP_ALLOWLIST_ENFORCEMENT_MODE/);
      });
    },
  );
});

// B-W03 (#6157): the stateless MCP era kill switch. Read per request by
// mcpStatelessEnabled() with the envFlag vocabulary; a typo must fail boot
// rather than leave an operator believing they enabled (or disabled) it.
// B-W03 (#6157): CIMD flag + host allowlist.
describe('OAUTH_CIMD_* boot validation', () => {
  it('declares both keys', () => {
    expect(ENV_SCHEMA_KEYS).toContain('OAUTH_CIMD_ENABLED');
    expect(ENV_SCHEMA_KEYS).toContain('OAUTH_CIMD_ALLOWED_HOSTS');
  });
  it('refuses boot on a non-boolean OAUTH_CIMD_ENABLED', () => {
    withEnv({ ...validEnv, OAUTH_CIMD_ENABLED: 'yes please' }, () => {
      expect(() => validateConfig()).toThrow(/OAUTH_CIMD_ENABLED/);
    });
  });
  it('accepts example.com,.example.org', () => {
    withEnv({ ...validEnv, OAUTH_CIMD_ALLOWED_HOSTS: 'example.com,.example.org' }, () => {
      expect(validateConfig().OAUTH_CIMD_ALLOWED_HOSTS).toBe('example.com,.example.org');
    });
  });
  it.each(['https://example.com', 'example.com/path', '*.example.com', 'example.com,,example.org'])(
    'boot rejects a malformed OAUTH_CIMD_ALLOWED_HOSTS entry: %s',
    (value) => {
      withEnv({ ...validEnv, OAUTH_CIMD_ALLOWED_HOSTS: value }, () => {
        expect(() => validateConfig()).toThrow(/OAUTH_CIMD_ALLOWED_HOSTS/);
      });
    },
  );
});

describe('MCP_STATELESS_ENABLED boolean guard', () => {
  it('is declared in the schema', () => {
    expect(ENV_SCHEMA_KEYS).toContain('MCP_STATELESS_ENABLED');
  });
  it.each(['true', 'false', '1', '0', 'on', 'off'])('accepts %s', (value) => {
    withEnv({ ...validEnv, MCP_STATELESS_ENABLED: value }, () => {
      expect(validateConfig().MCP_STATELESS_ENABLED).toBe(value);
    });
  });
  it('refuses boot on a typo', () => {
    withEnv({ ...validEnv, MCP_STATELESS_ENABLED: 'ture' }, () => {
      expect(() => validateConfig()).toThrow(/MCP_STATELESS_ENABLED/);
    });
  });
});

describe('MCP Apps env guard (B-W05 #6159)', () => {
  it('declares MCP_APPS_ENABLED in the schema', () => {
    expect(ENV_SCHEMA_KEYS).toContain('MCP_APPS_ENABLED');
  });
  it('refuses boot on a boolean typo', () => {
    withEnv({ ...validEnv, MCP_APPS_ENABLED: 'ture' }, () => {
      expect(() => validateConfig()).toThrow(/MCP_APPS_ENABLED/);
    });
  });
  it.each(['true', 'false', '1', '0', 'on', 'off'])('accepts MCP_APPS_ENABLED=%s', (value) => {
    withEnv({ ...validEnv, MCP_APPS_ENABLED: value }, () => {
      expect(validateConfig().MCP_APPS_ENABLED).toBe(value);
    });
  });
});

describe('MCP Tasks env guards (B-W06 #6160, D-B55)', () => {
  const intKnobs = ['MCP_TASK_PENDING_POLL_INTERVAL_MS', 'MCP_TASK_POLL_INTERVAL_MS', 'MCP_TASK_TTL_GRACE_MS'];
  it('declares every key in the schema', () => {
    for (const k of ['MCP_TASKS_ENABLED', ...intKnobs]) expect(ENV_SCHEMA_KEYS).toContain(k);
  });
  it('refuses boot on a boolean typo', () => {
    withEnv({ ...validEnv, MCP_TASKS_ENABLED: 'ture' }, () => {
      expect(() => validateConfig()).toThrow(/MCP_TASKS_ENABLED/);
    });
  });
  it.each(['true', 'false', '1', '0', 'on', 'off'])('accepts MCP_TASKS_ENABLED=%s', (value) => {
    withEnv({ ...validEnv, MCP_TASKS_ENABLED: value, MCP_STATELESS_ENABLED: 'true' }, () => {
      expect(validateConfig().MCP_TASKS_ENABLED).toBe(value);
    });
  });
  it.each(intKnobs)('%s accepts a positive integer', (knob) => {
    withEnv({ ...validEnv, [knob]: '15000' }, () => {
      expect(validateConfig()[knob as 'MCP_TASK_POLL_INTERVAL_MS']).toBe('15000');
    });
  });
  it.each(intKnobs.flatMap((k) => ['abc', '1.5', '-3', '0'].map((v) => [k, v] as const)))(
    '%s refuses boot on %s',
    (knob, value) => {
      withEnv({ ...validEnv, [knob]: value }, () => {
        expect(() => validateConfig()).toThrow(new RegExp(knob));
      });
    },
  );

  const tasksWarnings = (env: Record<string, string>): string[] => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    let calls: string[] = [];
    withEnv({ ...validEnv, ...env }, () => {
      expect(() => validateConfig()).not.toThrow();
      calls = warnSpy.mock.calls.map((args) => args[0] as string).filter((msg) => msg.includes('MCP_TASKS_ENABLED'));
    });
    warnSpy.mockRestore();
    return calls;
  };
  it('warns at boot when MCP_TASKS_ENABLED is on without MCP_STATELESS_ENABLED', () => {
    const calls = tasksWarnings({ MCP_TASKS_ENABLED: 'true' });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatch(/MCP_STATELESS_ENABLED/);
    expect(tasksWarnings({ MCP_TASKS_ENABLED: 'on', MCP_STATELESS_ENABLED: 'false' })).toHaveLength(1);
  });
  it('no warning when both are on, or Tasks are off', () => {
    expect(tasksWarnings({ MCP_TASKS_ENABLED: 'true', MCP_STATELESS_ENABLED: 'true' })).toHaveLength(0);
    expect(tasksWarnings({ MCP_TASKS_ENABLED: 'false' })).toHaveLength(0);
    expect(tasksWarnings({})).toHaveLength(0);
  });
});

describe('MCP Tier-3 intent env guards (B-W04 #6158)', () => {
  const intKnobs = [
    'MCP_INTENT_MAX_LIVE_PER_PRINCIPAL',
    'MCP_INTENT_CREATES_PER_HOUR',
    'MCP_INTENT_CREATES_PER_USER_PER_HOUR',
    'MCP_APPROVAL_WAIT_MS',
    'MCP_APPROVAL_WAITS_PER_PRINCIPAL',
  ];
  it('declares every key in the schema', () => {
    for (const k of ['MCP_TIER3_INTENTS_ENABLED', ...intKnobs]) expect(ENV_SCHEMA_KEYS).toContain(k);
  });
  it('refuses boot on a boolean typo', () => {
    withEnv({ ...validEnv, MCP_TIER3_INTENTS_ENABLED: 'ture' }, () => {
      expect(() => validateConfig()).toThrow(/MCP_TIER3_INTENTS_ENABLED/);
    });
  });
  it.each(['true', 'false', '1', '0'])('accepts MCP_TIER3_INTENTS_ENABLED=%s', (value) => {
    withEnv({ ...validEnv, MCP_TIER3_INTENTS_ENABLED: value }, () => {
      expect(validateConfig().MCP_TIER3_INTENTS_ENABLED).toBe(value);
    });
  });
  it.each(intKnobs)('%s accepts a positive integer', (knob) => {
    withEnv({ ...validEnv, [knob]: '15' }, () => {
      expect(validateConfig()[knob as 'MCP_APPROVAL_WAIT_MS']).toBe('15');
    });
  });
  it.each(intKnobs.flatMap((k) => ['abc', '1.5', '-3', '0'].map((v) => [k, v] as const)))(
    '%s refuses boot on %s',
    (knob, value) => {
      withEnv({ ...validEnv, [knob]: value }, () => {
        expect(() => validateConfig()).toThrow(new RegExp(knob));
      });
    },
  );
});

describe('AGENT_AUTO_PROMOTE boolean guard (dead code until #2896)', () => {
  it('accepts an explicit false', () => {
    withEnv({ ...validEnv, AGENT_AUTO_PROMOTE: 'false' }, () => {
      expect(validateConfig().AGENT_AUTO_PROMOTE).toBe('false');
    });
  });

  it('leaves the value unset when unset', () => {
    withEnv(validEnv, () => {
      withoutEnv(['AGENT_AUTO_PROMOTE'], () => {
        expect(validateConfig().AGENT_AUTO_PROMOTE).toBeUndefined();
      });
    });
  });

  // The superRefine rule for this existed all along but never ran, because the
  // key never reached the parser.
  it('refuses boot on a typo that would otherwise parse as truthy', () => {
    withEnv({ ...validEnv, AGENT_AUTO_PROMOTE: 'falze' }, () => {
      expect(() => validateConfig()).toThrow(/AGENT_AUTO_PROMOTE/);
    });
  });
});

// Same guard, same reasoning as AGENT_AUTO_PROMOTE: the value silently governs
// whether signup-abuse detection runs, and an unrecognized value used to read
// as "off" — so ABUSE_SIGNALS_ENABLED=ture switched a HOSTED deployment's
// signup policing off with no error anywhere but one boot log line.
describe('ABUSE_SIGNALS_ENABLED boolean guard', () => {
  it('is declared in the schema, so the superRefine rule actually runs', () => {
    expect(ENV_SCHEMA_KEYS).toContain('ABUSE_SIGNALS_ENABLED');
    expect(buildEnvParseInput({ ABUSE_SIGNALS_ENABLED: 'sentinel' }).ABUSE_SIGNALS_ENABLED).toBe(
      'sentinel',
    );
  });

  it.each(['true', 'false', '1', '0', 'yes', 'no', 'on', 'off', 'FALSE', ' off '])(
    'accepts the recognized boolean %j',
    (value) => {
      withEnv({ ...validEnv, ABUSE_SIGNALS_ENABLED: value }, () => {
        expect(validateConfig().ABUSE_SIGNALS_ENABLED).toBe(value);
      });
    },
  );

  it('leaves the value unset when unset', () => {
    withEnv(validEnv, () => {
      withoutEnv(['ABUSE_SIGNALS_ENABLED'], () => {
        expect(validateConfig().ABUSE_SIGNALS_ENABLED).toBeUndefined();
      });
    });
  });

  // Both compose files map this as `${ABUSE_SIGNALS_ENABLED:-}`, so the key is
  // ALWAYS injected — as "" for every operator who never set it. Refusing boot
  // on "" would take down every one of those stacks.
  it.each(['', '   '])('treats a compose-injected empty value (%j) as unset', (value) => {
    withEnv({ ...validEnv, ABUSE_SIGNALS_ENABLED: value }, () => {
      expect(() => validateConfig()).not.toThrow();
    });
  });

  it.each(['ture', 'enabled', 'disabled', 'TRUE!', 'y'])(
    'refuses boot on the near-miss value %s',
    (value) => {
      withEnv({ ...validEnv, ABUSE_SIGNALS_ENABLED: value }, () => {
        expect(() => validateConfig()).toThrow(/ABUSE_SIGNALS_ENABLED/);
      });
    },
  );
});

// Durable event dispatch (wave 3.5c, #4085). Unlike ABUSE_SIGNALS_ENABLED
// above, an unrecognized EVENT_DISPATCH_MODE or an unknown subscriber id in
// EVENT_DISPATCH_QUEUE_SUBSCRIBERS is a HARD boot refusal, not a
// warn-and-fallback — see the superRefine rule in validate.ts.
describe('EVENT_DISPATCH_MODE / EVENT_DISPATCH_QUEUE_SUBSCRIBERS guard', () => {
  it('is declared in the schema, so the superRefine rule actually runs', () => {
    expect(ENV_SCHEMA_KEYS).toContain('EVENT_DISPATCH_MODE');
    expect(ENV_SCHEMA_KEYS).toContain('EVENT_DISPATCH_QUEUE_SUBSCRIBERS');
    expect(buildEnvParseInput({ EVENT_DISPATCH_MODE: 'sentinel' }).EVENT_DISPATCH_MODE).toBe(
      'sentinel',
    );
    expect(
      buildEnvParseInput({ EVENT_DISPATCH_QUEUE_SUBSCRIBERS: 'sentinel' })
        .EVENT_DISPATCH_QUEUE_SUBSCRIBERS,
    ).toBe('sentinel');
  });

  it.each(['off', 'shadow', 'enforce', 'OFF', ' shadow '])(
    'accepts the recognized mode %j',
    (value) => {
      withEnv({ ...validEnv, EVENT_DISPATCH_MODE: value }, () => {
        expect(() => validateConfig()).not.toThrow();
      });
    },
  );

  it('leaves EVENT_DISPATCH_MODE unset when unset', () => {
    withEnv(validEnv, () => {
      withoutEnv(['EVENT_DISPATCH_MODE'], () => {
        expect(validateConfig().EVENT_DISPATCH_MODE).toBeUndefined();
      });
    });
  });

  // Both compose files map this as `${EVENT_DISPATCH_MODE:-off}`, so an empty
  // string must never refuse boot even though it isn't a literal mode name.
  it.each(['', '   '])('treats a compose-injected empty value (%j) as unset', (value) => {
    withEnv({ ...validEnv, EVENT_DISPATCH_MODE: value }, () => {
      expect(() => validateConfig()).not.toThrow();
    });
  });

  it('refuses boot on an unrecognized EVENT_DISPATCH_MODE typo', () => {
    withEnv({ ...validEnv, EVENT_DISPATCH_MODE: 'enforced' }, () => {
      expect(() => validateConfig()).toThrow(/EVENT_DISPATCH_MODE/);
    });
  });

  it('accepts a csv of known subscriber ids', () => {
    withEnv(
      { ...validEnv, EVENT_DISPATCH_QUEUE_SUBSCRIBERS: 'webhook-delivery,notification-dispatcher' },
      () => {
        expect(() => validateConfig()).not.toThrow();
      },
    );
  });

  it('refuses boot on an unknown subscriber id in the csv', () => {
    withEnv(
      { ...validEnv, EVENT_DISPATCH_QUEUE_SUBSCRIBERS: 'webhook-delivery,not-a-subscriber' },
      () => {
        expect(() => validateConfig()).toThrow(/EVENT_DISPATCH_QUEUE_SUBSCRIBERS/);
      },
    );
  });

  // enforce with an empty cohort degenerates to "everyone stays local" (same
  // as off) — very likely a misconfiguration, but not a boot refusal.
  it('warns but does not throw on enforce with an empty subscriber cohort', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    withEnv({ ...validEnv, EVENT_DISPATCH_MODE: 'enforce' }, () => {
      withoutEnv(['EVENT_DISPATCH_QUEUE_SUBSCRIBERS'], () => {
        expect(() => validateConfig()).not.toThrow();
      });
    });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('EVENT_DISPATCH_QUEUE_SUBSCRIBERS'));
    warn.mockRestore();
  });
});

// Wave 5 Part B (#3827) sub-flag. Same guard, same reasoning as
// AGENT_AUTO_PROMOTE/ABUSE_SIGNALS_ENABLED above: this silently governs
// whether attemptPolicyDecision ever runs, so a typo must be caught at boot
// rather than silently reading as off at the envFlag reader.
// #1374 L4 platform-attestation gate. Same guard, sharper reasoning than the
// siblings above: this flag is a break-glass revert for a CRITICAL-TIER
// approval bypass, and the runtime reader keeps enforcement ON for an
// unrecognized value — so without this boot refusal the ONLY symptom of a typo
// would be an operator who believes they performed a revert and did not.
describe('BREEZE_AUTHENTICATOR_ATTESTATION_ENFORCED boolean guard (#1374)', () => {
  it('is declared in the schema, so the superRefine rule actually runs', () => {
    expect(ENV_SCHEMA_KEYS).toContain('BREEZE_AUTHENTICATOR_ATTESTATION_ENFORCED');
    expect(
      buildEnvParseInput({ BREEZE_AUTHENTICATOR_ATTESTATION_ENFORCED: 'sentinel' })
        .BREEZE_AUTHENTICATOR_ATTESTATION_ENFORCED,
    ).toBe('sentinel');
  });

  it.each(['true', 'false', '1', '0', 'yes', 'no', 'on', 'off', 'FALSE', ' off '])(
    'accepts the recognized boolean %j',
    (value) => {
      withEnv({ ...validEnv, BREEZE_AUTHENTICATOR_ATTESTATION_ENFORCED: value }, () => {
        expect(() => validateConfig()).not.toThrow();
      });
    },
  );

  it.each(['flase', 'enabled', 'ture', 'yolo'])('refuses boot on the typo %j', (value) => {
    withEnv({ ...validEnv, BREEZE_AUTHENTICATOR_ATTESTATION_ENFORCED: value }, () => {
      expect(() => validateConfig()).toThrow(/BREEZE_AUTHENTICATOR_ATTESTATION_ENFORCED/);
    });
  });

  it('leaves the value unset when unset (defaults to enforcing)', () => {
    withEnv(validEnv, () => {
      withoutEnv(['BREEZE_AUTHENTICATOR_ATTESTATION_ENFORCED'], () => {
        expect(validateConfig().BREEZE_AUTHENTICATOR_ATTESTATION_ENFORCED).toBeUndefined();
      });
    });
  });
});

// REMOTE_DESKTOP_FENCE_REQUIRED is required by default; a recognized false value
// is the explicit opt-out. The runtime reader keeps the start fence required for
// an unrecognized value, so a typo must refuse boot rather than leave an
// operator believing they opted out.
describe('REMOTE_DESKTOP_FENCE_REQUIRED boolean guard', () => {
  it('is declared in the schema, so the superRefine rule actually runs', () => {
    expect(ENV_SCHEMA_KEYS).toContain('REMOTE_DESKTOP_FENCE_REQUIRED');
    expect(
      buildEnvParseInput({ REMOTE_DESKTOP_FENCE_REQUIRED: 'sentinel' })
        .REMOTE_DESKTOP_FENCE_REQUIRED,
    ).toBe('sentinel');
  });

  it.each(['true', 'false', '1', '0', 'yes', 'no', 'on', 'off', 'FALSE', ' off '])(
    'accepts the recognized boolean %j',
    (value) => {
      withEnv({ ...validEnv, REMOTE_DESKTOP_FENCE_REQUIRED: value }, () => {
        expect(() => validateConfig()).not.toThrow();
      });
    },
  );

  it.each(['flase', 'enabled', 'ture'])('refuses boot on the typo %j', (value) => {
    withEnv({ ...validEnv, REMOTE_DESKTOP_FENCE_REQUIRED: value }, () => {
      expect(() => validateConfig()).toThrow(/REMOTE_DESKTOP_FENCE_REQUIRED/);
    });
  });
});

describe('BREEZE_AI_AGENTS_POLICY_DECIDE_ENABLED boolean guard', () => {
  it('is declared in the schema, so the superRefine rule actually runs', () => {
    expect(ENV_SCHEMA_KEYS).toContain('BREEZE_AI_AGENTS_POLICY_DECIDE_ENABLED');
    expect(
      buildEnvParseInput({ BREEZE_AI_AGENTS_POLICY_DECIDE_ENABLED: 'sentinel' })
        .BREEZE_AI_AGENTS_POLICY_DECIDE_ENABLED,
    ).toBe('sentinel');
  });

  it.each(['true', 'false', '1', '0', 'yes', 'no', 'on', 'off', 'FALSE', ' off '])(
    'accepts the recognized boolean %j',
    (value) => {
      withEnv({ ...validEnv, BREEZE_AI_AGENTS_POLICY_DECIDE_ENABLED: value }, () => {
        expect(() => validateConfig()).not.toThrow();
      });
    },
  );

  it('leaves the value unset when unset', () => {
    withEnv(validEnv, () => {
      withoutEnv(['BREEZE_AI_AGENTS_POLICY_DECIDE_ENABLED'], () => {
        expect(validateConfig().BREEZE_AI_AGENTS_POLICY_DECIDE_ENABLED).toBeUndefined();
      });
    });
  });

  // Both compose api-env anchors map this as
  // `${BREEZE_AI_AGENTS_POLICY_DECIDE_ENABLED:-false}` — a default-bearing
  // interpolation, so the key reaches the container but the .env.example
  // documents it commented-out. Either way "" must never refuse boot.
  it.each(['', '   '])('treats an empty value (%j) as unset', (value) => {
    withEnv({ ...validEnv, BREEZE_AI_AGENTS_POLICY_DECIDE_ENABLED: value }, () => {
      expect(() => validateConfig()).not.toThrow();
    });
  });

  it.each(['ture', 'enabled', 'disabled', 'TRUE!', 'y'])(
    'refuses boot on the near-miss value %s',
    (value) => {
      withEnv({ ...validEnv, BREEZE_AI_AGENTS_POLICY_DECIDE_ENABLED: value }, () => {
        expect(() => validateConfig()).toThrow(/BREEZE_AI_AGENTS_POLICY_DECIDE_ENABLED/);
      });
    },
  );
});

describe('TOOL_SOURCES_ENABLED boolean guard', () => {
  it('is declared in the schema, so the superRefine rule actually runs', () => {
    expect(ENV_SCHEMA_KEYS).toContain('TOOL_SOURCES_ENABLED');
    expect(
      buildEnvParseInput({ TOOL_SOURCES_ENABLED: 'sentinel' }).TOOL_SOURCES_ENABLED,
    ).toBe('sentinel');
  });

  it.each(['true', 'false', '1', '0', 'yes', 'no', 'on', 'off', 'FALSE', ' off '])(
    'accepts the recognized boolean %j',
    (value) => {
      withEnv({ ...validEnv, TOOL_SOURCES_ENABLED: value }, () => {
        expect(() => validateConfig()).not.toThrow();
      });
    },
  );

  it('leaves the value unset when unset', () => {
    withEnv(validEnv, () => {
      withoutEnv(['TOOL_SOURCES_ENABLED'], () => {
        expect(validateConfig().TOOL_SOURCES_ENABLED).toBeUndefined();
      });
    });
  });

  it.each(['', '   '])('treats an empty value (%j) as unset', (value) => {
    withEnv({ ...validEnv, TOOL_SOURCES_ENABLED: value }, () => {
      expect(() => validateConfig()).not.toThrow();
    });
  });

  it.each(['maybe', 'ture', 'enabled', 'disabled', 'TRUE!', 'y'])(
    'refuses boot on the near-miss value %s',
    (value) => {
      withEnv({ ...validEnv, TOOL_SOURCES_ENABLED: value }, () => {
        expect(() => validateConfig()).toThrow(/TOOL_SOURCES_ENABLED/);
      });
    },
  );
});

describe('FLOWS_ENABLED boolean guard', () => {
  it('is declared in the schema, so the superRefine rule actually runs', () => {
    expect(ENV_SCHEMA_KEYS).toContain('FLOWS_ENABLED');
    expect(buildEnvParseInput({ FLOWS_ENABLED: 'sentinel' }).FLOWS_ENABLED).toBe('sentinel');
  });

  it.each(['true', 'false', '1', '0', 'yes', 'no', 'on', 'off', 'FALSE', ' off ', ''])(
    'accepts %j',
    (value) => {
      withEnv({ ...validEnv, FLOWS_ENABLED: value }, () => {
        expect(() => validateConfig()).not.toThrow();
      });
    },
  );

  it.each(['maybe', 'ture', 'enabled', 'y'])('refuses boot on the near-miss value %s', (value) => {
    withEnv({ ...validEnv, FLOWS_ENABLED: value }, () => {
      expect(() => validateConfig()).toThrow(/FLOWS_ENABLED must be a boolean/);
    });
  });
});

describe('LEARNED_NETWORKS_INGEST_ENABLED boolean guard', () => {
  it('is declared in the schema, so the superRefine rule actually runs', () => {
    expect(ENV_SCHEMA_KEYS).toContain('LEARNED_NETWORKS_INGEST_ENABLED');
    expect(buildEnvParseInput({ LEARNED_NETWORKS_INGEST_ENABLED: 'sentinel' }).LEARNED_NETWORKS_INGEST_ENABLED).toBe('sentinel');
  });

  it.each(['true', 'false', '1', '0', 'yes', 'no', 'on', 'off', 'FALSE', ' off ', ''])(
    'accepts %j',
    (value) => {
      withEnv({ ...validEnv, LEARNED_NETWORKS_INGEST_ENABLED: value }, () => {
        expect(() => validateConfig()).not.toThrow();
      });
    },
  );

  it.each(['maybe', 'ture', 'enabled', 'y'])('refuses boot on the near-miss value %s', (value) => {
    withEnv({ ...validEnv, LEARNED_NETWORKS_INGEST_ENABLED: value }, () => {
      expect(() => validateConfig()).toThrow(/LEARNED_NETWORKS_INGEST_ENABLED must be a boolean/);
    });
  });
});

describe('FLOW_APPROVAL_TTL_HOURS range guard (#5219)', () => {
  it('is declared in the schema, so the superRefine rule actually runs', () => {
    expect(ENV_SCHEMA_KEYS).toContain('FLOW_APPROVAL_TTL_HOURS');
    expect(buildEnvParseInput({ FLOW_APPROVAL_TTL_HOURS: 'sentinel' }).FLOW_APPROVAL_TTL_HOURS).toBe('sentinel');
  });

  it.each(['1', '24', '168', ' 72 ', ''])('accepts %j', (value) => {
    withEnv({ ...validEnv, FLOW_APPROVAL_TTL_HOURS: value }, () => {
      expect(() => validateConfig()).not.toThrow();
    });
  });

  it.each(['0', '169', '-1', '2.5', 'day'])('refuses boot on %j', (value) => {
    withEnv({ ...validEnv, FLOW_APPROVAL_TTL_HOURS: value }, () => {
      expect(() => validateConfig()).toThrow(/FLOW_APPROVAL_TTL_HOURS must be an integer between 1 and 168/);
    });
  });
});

describe.each([
  ['FLOW_MAX_RUNNING_PER_OWNER', 1, 500, ['1', '20', '500', ' 64 ', ''], ['0', '501', '-1', '2.5', 'lots']],
  ['FLOW_RUN_RETENTION_DAYS', 7, 3650, ['7', '90', '3650', ' 30 ', ''], ['6', '0', '3651', '-1', '1.5', 'forever']],
  ['FLOW_WEBHOOK_RATE_PER_MINUTE', 1, 6000, ['1', '120', '6000', ' 60 ', ''], ['0', '6001', '-1', '2.5', 'fast']],
  ['FLOW_WEBHOOK_DELIVERY_RETENTION_DAYS', 1, 365, ['1', '30', '365', ' 7 ', ''], ['0', '366', '-1', '1.5', 'forever']],
  ['FLOW_FOREACH_MAX_PARALLEL', 1, 10, ['1', '5', '10', ' 3 ', ''], ['0', '11', '-1', '2.5', 'many']],
] as const)('%s range guard (#5219 A8)', (key, min, max, accepted, refused) => {
  it('is declared in the schema, so the superRefine rule actually runs', () => {
    expect(ENV_SCHEMA_KEYS).toContain(key);
    expect(buildEnvParseInput({ [key]: 'sentinel' })[key]).toBe('sentinel');
  });

  it.each(accepted)('accepts %j', (value) => {
    withEnv({ ...validEnv, [key]: value }, () => {
      expect(() => validateConfig()).not.toThrow();
    });
  });

  it.each(refused)('refuses boot on %j', (value) => {
    withEnv({ ...validEnv, [key]: value }, () => {
      expect(() => validateConfig()).toThrow(new RegExp(`${key} must be an integer between ${min} and ${max}`));
    });
  });
});

describe('TOOL_SOURCES_ALLOW_PRIVATE_EGRESS boolean guard + hosted refusal', () => {
  it('is declared in the schema, so the superRefine rule actually runs', () => {
    expect(ENV_SCHEMA_KEYS).toContain('TOOL_SOURCES_ALLOW_PRIVATE_EGRESS');
    expect(
      buildEnvParseInput({ TOOL_SOURCES_ALLOW_PRIVATE_EGRESS: 'sentinel' }).TOOL_SOURCES_ALLOW_PRIVATE_EGRESS,
    ).toBe('sentinel');
  });

  it.each(['true', 'false', '1', '0', 'yes', 'no', 'on', 'off', 'FALSE', ' off '])(
    'accepts the recognized boolean %j on a self-hosted deployment',
    (value) => {
      withEnv({ ...validEnv, IS_HOSTED: 'false', TOOL_SOURCES_ALLOW_PRIVATE_EGRESS: value }, () => {
        expect(() => validateConfig()).not.toThrow();
      });
    },
  );

  it('leaves the value unset when unset', () => {
    withEnv(validEnv, () => {
      withoutEnv(['TOOL_SOURCES_ALLOW_PRIVATE_EGRESS'], () => {
        expect(validateConfig().TOOL_SOURCES_ALLOW_PRIVATE_EGRESS).toBeUndefined();
      });
    });
  });

  it.each(['maybe', 'ture', 'enabled', 'disabled', 'TRUE!', 'y'])(
    'refuses boot on the near-miss value %s',
    (value) => {
      withEnv({ ...validEnv, IS_HOSTED: 'false', TOOL_SOURCES_ALLOW_PRIVATE_EGRESS: value }, () => {
        expect(() => validateConfig()).toThrow(/TOOL_SOURCES_ALLOW_PRIVATE_EGRESS/);
      });
    },
  );

  it('refuses TOOL_SOURCES_ALLOW_PRIVATE_EGRESS=true when IS_HOSTED=true', () => {
    withEnv({ ...validEnv, IS_HOSTED: 'true', TOOL_SOURCES_ALLOW_PRIVATE_EGRESS: 'true' }, () => {
      expect(() => validateConfig()).toThrow(/hosted/);
    });
  });

  it('allows TOOL_SOURCES_ALLOW_PRIVATE_EGRESS=true when IS_HOSTED=false', () => {
    withEnv({ ...validEnv, IS_HOSTED: 'false', TOOL_SOURCES_ALLOW_PRIVATE_EGRESS: 'true' }, () => {
      expect(() => validateConfig()).not.toThrow();
    });
  });
});

describe('M365_TENANT_SYNC_ENABLED + sync knobs (wave 04)', () => {
  it('declares every sync key in the schema so buildEnvParseInput sees it', () => {
    expect(ENV_SCHEMA_KEYS).toContain('M365_TENANT_SYNC_ENABLED');
    expect(ENV_SCHEMA_KEYS).toContain('M365_SYNC_CONCURRENCY');
    expect(ENV_SCHEMA_KEYS).toContain('M365_SYNC_MAX_BACKLOG');
    expect(ENV_SCHEMA_KEYS).toContain('M365_SYNC_TICK_BATCH');
  });

  it('refuses boot on a non-boolean M365_TENANT_SYNC_ENABLED (a typo must not read as OFF)', () => {
    withEnv({ ...validEnv, M365_TENANT_SYNC_ENABLED: 'tru' }, () => {
      expect(() => validateConfig()).toThrow(/M365_TENANT_SYNC_ENABLED must be a boolean/);
    });
  });

  it('accepts every recognised boolean spelling', () => {
    for (const raw of ['true', 'false', '1', '0', 'yes', 'no', 'on', 'off']) {
      withEnv({ ...validEnv, M365_TENANT_SYNC_ENABLED: raw }, () => {
        expect(() => validateConfig()).not.toThrow();
      });
    }
  });

  it('refuses boot on a non-integer sync knob', () => {
    withEnv({ ...validEnv, M365_SYNC_TICK_BATCH: 'lots' }, () => {
      expect(() => validateConfig()).toThrow(/M365_SYNC_TICK_BATCH/);
    });
  });
});

describe('execution-plane env (W01): BREEZE_REGION / BREEZE_AI_WORKSPACE_ENABLED / ARTIFACT_*', () => {
  const KEYS = [
    'BREEZE_REGION',
    'BREEZE_AI_WORKSPACE_ENABLED',
    'ARTIFACT_BLOB_BACKEND',
    'ARTIFACT_S3_ENDPOINT_EU', 'ARTIFACT_S3_ENDPOINT_US',
    'ARTIFACT_S3_BUCKET_EU', 'ARTIFACT_S3_BUCKET_US',
    'ARTIFACT_S3_REGION_EU', 'ARTIFACT_S3_REGION_US',
    'ARTIFACT_S3_ACCESS_KEY', 'ARTIFACT_S3_SECRET_KEY',
    'ARTIFACT_S3_SSE',
  ] as const;

  it.each(KEYS)('declares %s in the env schema', (key) => {
    expect(ENV_SCHEMA_KEYS).toContain(key);
    expect(buildEnvParseInput({ [key]: 'sentinel' })[key]).toBe('sentinel');
  });

  it('refuses an unrecognised BREEZE_REGION', () => {
    withEnv({ ...validEnv, BREEZE_REGION: 'mars' }, () => {
      expect(() => validateConfig()).toThrow(/BREEZE_REGION/);
    });
  });

  it('accepts BREEZE_REGION=eu and BREEZE_REGION=us', () => {
    withEnv({ ...validEnv, BREEZE_REGION: 'eu' }, () => {
      expect(() => validateConfig()).not.toThrow();
    });
    withEnv({ ...validEnv, BREEZE_REGION: 'us' }, () => {
      expect(() => validateConfig()).not.toThrow();
    });
  });

  it('refuses a non-boolean BREEZE_AI_WORKSPACE_ENABLED', () => {
    withEnv({ ...validEnv, BREEZE_AI_WORKSPACE_ENABLED: 'ture' }, () => {
      expect(() => validateConfig()).toThrow(/BREEZE_AI_WORKSPACE_ENABLED/);
    });
  });

  it('refuses ARTIFACT_BLOB_BACKEND=db (not available in v1) and any other non-s3 value', () => {
    withEnv({ ...validEnv, ARTIFACT_BLOB_BACKEND: 'db' }, () => {
      expect(() => validateConfig()).toThrow(/ARTIFACT_BLOB_BACKEND/);
    });
    withEnv({ ...validEnv, ARTIFACT_BLOB_BACKEND: 'gcs' }, () => {
      expect(() => validateConfig()).toThrow(/ARTIFACT_BLOB_BACKEND/);
    });
    withEnv({ ...validEnv, ARTIFACT_BLOB_BACKEND: 's3' }, () => {
      expect(() => validateConfig()).not.toThrow();
    });
    withEnv({ ...validEnv, ARTIFACT_BLOB_BACKEND: '' }, () => {
      expect(() => validateConfig()).not.toThrow();
    });
  });

  it('when the workspace flag is on and hosted, requires a bucket for the deployment region', () => {
    const base = {
      ...validEnv,
      IS_HOSTED: 'true',
      BREEZE_AI_AGENTS_ENABLED: 'true',
      BREEZE_AI_WORKSPACE_ENABLED: 'true',
      BREEZE_REGION: 'eu',
    };
    withoutEnv(
      ['S3_BUCKET', 'S3_ACCESS_KEY', 'S3_SECRET_KEY', 'ARTIFACT_S3_BUCKET_EU', 'ARTIFACT_S3_ACCESS_KEY', 'ARTIFACT_S3_SECRET_KEY'],
      () => {
        withEnv(base, () => {
          expect(() => validateConfig()).toThrow(/ARTIFACT_S3_BUCKET_EU/);
        });
        withEnv({ ...base, ARTIFACT_S3_BUCKET_EU: 'bucket', ARTIFACT_S3_ACCESS_KEY: 'k', ARTIFACT_S3_SECRET_KEY: 's' }, () => {
          expect(() => validateConfig()).not.toThrow();
        });
      },
    );
  });

  it('refuses boot when TUNNEL_ORIGIN_TEMPLATE shares the app registrable domain', () => {
    withEnv({ ...validEnv, PUBLIC_APP_URL: 'https://us.breeze-app.test', TUNNEL_ORIGIN_TEMPLATE: 'https://{id}.tunnel.breeze-app.test' }, () => {
      expect(() => validateConfig()).toThrow(/TUNNEL_ORIGIN_TEMPLATE/);
    });
  });

  it('boots with a tunnel template on a separate registrable domain', () => {
    withEnv({
      ...validEnv, PUBLIC_APP_URL: 'https://us.breeze-app.test',
      TUNNEL_ORIGIN_TEMPLATE: 'https://{id}.us.breezetunnel.test', TUNNEL_FRAME_ANCESTOR: 'https://us.breeze-app.test',
    }, () => {
      expect(() => validateConfig()).not.toThrow();
    });
  });

  describe('tunnel origin separation with a desktop app origin in CORS_ALLOWED_ORIGINS', () => {
    const tunnelProdEnv = {
      ...validEnv,
      NODE_ENV: 'production',
      TRUST_PROXY_HEADERS: 'true',
      EVENT_PERMISSION_EPOCH_MODE: 'enforce',
      PUBLIC_APP_URL: 'https://app.example.com',
      TUNNEL_ORIGIN_TEMPLATE: 'https://{id}.tunnel.example.net',
      TUNNEL_FRAME_ANCESTOR: 'https://app.example.com',
    };

    it('boots in production with tauri://localhost in CORS_ALLOWED_ORIGINS', () => {
      withEnv({ ...tunnelProdEnv, CORS_ALLOWED_ORIGINS: 'https://app.example.com,tauri://localhost' }, () => {
        expect(() => validateConfig()).not.toThrow();
      });
    });

    it('still refuses boot in production with http://localhost in CORS_ALLOWED_ORIGINS', () => {
      withEnv({ ...tunnelProdEnv, CORS_ALLOWED_ORIGINS: 'https://app.example.com,http://localhost:4321' }, () => {
        expect(() => validateConfig()).toThrow(/cannot verify separation from CORS_ALLOWED_ORIGINS entry "http:\/\/localhost:4321"/);
      });
    });
  });
});

// #7640: compose maps these as `${VAR:-}`, so the key is always injected, as ''
// when the operator left it unset. '' must behave exactly like "not set".
describe('empty-string compose passthrough (#7640)', () => {
  it('treats empty PARTNER_HOOKS_URL, MCP_LLM_PROVIDER and MCP_LLM_BASE_URL as unset', () => {
    withEnv({ ...validEnv, PARTNER_HOOKS_URL: '', MCP_LLM_PROVIDER: '', MCP_LLM_BASE_URL: '' }, () => {
      const config = validateConfig();
      expect(config.PARTNER_HOOKS_URL).toBeUndefined();
      expect(config.MCP_LLM_PROVIDER).toBe('anthropic');
      expect(config.MCP_LLM_BASE_URL).toBeUndefined();
    });
  });

  it('still refuses a malformed PARTNER_HOOKS_URL / MCP_LLM_BASE_URL / MCP_LLM_PROVIDER', () => {
    withEnv({ ...validEnv, PARTNER_HOOKS_URL: 'not-a-url' }, () => {
      expect(() => validateConfig()).toThrow(/PARTNER_HOOKS_URL/);
    });
    withEnv({ ...validEnv, MCP_LLM_BASE_URL: 'not-a-url' }, () => {
      expect(() => validateConfig()).toThrow(/MCP_LLM_BASE_URL/);
    });
    withEnv({ ...validEnv, MCP_LLM_PROVIDER: 'bogus' }, () => {
      expect(() => validateConfig()).toThrow(/MCP_LLM_PROVIDER/);
    });
  });

  it('still requires MCP_LLM_BASE_URL when provider is openai-compatible and the base URL is empty', () => {
    withEnv({ ...validEnv, IS_HOSTED: 'false', MCP_LLM_PROVIDER: 'openai-compatible', MCP_LLM_BASE_URL: '', MCP_LLM_MODEL: 'm' }, () => {
      expect(() => validateConfig()).toThrow(/MCP_LLM_BASE_URL is required/);
    });
  });
});

// #9700: INTERNAL_SERVICE_CIDRS exempts the in-cluster plain-HTTP hop from
// FORCE_HTTPS. It must name a private network — a public or all-addresses range
// would let internet clients claim the internal exemption.
describe('INTERNAL_SERVICE_CIDRS validation (#9700)', () => {
  it('accepts the compose bridge subnet', () => {
    withEnv({ ...validEnv, INTERNAL_SERVICE_CIDRS: '172.31.0.0/24' }, () => {
      expect(() => validateConfig()).not.toThrow();
    });
  });

  it('accepts unset (exemption disabled)', () => {
    withEnv({ ...validEnv, INTERNAL_SERVICE_CIDRS: '' }, () => {
      expect(() => validateConfig()).not.toThrow();
    });
  });

  it.each(['0.0.0.0/0', '::/0', '203.0.113.0/24', 'not-a-cidr', '172.31.0.0/99', '10.0.0.0/1', '172.16.0.0/8', 'fc00::/1'])(
    'refuses %j',
    (entry) => {
      withEnv({ ...validEnv, INTERNAL_SERVICE_CIDRS: `172.31.0.0/24,${entry}` }, () => {
        expect(() => validateConfig()).toThrow(/INTERNAL_SERVICE_CIDRS/);
      });
    },
  );

  it('refuses an INTERNAL_API_HOSTS entry that is not a bare host[:port]', () => {
    withEnv({ ...validEnv, INTERNAL_SERVICE_CIDRS: '172.31.0.0/24', INTERNAL_API_HOSTS: 'http://api:3001/x' }, () => {
      expect(() => validateConfig()).toThrow(/INTERNAL_API_HOSTS/);
    });
  });
});

// #3363: EMAIL_REPLY_TO is checked at boot, but never refuses it. A bad value is
// ignored by the mail service, so the boot warning is the operator's one signal.
describe('EMAIL_REPLY_TO (#3363)', () => {
  const replyToWarnings = (spy: { mock: { calls: unknown[][] } }): string[] =>
    spy.mock.calls
      .flat()
      .filter((m): m is string => typeof m === 'string' && m.includes('EMAIL_REPLY_TO'));

  it('is declared in the env schema', () => {
    expect(ENV_SCHEMA_KEYS).toContain('EMAIL_REPLY_TO');
  });

  it.each(['', 'support@example.com'])('boots with no warning for %j', (value) => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    withEnv({ ...validEnv, EMAIL_REPLY_TO: value }, () => {
      expect(() => validateConfig()).not.toThrow();
      expect(replyToWarnings(warnSpy)).toHaveLength(0);
    });
    warnSpy.mockRestore();
  });

  it.each(['not-an-email', 'support@example.com, other@example.com', 'Support <support@example.com>'])(
    'boots, and warns once without echoing the value, for %j',
    (value) => {
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      withEnv({ ...validEnv, EMAIL_REPLY_TO: value }, () => {
        expect(() => validateConfig()).not.toThrow();
        const w = replyToWarnings(warnSpy);
        expect(w).toHaveLength(1);
        expect(w[0]).toContain('ignored');
        expect(w[0]).not.toContain(value);
      });
      warnSpy.mockRestore();
    },
  );
});
