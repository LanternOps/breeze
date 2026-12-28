import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';

const dbState = vi.hoisted(() => ({ rows: [] as unknown[] }));

function chain(result: () => unknown) {
  const c: Record<string, unknown> = {};
  for (const m of ['from', 'where', 'limit', 'set', 'orderBy']) c[m] = vi.fn(() => c);
  (c as { then: unknown }).then = (resolve: (v: unknown) => unknown, reject: (e: unknown) => unknown) =>
    Promise.resolve(result()).then(resolve, reject);
  return c;
}

// The product readers below load their row through `db`; it answers with dbState.rows.
vi.mock('../db', () => ({
  db: {
    select: vi.fn(() => chain(() => dbState.rows)),
    update: vi.fn(() => chain(() => undefined)),
  },
  withSystemDbAccessContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
  runOutsideDbContext: vi.fn((fn: () => unknown) => fn()),
  getCurrentDbAccessContext: vi.fn(() => null),
}));
vi.mock('./auditEvents', () => ({ writeAuditEventAsync: vi.fn(), requestLikeFromSnapshot: vi.fn() }));

import {
  encryptedColumnRegistry,
  reencryptRegisteredSecrets,
  type EncryptedColumnSpec,
} from './encryptedColumnRegistry';
import { decryptForColumn, decryptSecret, encryptSecret } from './secretCrypto';
import { decryptMfaTotpSecret, encryptMfaTotpSecret } from './mfaSecretCrypto';
import { signBytesWithActiveKey } from './manifestSigning';
import { getSupersededStripeCredential } from './stripeCredentialArchive';
import { decryptConnectionKey } from './googleHelpers';
import { openUnifiKey } from './unifi/unifiKeyService';

/**
 * Every durable column sealed with the general application key must be
 * re-sealed by the rotation walker, with the same AAD its writer used, so that
 * after the old key is removed every row still opens through its real reader.
 */

const ENV_KEYS = [
  'APP_ENCRYPTION_KEY',
  'APP_ENCRYPTION_KEY_ID',
  'APP_ENCRYPTION_KEYRING',
  'JWT_SECRET',
  'SESSION_SECRET',
  'ENABLE_AAD_V3',
] as const;
const originalEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));

function setEnv(env: Partial<Record<(typeof ENV_KEYS)[number], string>> = {}) {
  for (const key of ENV_KEYS) delete process.env[key];
  Object.assign(process.env, env);
}

// Throwaway key material generated for these tests only.
const OLD = { APP_ENCRYPTION_KEY: 'test-old-key-material', APP_ENCRYPTION_KEY_ID: 'old' };
const ROTATING = {
  APP_ENCRYPTION_KEY: 'test-new-key-material',
  APP_ENCRYPTION_KEY_ID: 'new',
  APP_ENCRYPTION_KEYRING: JSON.stringify({ old: 'test-old-key-material', new: 'test-new-key-material' }),
};
/** The old key is gone: only the new one is configured. */
const RETIRED = { APP_ENCRYPTION_KEY: 'test-new-key-material', APP_ENCRYPTION_KEY_ID: 'new' };

const ROW_ID = '55555555-5555-4555-8555-555555555555';
const silent = { log: vi.fn(), warn: vi.fn(), error: vi.fn() };

function registered(table: string, column: string): EncryptedColumnSpec {
  const spec = encryptedColumnRegistry.find((s) => s.table === table && s.column === column);
  expect(spec, `${table}.${column} missing from encryptedColumnRegistry`).toBeDefined();
  return spec!;
}

/** Runs the walker in apply mode over one row and returns what it wrote. */
async function walkOneRow(spec: EncryptedColumnSpec, value: unknown, options: { allowUnprovenMfaKey?: boolean } = {}) {
  const dialect = new PgDialect();
  const written: unknown[] = [];
  const executor = {
    execute: vi.fn(async (query: any) => {
      const compiled = dialect.sqlToQuery(query);
      if (compiled.sql.includes('to_regclass')) return [{ present: true }];
      if (/^\s*UPDATE/i.test(compiled.sql)) {
        written.push(compiled.params[0]);
        return [{ updated: 1 }];
      }
      // A batch read: the one row on the first page (lastId is the zero id), then nothing.
      return compiled.params.includes('00000000-0000-0000-0000-000000000000') ? [{ id: ROW_ID, value }] : [];
    }),
  };
  // First run after the key switch: nothing is under the new key id yet.
  const stats = await reencryptRegisteredSecrets({ dryRun: false, executor, registry: [spec], logger: silent, allowUnprovenActiveKey: true, ...options });
  return { stats, written: written[0] as string | undefined };
}

interface Location {
  table: string;
  column: string;
  /** The AAD the column's writer passes to encryptSecret, if any. */
  writerAad?: string;
  /** The value sealed into the row (default: a synthetic secret string). */
  plaintext?: string;
  /**
   * Opens the stored value. Where the product has a reader function that can
   * run here, this calls it; otherwise it repeats the reader's call. Returns
   * what the reader produced from the value.
   */
  read: (value: string) => string | null | Promise<string | null>;
  shape: Partial<EncryptedColumnSpec>;
}

