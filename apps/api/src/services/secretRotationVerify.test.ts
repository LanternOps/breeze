import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';

vi.mock('../db', () => ({
  db: {},
  withSystemDbAccessContext: vi.fn(),
  withSystemDbAccessContextIsolated: vi.fn(async (fn: () => Promise<unknown>) => fn()),
  withDbTransaction: vi.fn(async (fn: () => Promise<unknown>) => fn()),
}));

import * as dbModule from '../db';
import type { EncryptedColumnSpec } from './encryptedColumnRegistry';
import { encryptSecret } from './secretCrypto';
import { encryptMfaTotpSecret } from './mfaSecretCrypto';
import {
  formatRotationReport,
  sealedKeyIds,
  verifyRegisteredSecrets,
} from './secretRotationVerify';
import {
  TRANSIENT_SECRET_HOLDERS,
  reportTransientSecretHolders,
  transientCompletionLine,
  transientHoldersIncomplete,
} from './secretRotationTransientHolders';

const ENV_KEYS = ['APP_ENCRYPTION_KEY', 'APP_ENCRYPTION_KEY_ID', 'APP_ENCRYPTION_KEYRING', 'ENABLE_AAD_V3'] as const;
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

const silent = { log: vi.fn(), warn: vi.fn(), error: vi.fn() };
const dialect = new PgDialect();

const MANIFEST: EncryptedColumnSpec = { table: 'manifest_signing_keys', column: 'private_key_enc', kind: 'text', description: 'test' };
const PLAIN: EncryptedColumnSpec = { table: 'm365_connections', column: 'client_secret', kind: 'text', description: 'test' };
const JSONCOL: EncryptedColumnSpec = { table: 'psa_connections', column: 'credentials', kind: 'json', description: 'test' };
const MFA: EncryptedColumnSpec = { table: 'users', column: 'mfa_secret', kind: 'text', ownKey: 'mfa', description: 'test' };

type Row = { id: string; value: unknown };
interface FakeDb {
  tables: Record<string, Row[]>;
  manifestRows?: Array<{ id: string; status: string; value: string }>;
}

/** A tiny executor answering the queries the verify pass issues, by inspecting the SQL text. */
function fakeExecutor(fake: FakeDb) {
  return {
    execute: vi.fn(async (query: any) => {
      const { sql, params } = dialect.sqlToQuery(query);
      if (sql.includes('to_regclass')) {
        const name = String(params[0]).replace(/^public\./, '');
        return [{ present: name in fake.tables || (name === 'manifest_signing_keys' && !!fake.manifestRows) }];
      }
      if (sql.includes('"status"') && sql.includes('manifest_signing_keys')) {
        return (fake.manifestRows ?? []).map((r) => ({ id: r.id, status: r.status, value: r.value }));
      }
      const table = Object.keys(fake.tables).find((t) => sql.includes(`"${t}"`));
      if (!table) return [];
      const lastId = String(params.find((p) => typeof p === 'string' && /^[0-9a-f-]{36}$/.test(p)) ?? '');
      return fake.tables[table]!.filter((r) => r.id > lastId).sort((a, b) => a.id.localeCompare(b.id));
    }),
  };
}

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

describe('sealedKeyIds', () => {
  it('names the key id of every sealed token and labels v1 and own-key values', () => {
    setEnv(OLD);
    const v2 = encryptSecret('a')!;
    const v3 = encryptSecret('b', { aad: 'x.y' })!;
    expect(sealedKeyIds(v2)).toEqual(['old']);
    expect(sealedKeyIds({ nested: [v3, 'plain'] })).toEqual(['old']);
    expect(sealedKeyIds('enc:v1:aaa.bbb.ccc')).toEqual(['(v1, no key id)']);
    expect(sealedKeyIds(encryptMfaTotpSecret('JBSWY3DPEHPK3PXP'))).toEqual(['(own MFA key)']);
    expect(sealedKeyIds('not sealed')).toEqual([]);
  });
});

