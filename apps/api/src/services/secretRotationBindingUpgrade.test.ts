import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';

/**
 * ENABLE_AAD_V3 makes the rotation walker upgrade unbound values to bound
 * ones. A bound value opens only for a reader that passes the binding, so the
 * walker upgrades a column only when its registry row says every reader does.
 * These tests run the walker with the flag on and then open each value through
 * the product's own reader, with the old key gone.
 */

const dbState = vi.hoisted(() => ({ rows: [] as unknown[] }));
const huntress = vi.hoisted(() => ({ apiKeys: [] as string[] }));

function chain(result: () => unknown) {
  const c: Record<string, unknown> = {};
  for (const m of ['from', 'where', 'limit', 'values', 'onConflictDoUpdate', 'set', 'returning', 'innerJoin', 'leftJoin', 'orderBy']) {
    c[m] = vi.fn(() => c);
  }
  (c as { then: unknown }).then = (resolve: (v: unknown) => unknown, reject: (e: unknown) => unknown) =>
    Promise.resolve(result()).then(resolve, reject);
  return c;
}

vi.mock('../db', () => ({
  db: {
    select: vi.fn(() => chain(() => dbState.rows)),
    update: vi.fn(() => chain(() => undefined)),
    insert: vi.fn(() => chain(() => undefined)),
  },
  withSystemDbAccessContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
  runOutsideDbContext: vi.fn((fn: () => unknown) => fn()),
}));

vi.mock('./huntressClient', () => ({
  HuntressClient: class {
    constructor(options: { apiKey: string }) {
      huntress.apiKeys.push(options.apiKey);
    }
    listOrganizations = vi.fn(async () => []);
    listAgents = vi.fn(async () => []);
    listIncidents = vi.fn(async () => []);
  },
  HuntressApiError: class HuntressApiError extends Error {},
  parseHuntressWebhookPayload: vi.fn(),
}));

vi.mock('./sentry', () => ({ captureException: vi.fn() }));
vi.mock('./auditEvents', () => ({ writeAuditEventAsync: vi.fn(), requestLikeFromSnapshot: vi.fn() }));

import {
  encryptedColumnRegistry,
  reencryptRegisteredSecrets,
  type EncryptedColumnSpec,
} from './encryptedColumnRegistry';
import { decryptForColumn, encryptSecret } from './secretCrypto';
import { getSupersededStripeCredential } from './stripeCredentialArchive';
import { getPartnerStripeClient } from './partnerStripeClient';
import { mapConnection } from './accounting/accountingConnectionService';
import { syncIntegrationById } from '../jobs/huntressSync';
import { verifyRegisteredSecrets } from './secretRotationVerify';

const ENV_KEYS = ['APP_ENCRYPTION_KEY', 'APP_ENCRYPTION_KEY_ID', 'APP_ENCRYPTION_KEYRING', 'ENABLE_AAD_V3'] as const;
const originalEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
function setEnv(env: Partial<Record<(typeof ENV_KEYS)[number], string>>) {
  for (const key of ENV_KEYS) delete process.env[key];
  Object.assign(process.env, env);
}

// Throwaway key material generated for these tests only.
const OLD = { APP_ENCRYPTION_KEY: 'test-old-key-material', APP_ENCRYPTION_KEY_ID: 'old' };
const ROTATING_WITH_FLAG = {
  APP_ENCRYPTION_KEY: 'test-new-key-material',
  APP_ENCRYPTION_KEY_ID: 'new',
  APP_ENCRYPTION_KEYRING: JSON.stringify({ old: 'test-old-key-material', new: 'test-new-key-material' }),
  ENABLE_AAD_V3: 'true',
};
const RETIRED = { APP_ENCRYPTION_KEY: 'test-new-key-material', APP_ENCRYPTION_KEY_ID: 'new' };

const ROW_ID = '66666666-6666-4666-8666-666666666666';
const silent = { log: vi.fn(), warn: vi.fn(), error: vi.fn() };
const dialect = new PgDialect();

/** The format and key id of a sealed value, never any of its payload. */
function prefix(sealed: string): string {
  return sealed.split(':').slice(0, 3).join(':') + ':';
}

function registered(table: string, column: string): EncryptedColumnSpec {
  const spec = encryptedColumnRegistry.find((s) => s.table === table && s.column === column);
  expect(spec, `${table}.${column} missing from encryptedColumnRegistry`).toBeDefined();
  return spec!;
}

async function walkOneRow(spec: EncryptedColumnSpec, value: string): Promise<string> {
  const written: string[] = [];
  const executor = {
    execute: vi.fn(async (query: any) => {
      const compiled = dialect.sqlToQuery(query);
      if (compiled.sql.includes('to_regclass')) return [{ present: true }];
      if (/^\s*UPDATE/i.test(compiled.sql)) {
        written.push(compiled.params[0] as string);
        return [{ updated: 1 }];
      }
      return compiled.params.includes('00000000-0000-0000-0000-000000000000') ? [{ id: ROW_ID, value }] : [];
    }),
  };
  // First run after the key switch: nothing is under the new key id yet.
  const stats = await reencryptRegisteredSecrets({ dryRun: false, executor, registry: [spec], logger: silent, allowUnprovenActiveKey: true });
  expect(stats.errors).toEqual([]);
  expect(written).toHaveLength(1);
  return written[0]!;
}