/** A synthetic Ed25519 seed, generated per run: the signing reader needs a real one. */
const SYNTHETIC_SEED = Buffer.from(Array.from({ length: 32 }, (_, i) => (i * 7 + 3) % 256)).toString('base64');

const LOCATIONS: Location[] = [
  {
    table: 'manifest_signing_keys',
    column: 'private_key_enc',
    plaintext: SYNTHETIC_SEED,
    // The product reader: signs with the active row's seed.
    read: async (v) => {
      dbState.rows = [{ keyId: 'k-synthetic', publicKeyB64: '', privateKeyEnc: v, createdAt: new Date() }];
      const { signature } = await signBytesWithActiveKey(Buffer.from('synthetic-manifest'));
      return signature.length > 0 ? SYNTHETIC_SEED : null;
    },
    shape: { kind: 'text' },
  },
  {
    table: 'm365_connections',
    column: 'client_secret',
    read: (v) => decryptForColumn('m365_connections', 'client_secret', v),
    shape: { kind: 'text' },
  },
  {
    table: 'google_workspace_connections',
    column: 'service_account_key',
    read: (v) => decryptConnectionKey({ serviceAccountKey: v } as never),
    shape: { kind: 'text' },
  },
  {
    table: 'unifi_collectors',
    column: 'local_api_key_encrypted',
    writerAad: 'unifi_collectors.local_api_key_encrypted',
    read: (v) => decryptForColumn('unifi_collectors', 'local_api_key_encrypted', v),
    shape: { kind: 'text', alwaysAad: true },
  },
  {
    // Moved out of unifi_integrations.api_key_encrypted (unused since #12279); keeps that tag.
    table: 'unifi_integration_keys',
    column: 'api_key_encrypted',
    writerAad: 'unifi_integrations.api_key_encrypted',
    read: (v) => openUnifiKey(v),
    shape: { kind: 'text', alwaysAad: true, aadTag: 'unifi_integrations.api_key_encrypted' },
  },
  {
    // Unused legacy column, re-sealed until it is dropped: the drop copies a key that exists only here.
    table: 'unifi_integrations',
    column: 'api_key_encrypted',
    writerAad: 'unifi_integrations.api_key_encrypted',
    read: (v) => openUnifiKey(v),
    shape: { kind: 'text', alwaysAad: true },
  },
  {
    table: 'huntress_integrations',
    column: 'account_key_encrypted',
    writerAad: 'huntress_integrations.account_key_encrypted',
    read: (v) => decryptForColumn('huntress_integrations', 'account_key_encrypted', v),
    shape: { kind: 'text', alwaysAad: true },
  },
  {
    table: 's1_org_mappings',
    column: 'registration_token',
    writerAad: 's1_org_mappings.registration_token',
    read: (v) => decryptForColumn('s1_org_mappings', 'registration_token', v),
    shape: { kind: 'text', alwaysAad: true },
  },
  {
    // Archived copies of stripe_connect_accounts.api_key, kept for the dispute window.
    table: 'stripe_connect_credentials',
    column: 'api_key',
    // The product reader for the dispute-window credential.
    read: async (v) => {
      dbState.rows = [{ id: 'cred-1', partnerId: 'p1', stripeAccountId: 'acct_1', apiKey: v, generation: 1, erasedAt: null }];
      await getSupersededStripeCredential('cred-1', { reason: 'test' });
      return decryptSecret(v);
    },
    shape: { kind: 'text', aadTag: 'stripe_connect_accounts.api_key' },
  },
  {
    // Workspace extension SMB credential, sealed through the extension host's encryptForColumn.
    table: 'workspace_sources',
    column: 'credential_enc',
    writerAad: 'workspace_sources.credential_enc',
    read: (v) => decryptForColumn('workspace_sources', 'credential_enc', v),
    shape: { kind: 'text', alwaysAad: true },
  },
];