describe('verifyRegisteredSecrets', () => {
  beforeEach(() => setEnv());
  afterEach(() => {
    for (const key of ENV_KEYS) {
      const value = originalEnv[key];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  it('counts rows per key id and fails while any row names a key id other than the active one', async () => {
    setEnv(OLD);
    const oldPlain = encryptSecret('m365-secret')!;
    const oldManifest = encryptSecret('manifest-seed')!;
    setEnv(ROTATING);
    const newPlain = encryptSecret('m365-secret-2')!;
    const newJson = { username: 'u', password: encryptSecret('pw')! };

    const result = await verifyRegisteredSecrets({
      registry: [PLAIN, JSONCOL, MANIFEST],
      executor: fakeExecutor({
        tables: {
          m365_connections: [{ id: id(1), value: oldPlain }, { id: id(2), value: newPlain }],
          psa_connections: [{ id: id(3), value: newJson }],
          manifest_signing_keys: [{ id: id(4), value: oldManifest }],
        },
        manifestRows: [{ id: id(4), status: 'active', value: oldManifest }],
      }),
      logger: silent,
    });

    expect(result.ok).toBe(false);
    expect(result.outstandingRows).toBe(2);
    expect(result.table).toEqual([
      { location: 'manifest_signing_keys.private_key_enc', keyId: 'old', rows: 1 },
      { location: 'm365_connections.client_secret', keyId: 'old', rows: 1 },
      { location: 'm365_connections.client_secret', keyId: 'new', rows: 1 },
      { location: 'psa_connections.credentials', keyId: 'new', rows: 1 },
    ]);
    // The signing key opens, but not with the active key: still not a success.
    expect(result.manifestSigningKey).toMatchObject({ activeRows: 1, openedWithActiveKey: 0, ok: false });
  });

  it('reports success only when every row is under the active key and the signing key opens with it', async () => {
    setEnv(ROTATING);
    const manifest = encryptSecret('manifest-seed')!;
    const result = await verifyRegisteredSecrets({
      registry: [PLAIN, MANIFEST],
      executor: fakeExecutor({
        tables: {
          m365_connections: [{ id: id(1), value: encryptSecret('s')! }],
          manifest_signing_keys: [{ id: id(2), value: manifest }],
        },
        manifestRows: [{ id: id(2), status: 'active', value: manifest }],
      }),
      logger: silent,
    });
    expect(result.outstandingRows).toBe(0);
    expect(result.manifestSigningKey).toMatchObject({ activeRows: 1, openedWithActiveKey: 1, ok: true });
    expect(result.ok).toBe(true);
  });

  it('fails, and says so, while a registered secret field holds a value that was never sealed', async () => {
    setEnv(ROTATING);
    const manifest = encryptSecret('manifest-seed')!;
    const result = await verifyRegisteredSecrets({
      registry: [PLAIN, JSONCOL, MANIFEST],
      executor: fakeExecutor({
        tables: {
          m365_connections: [{ id: id(1), value: encryptSecret('s')! }, { id: id(2), value: 'plaintext-client-secret' }],
          psa_connections: [
            { id: id(3), value: { username: 'u', password: 'plaintext-password' } },
            // A non-secret field in plain text is expected and is not counted.
            { id: id(4), value: { username: 'u', password: encryptSecret('pw')! } },
          ],
          manifest_signing_keys: [{ id: id(5), value: manifest }],
        },
        manifestRows: [{ id: id(5), status: 'active', value: manifest }],
      }),
      logger: silent,
    });

    expect(result.outstandingRows).toBe(0);
    expect(result.unopenable).toEqual([]);
    expect(result.ok).toBe(false);
    expect(result.plaintext).toEqual([
      { location: 'm365_connections.client_secret', rows: 1 },
      { location: 'psa_connections.credentials', rows: 1 },
    ]);
    const report = formatRotationReport({ verify: result, transient: [] }).join('\n');
    expect(report).toContain('Rows holding a secret that was never sealed: 2');
    expect(report).toMatch(/VERIFY FAILED: .*2 row\(s\) hold a secret that was never sealed/);
    expect(report).not.toContain('VERIFY OK');
    expect(report).not.toContain('plaintext-client-secret');
    expect(report).not.toContain('plaintext-password');
  });

  it('refuses success when the signing key names the active key id but does not open with it', async () => {
    setEnv({ APP_ENCRYPTION_KEY: 'some-other-material', APP_ENCRYPTION_KEY_ID: 'new' });
    const wrongMaterial = encryptSecret('manifest-seed')!; // same key id, different key material
    setEnv(ROTATING);
    const result = await verifyRegisteredSecrets({
      registry: [MANIFEST],
      executor: fakeExecutor({
        tables: { manifest_signing_keys: [{ id: id(1), value: wrongMaterial }] },
        manifestRows: [{ id: id(1), status: 'active', value: wrongMaterial }],
      }),
      logger: silent,
    });
    expect(result.outstandingRows).toBe(0);
    expect(result.manifestSigningKey).toMatchObject({ activeRows: 1, openedWithActiveKey: 0, ok: false });
    expect(result.ok).toBe(false);
  });

  it('counts general-key rows in an own-key column as outstanding, and own-key rows as done', async () => {
    setEnv(ROTATING);
    const result = await verifyRegisteredSecrets({
      registry: [MFA],
      executor: fakeExecutor({
        tables: {
          users: [
            { id: id(1), value: encryptSecret('JBSWY3DPEHPK3PXP')! }, // general key, even the active one
            { id: id(2), value: encryptMfaTotpSecret('JBSWY3DPEHPK3PXP')! },
          ],
        },
      }),
      logger: silent,
    });
    expect(result.outstandingRows).toBe(1);
    expect(result.table).toEqual([
      { location: 'users.mfa_secret', keyId: 'new', rows: 1 },
      { location: 'users.mfa_secret', keyId: '(own MFA key)', rows: 1 },
    ]);
    expect(result.ok).toBe(false);
  });

  it('prints the signing key first and never prints a sealed value', async () => {
    setEnv(ROTATING);
    const manifest = encryptSecret('manifest-seed')!;
    const plain = encryptSecret('s')!;
    const result = await verifyRegisteredSecrets({
      registry: [PLAIN, MANIFEST],
      executor: fakeExecutor({
        tables: {
          m365_connections: [{ id: id(1), value: plain }],
          manifest_signing_keys: [{ id: id(2), value: manifest }],
        },
        manifestRows: [{ id: id(2), status: 'active', value: manifest }],
      }),
      logger: silent,
    });
    const lines = formatRotationReport({ verify: result, transient: [] });
    const text = lines.join('\n');
    expect(text.indexOf('manifest_signing_keys')).toBeLessThan(text.indexOf('m365_connections'));
    expect(text).not.toContain(manifest);
    expect(text).not.toContain(plain);
    expect(text).not.toMatch(/enc:v\d:/);
  });

  describe('opens every value, so a row its reader cannot open fails even under the active key id', () => {
    const BOUND: EncryptedColumnSpec = { table: 'huntress_integrations', column: 'account_key_encrypted', kind: 'text', alwaysAad: true, description: 'test' };
    /** Same key id as the active key, different key material: names the right key, opens with nothing. */
    function sealedUnderActiveIdWithOtherMaterial(value: string, aad?: string) {
      setEnv({ APP_ENCRYPTION_KEY: 'unrelated-key-material', APP_ENCRYPTION_KEY_ID: 'new' });
      const sealed = encryptSecret(value, aad ? { aad } : {})!;
      setEnv(ROTATING);
      return sealed;
    }
    async function verifyOne(spec: EncryptedColumnSpec, good: unknown, bad: unknown) {
      return verifyRegisteredSecrets({
        registry: [spec],
        executor: fakeExecutor({ tables: { [spec.table]: [{ id: id(1), value: good }, { id: id(2), value: bad }] } }),
        logger: silent,
      });
    }
    function expectOneUnopenable(result: Awaited<ReturnType<typeof verifyRegisteredSecrets>>, location: string) {
      expect(result.outstandingRows).toBe(0);
      expect(result.ok).toBe(false);
      expect(result.unopenable).toEqual([expect.objectContaining({ location, rows: 1 })]);
      const text = formatRotationReport({ verify: result, transient: [] }).join('\n');
      expect(text).toContain(`${location} | could not be opened | 1`);
      expect(text).toMatch(/VERIFY FAILED: .*1 row\(s\) hold a value that could not be opened/);
      expect(text).not.toMatch(/enc:v\d:|mfa:v1:|Unsupported state|auth/i);
    }

    it('a plain column', async () => {
      setEnv(ROTATING);
      const good = encryptSecret('s1')!;
      const bad = sealedUnderActiveIdWithOtherMaterial('s2');
      expectOneUnopenable(await verifyOne(PLAIN, good, bad), 'm365_connections.client_secret');
    });

    it('a JSON path', async () => {
      setEnv(ROTATING);
      const good = { username: 'u', password: encryptSecret('pw', { aad: 'psa_connections.credentials' })! };
      const bad = { username: 'u', password: sealedUnderActiveIdWithOtherMaterial('pw', 'psa_connections.credentials') };
      expectOneUnopenable(await verifyOne(JSONCOL, good, bad), 'psa_connections.credentials');
    });

    it('a bound column whose value carries a binding its reader does not use', async () => {
      setEnv(ROTATING);
      const good = encryptSecret('k', { aad: 'huntress_integrations.account_key_encrypted' })!;
      const bad = encryptSecret('k', { aad: 'some_other_table.some_column' })!;
      expectOneUnopenable(await verifyOne(BOUND, good, bad), 'huntress_integrations.account_key_encrypted');
    });

    it('the MFA column, opened with the MFA key', async () => {
      setEnv(ROTATING);
      const good = encryptMfaTotpSecret('JBSWY3DPEHPK3PXP')!;
      // Well-formed, but sealed under no key this process holds.
      const bad = 'mfa:v1:AAAAAAAAAAAAAAAA.AAAAAAAAAAAAAAAAAAAAAA.AAAAAAAAAAAAAAAA';
      expectOneUnopenable(await verifyOne(MFA, good, bad), 'users.mfa_secret');
    });

    it('still names the signing key first and counts it opened', async () => {
      setEnv(ROTATING);
      const manifest = encryptSecret('manifest-seed')!;
      const result = await verifyRegisteredSecrets({
        registry: [PLAIN, MANIFEST],
        executor: fakeExecutor({
          tables: { m365_connections: [{ id: id(1), value: sealedUnderActiveIdWithOtherMaterial('x') }], manifest_signing_keys: [{ id: id(2), value: manifest }] },
          manifestRows: [{ id: id(2), status: 'active', value: manifest }],
        }),
        logger: silent,
      });
      expect(result.manifestSigningKey.ok).toBe(true);
      expect(result.unopenable).toEqual([{ location: 'm365_connections.client_secret', rows: 1 }]);
      const text = formatRotationReport({ verify: result, transient: [] }).join('\n');
      expect(text.indexOf('manifest_signing_keys')).toBeLessThan(text.indexOf('m365_connections'));
    });
  });

  it('reads each location in its own savepoint, so one failed read cannot abort the rest of the scan', async () => {
    setEnv(ROTATING);
    const fake = fakeExecutor({ tables: { m365_connections: [{ id: id(1), value: encryptSecret('a')! }], psa_connections: [] } });
    Object.assign(dbModule.db as object, { execute: fake.execute });
    vi.mocked(dbModule.withSystemDbAccessContext).mockImplementation((async (fn: () => Promise<unknown>) => fn()) as never);
    vi.mocked(dbModule.withDbTransaction).mockClear();

    const result = await verifyRegisteredSecrets({ registry: [PLAIN, JSONCOL], logger: silent });

    expect(result.errors).toEqual([]);
    expect(dbModule.withDbTransaction).toHaveBeenCalledTimes(2);
  });

  it('requires an active key id', async () => {
    setEnv({ APP_ENCRYPTION_KEY: 'k' });
    await expect(verifyRegisteredSecrets({ registry: [PLAIN], executor: fakeExecutor({ tables: {} }), logger: silent }))
      .rejects.toThrow(/APP_ENCRYPTION_KEY_ID/);
  });
});

describe('transient secret holders', () => {
  beforeEach(() => setEnv(ROTATING));

  it('lists queued device commands, action results, the SSO pending link, the command relay and pending sign-ups', () => {
    expect(TRANSIENT_SECRET_HOLDERS.map((h) => h.name)).toEqual([
      'device_commands.payload',
      'action_intents.result',
      'redis:sso:pendinglink',
      'redis:agent-command-relay',
      'redis:pending-reg',
    ]);
  });

  it('counts live items still carrying an old key id, or says why it cannot', async () => {
    setEnv(OLD);
    const oldSealed = encryptSecret('x')!;
    setEnv(ROTATING);
    const newSealed = encryptSecret('y')!;
    const executor = {
      execute: vi.fn(async (query: any) => {
        const { sql } = dialect.sqlToQuery(query);
        if (sql.includes('to_regclass')) return [{ present: true }];
        if (sql.includes('device_commands')) return [{ live: 3, old: 2 }];
        if (sql.includes('action_intents')) return [{ live: 1, old: 0 }];
        return [];
      }),
    };
    const redis = {
      scan: vi.fn(async (_cursor: string, _match: 'MATCH', pattern: string) =>
        ['0', pattern === 'sso:pendinglink:*' ? ['sso:pendinglink:a', 'sso:pendinglink:b'] : []] as [string, string[]]),
      mget: vi.fn(async () => [JSON.stringify({ accessToken: oldSealed }), JSON.stringify({ accessToken: newSealed })]),
    };
    const reports = await reportTransientSecretHolders({ executor, redis, activeKeyId: 'new' });
    expect(reports.map((r) => [r.name, r.status, r.liveItems, r.oldKeyItems])).toEqual([
      ['device_commands.payload', 'counted', 3, 2],
      ['action_intents.result', 'counted', 1, 0],
      ['redis:sso:pendinglink', 'counted', 2, 1],
      ['redis:agent-command-relay', 'fixed_wait', undefined, undefined],
      ['redis:pending-reg', 'counted', 0, 0],
    ]);
    expect(reports[3]!.reason).toMatch(/deadline/);
    const line = transientCompletionLine(reports);
    expect(line).toMatch(/old key must stay configured/i);
    expect(line).toContain('3 transient item(s)');
  });

  it('says it cannot count Redis holders when Redis is not reachable', async () => {
    const executor = { execute: vi.fn(async () => [{ present: true, live: 0, old: 0 }]) };
    const reports = await reportTransientSecretHolders({ executor, redis: null, activeKeyId: 'new' });
    const sso = reports.find((r) => r.name === 'redis:sso:pendinglink')!;
    expect(sso.status).toBe('not_counted');
    expect(sso.reason).toMatch(/Redis/);
  });

  it('does not print the success line while a countable holder could not be counted', () => {
    setEnv(ROTATING);
    const verify = {
      activeKeyId: 'new',
      manifestSigningKey: { activeRows: 0, openedWithActiveKey: 0, ok: true },
      keyProof: { activeKeyId: 'new', entries: [], samplePerKey: null },
      acceptedUnopenable: [],
      ownKeyNoneOpen: [],
      table: [],
      outstandingRows: 0,
      unopenable: [],
      plaintext: [],
      skippedMissingTables: [],
      skippedMissingColumns: [],
      errors: [],
      ok: true,
    };
    const transient = [
      { name: 'device_commands.payload', lifetime: 'x', status: 'counted' as const, liveItems: 0, oldKeyItems: 0 },
      { name: 'redis:sso:pendinglink', lifetime: '5 minutes', status: 'not_counted' as const, reason: 'Redis is not reachable from this run' },
    ];
    const text = formatRotationReport({ verify, transient }).join('\n');
    expect(text).not.toMatch(/VERIFY OK/);
    expect(text).toMatch(/VERIFY INCOMPLETE: 1 transient holder\(s\) could not be counted \(redis:sso:pendinglink\)/);
    expect(transientHoldersIncomplete(transient)).toEqual(['redis:sso:pendinglink']);
  });

  it('the command relay is a fixed wait, not an uncounted holder, so it never blocks the success line', async () => {
    const executor = { execute: vi.fn(async () => [{ present: true, live: 0, old: 0 }]) };
    const redis = { scan: vi.fn(async () => ['0', []] as [string, string[]]), mget: vi.fn(async () => []) };
    const reports = await reportTransientSecretHolders({ executor, redis, activeKeyId: 'new' });
    const relay = reports.find((r) => r.name === 'redis:agent-command-relay')!;
    expect(relay.status).toBe('fixed_wait');
    expect(transientHoldersIncomplete(reports)).toEqual([]);
    expect(transientCompletionLine(reports)).toMatch(/wait .*one minute/i);
    expect(transientCompletionLine(reports)).not.toMatch(/could not be counted/);
  });

  it('the completion line says plainly when nothing transient is left', () => {
    expect(transientCompletionLine([
      { name: 'device_commands.payload', lifetime: 'x', status: 'counted', liveItems: 0, oldKeyItems: 0 },
    ])).toMatch(/no counted transient holder carries an old key id/i);
  });
});