/** Seal as the column's writer does (no binding) under the old key, then rotate with the flag on. */
async function rotateUnboundValueWithFlag(table: string, column: string, plaintext: string): Promise<string> {
  const spec = registered(table, column);
  setEnv(OLD);
  const sealed = encryptSecret(plaintext)!;
  setEnv(ROTATING_WITH_FLAG);
  const written = await walkOneRow(spec, sealed);
  setEnv(RETIRED);
  return written;
}

describe('with ENABLE_AAD_V3=true the walker leaves a value readable to every reader of its column', () => {
  beforeEach(() => {
    dbState.rows = [];
    huntress.apiKeys = [];
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    for (const key of ENV_KEYS) {
      const value = originalEnv[key];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  it('archived Stripe key: getSupersededStripeCredential opens it', async () => {
    const written = await rotateUnboundValueWithFlag('stripe_connect_credentials', 'api_key', 'sk_test_synthetic_archived');
    dbState.rows = [{ id: 'cred-1', partnerId: 'p1', stripeAccountId: 'acct_1', apiKey: written, generation: 1, erasedAt: null }];
    await expect(getSupersededStripeCredential('cred-1', { reason: 'test' })).resolves.toMatchObject({ partnerId: 'p1' });
    expect(prefix(written)).toBe('enc:v2:new:');
  });

  it('live Stripe key: getPartnerStripeClient opens it', async () => {
    const written = await rotateUnboundValueWithFlag('stripe_connect_accounts', 'api_key', 'sk_test_synthetic_live');
    dbState.rows = [{ apiKey: written, status: 'connected', stripeAccountId: 'acct_1', defaultCurrency: 'usd' }];
    await expect(getPartnerStripeClient('p1')).resolves.toMatchObject({ stripeAccountId: 'acct_1' });
    expect(prefix(written)).toBe('enc:v2:new:');
  });

  it('Huntress API key: the sync job opens it', async () => {
    const written = await rotateUnboundValueWithFlag('huntress_integrations', 'api_key_encrypted', 'synthetic-huntress-key');
    dbState.rows = [{ id: 'int-1', partnerId: 'p1', accountId: 'a1', apiBaseUrl: 'https://huntress.example', apiKeyEncrypted: written, isActive: true, lastSyncAt: null }];
    await expect(syncIntegrationById('int-1', 'manual')).resolves.toBeDefined();
    expect(huntress.apiKeys).toEqual(['synthetic-huntress-key']);
    expect(prefix(written)).toBe('enc:v2:new:');
  });

  for (const column of ['realm_id_encrypted', 'access_token_encrypted', 'refresh_token_encrypted'] as const) {
    it(`accounting ${column}: mapConnection opens it`, async () => {
      const written = await rotateUnboundValueWithFlag('accounting_connections', column, `synthetic-${column}`);
      const field = { realm_id_encrypted: 'realmIdEncrypted', access_token_encrypted: 'accessTokenEncrypted', refresh_token_encrypted: 'refreshTokenEncrypted' }[column];
      const mapped = mapConnection({ id: 'c1', partnerId: 'p1', provider: 'quickbooks', environment: 'sandbox', pushMode: 'manual', status: 'connected', [field]: written } as never);
      const out = { realm_id_encrypted: mapped.realmId, access_token_encrypted: mapped.accessToken, refresh_token_encrypted: mapped.refreshToken }[column];
      expect(out).toBe(`synthetic-${column}`);
      expect(prefix(written)).toBe('enc:v2:new:');
    });
  }

  it('a column whose readers all pass the binding is upgraded, and its reader opens it', async () => {
    const written = await rotateUnboundValueWithFlag('m365_connections', 'client_secret', 'synthetic-client-secret');
    expect(prefix(written)).toBe('enc:v3:new:');
    expect(decryptForColumn('m365_connections', 'client_secret', written)).toBe('synthetic-client-secret');
  });

  it('verify counts a bound value in a column with a reader that passes no binding as unopenable', async () => {
    setEnv(RETIRED);
    const spec = registered('stripe_connect_credentials', 'api_key');
    const bound = encryptSecret('sk_test_synthetic', { aad: 'stripe_connect_accounts.api_key' })!;
    const executor = {
      execute: vi.fn(async (query: any) => {
        const compiled = dialect.sqlToQuery(query);
        if (compiled.sql.includes('to_regclass')) return [{ present: true }];
        return compiled.params.includes('00000000-0000-0000-0000-000000000000') ? [{ id: ROW_ID, value: bound }] : [];
      }),
    };
    const result = await verifyRegisteredSecrets({ registry: [spec], executor, logger: silent });
    expect(result.unopenable).toEqual([{ location: 'stripe_connect_credentials.api_key', rows: 1 }]);
    expect(result.ok).toBe(false);
  });
});