describe('rotation walker covers every durable general-key column', () => {
  beforeEach(() => setEnv());
  afterEach(() => {
    for (const key of ENV_KEYS) {
      const value = originalEnv[key];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  for (const loc of LOCATIONS) {
    it(`${loc.table}.${loc.column}: sealed under an old key id, re-sealed by the walker, opens under the new key alone`, async () => {
      const spec = registered(loc.table, loc.column);
      expect(spec).toMatchObject(loc.shape);

      const plaintext = loc.plaintext ?? 'synthetic-secret-value';
      setEnv(OLD);
      const sealed = encryptSecret(plaintext, loc.writerAad ? { aad: loc.writerAad } : {})!;
      expect(sealed.startsWith('enc:v2:old:') || sealed.startsWith('enc:v3:old:')).toBe(true);

      setEnv(ROTATING);
      const { stats, written } = await walkOneRow(spec, sealed);
      expect(stats.errors).toEqual([]);
      expect(stats.updated).toBe(1);
      expect(written!.startsWith('enc:v2:new:') || written!.startsWith('enc:v3:new:')).toBe(true);

      setEnv(RETIRED);
      expect(await loc.read(written!)).toBe(plaintext);
    });
  }

  it('the archived Stripe key keeps the live column AAD when the live value was already bound', async () => {
    const spec = registered('stripe_connect_credentials', 'api_key');
    setEnv(OLD);
    const sealed = encryptSecret('synthetic-stripe-key', { aad: 'stripe_connect_accounts.api_key' })!;
    setEnv(ROTATING);
    const { stats, written } = await walkOneRow(spec, sealed);
    expect(stats.errors).toEqual([]);
    expect(written).toMatch(/^enc:v3:new:/);
    setEnv(RETIRED);
    expect(decryptSecret(written!, { aad: 'stripe_connect_accounts.api_key' })).toBe('synthetic-stripe-key');
  });

  describe('users.mfa_secret legacy rows sealed with the general key', () => {
    for (const writerAad of [undefined, 'users.mfa_secret']) {
      it(`a ${writerAad ? 'bound' : 'plain'} legacy value is rewrapped to the MFA key, and opens with no general key`, async () => {
        const spec = registered('users', 'mfa_secret');
        expect(spec).toMatchObject({ kind: 'text', ownKey: 'mfa' });

        setEnv(OLD);
        const legacy = encryptSecret('JBSWY3DPEHPK3PXP', writerAad ? { aad: writerAad } : {})!;
        setEnv(ROTATING);
        // No value under the MFA key exists here to prove it against; the
        // operator's explicit option stands in (encryptedColumnMfaRewrap.test.ts).
        const { stats, written } = await walkOneRow(spec, legacy, { allowUnprovenMfaKey: true });
        expect(stats.errors).toEqual([]);
        expect(stats.updated).toBe(1);
        expect(written).toMatch(/^mfa:v1:/);

        setEnv({ APP_ENCRYPTION_KEY: 'unrelated-key-material', APP_ENCRYPTION_KEY_ID: 'other' });
        expect(decryptMfaTotpSecret(written!)).toBe('JBSWY3DPEHPK3PXP');
      });
    }

    it('a value already under the MFA key is left alone', async () => {
      const spec = registered('users', 'mfa_secret');
      setEnv(ROTATING);
      const own = encryptMfaTotpSecret('JBSWY3DPEHPK3PXP')!;
      const { stats, written } = await walkOneRow(spec, own);
      expect(stats.errors).toEqual([]);
      expect(stats.changed).toBe(0);
      expect(written).toBeUndefined();
    });
  });

  describe('bound values are re-sealed with their binding whatever ENABLE_AAD_V3 says', () => {
    it('trust_signing_keys.private_key_enc (writer always passes AAD) is re-sealed, not reported as an error', async () => {
      const spec = registered('trust_signing_keys', 'private_key_enc');
      setEnv(OLD);
      const sealed = encryptSecret('{"kty":"EC","synthetic":true}', { aad: 'trust_signing_keys.private_key_enc' })!;
      setEnv(ROTATING); // ENABLE_AAD_V3 unset
      const { stats, written } = await walkOneRow(spec, sealed);
      expect(stats.errors).toEqual([]);
      expect(stats.updated).toBe(1);
      setEnv(RETIRED);
      expect(decryptForColumn('trust_signing_keys', 'private_key_enc', written!)).toBe('{"kty":"EC","synthetic":true}');
    });

    it('a bound value in a column-bound column keeps its binding with the flag off', async () => {
      const spec = registered('stripe_connect_accounts', 'api_key');
      setEnv(OLD);
      const sealed = encryptSecret('synthetic-live-key', { aad: 'stripe_connect_accounts.api_key' })!;
      setEnv(ROTATING);
      const { stats, written } = await walkOneRow(spec, sealed);
      expect(stats.errors).toEqual([]);
      expect(written).toMatch(/^enc:v3:new:/);
    });

    it('an unbound value in a column-bound column stays unbound with the flag off, so readers without AAD keep working', async () => {
      const spec = registered('stripe_connect_accounts', 'api_key');
      setEnv(OLD);
      const sealed = encryptSecret('synthetic-live-key')!;
      setEnv(ROTATING);
      const { written } = await walkOneRow(spec, sealed);
      expect(written).toMatch(/^enc:v2:new:/);
      setEnv(RETIRED);
      expect(decryptSecret(written!)).toBe('synthetic-live-key');
    });

    it('an always-bound column upgrades an unbound value to bound, since every reader passes the AAD', async () => {
      const spec = registered('huntress_integrations', 'account_key_encrypted');
      setEnv(OLD);
      const sealed = encryptSecret('synthetic-account-key')!; // written before the writer passed AAD
      setEnv(ROTATING);
      const { written } = await walkOneRow(spec, sealed);
      expect(written).toMatch(/^enc:v3:new:/);
      setEnv(RETIRED);
      expect(decryptForColumn('huntress_integrations', 'account_key_encrypted', written!)).toBe('synthetic-account-key');
    });
  });
});
