import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';

vi.mock('../db', () => ({
  db: {},
  withSystemDbAccessContext: vi.fn(),
}));

import { reencryptRegisteredSecrets, type EncryptedColumnSpec } from './encryptedColumnRegistry';
import { decryptForColumn, encryptSecret } from './secretCrypto';
import { formatRotationReport, verifyRegisteredSecrets } from './secretRotationVerify';

/**
 * The rotation tool writes every value under the key material in its own
 * environment. When that material differs from the API's under the same key
 * id, every value it writes is one the API cannot open. Before writing, and
 * before reporting success, the tool opens stored values sealed under each key
 * id it holds and refuses when the active key id opens none of them.
 */

const ENV_KEYS = ['APP_ENCRYPTION_KEY', 'APP_ENCRYPTION_KEY_ID', 'APP_ENCRYPTION_KEYRING', 'ENABLE_AAD_V3'] as const;
const originalEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
function setEnv(env: Partial<Record<(typeof ENV_KEYS)[number], string>>) {
  for (const key of ENV_KEYS) delete process.env[key];
  Object.assign(process.env, env);
}

// Throwaway key material generated for these tests only.
const OLD_MATERIAL = 'test-old-key-material';
const API_NEW_MATERIAL = 'test-api-new-key-material';
const OTHER_NEW_MATERIAL = 'test-other-new-key-material';
const BEFORE_SWITCH = { APP_ENCRYPTION_KEY: OLD_MATERIAL, APP_ENCRYPTION_KEY_ID: 'old' };
const keyring = (newMaterial: string, oldMaterial = OLD_MATERIAL) => ({
  APP_ENCRYPTION_KEY: oldMaterial,
  APP_ENCRYPTION_KEY_ID: 'new',
  APP_ENCRYPTION_KEYRING: JSON.stringify({ old: oldMaterial, new: newMaterial }),
});
const API_ENV = keyring(API_NEW_MATERIAL);
const MISMATCHED_ENV = keyring(OTHER_NEW_MATERIAL);

const MANIFEST: EncryptedColumnSpec = { table: 'manifest_signing_keys', column: 'private_key_enc', kind: 'text', readersPassBinding: true, description: 'test' };
const M365: EncryptedColumnSpec = { table: 'm365_connections', column: 'client_secret', kind: 'text', readersPassBinding: true, description: 'test' };
const WEBHOOKS: EncryptedColumnSpec = { table: 'webhooks', column: 'secret', kind: 'text', readersPassBinding: true, description: 'test' };
const REGISTRY = [MANIFEST, M365, WEBHOOKS];

const silent = { log: vi.fn(), warn: vi.fn(), error: vi.fn() };
const dialect = new PgDialect();
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

type Row = { id: string; value: string; status?: string };

/** In-memory tables answering the walker's and the verify pass's queries; UPDATE is compare-and-set. */
function fakeDb(tables: Record<string, Row[]>) {
  const writes: string[] = [];
  const executor = {
    execute: vi.fn(async (query: any) => {
      const { sql, params } = dialect.sqlToQuery(query);
      if (sql.includes('to_regclass')) {
        return [{ present: String(params[0]).replace(/^public\./, '') in tables }];
      }
      const table = Object.keys(tables).find((t) => sql.includes(`"${t}"`));
      if (!table) return [];
      if (/^\s*UPDATE/i.test(sql)) {
        const [next, rowId, previous] = params as string[];
        const row = tables[table]!.find((r) => r.id === rowId);
        if (!row || row.value !== previous) return [];
        row.value = next!;
        writes.push(`${table}:${rowId}`);
        return [{ updated: 1 }];
      }
      if (sql.includes('"status"')) {
        return tables[table]!.filter((r) => r.status === 'active').map((r) => ({ id: r.id, status: r.status, value: r.value }));
      }
      const lastId = String(params.find((p) => typeof p === 'string' && /^[0-9a-f-]{36}$/.test(p)) ?? '');
      return tables[table]!.filter((r) => r.id > lastId).sort((a, b) => a.id.localeCompare(b.id)).map((r) => ({ ...r }));
    }),
  };
  return { executor, tables, writes };
}

/** Rows the API sealed before the key switch: the signing key and one integration secret. */
function sealedBeforeSwitch(): Record<string, Row[]> {
  setEnv(BEFORE_SWITCH);
  return {
    manifest_signing_keys: [{ id: id(1), status: 'active', value: encryptSecret('signing-seed')! }],
    m365_connections: [{ id: id(2), value: encryptSecret('m365-secret')! }],
    webhooks: [],
  };
}

/** One value the running API sealed after the switch, under the active key id. */
function apiWroteAfterSwitch(tables: Record<string, Row[]>) {
  setEnv(API_ENV);
  tables.webhooks!.push({ id: id(3), value: encryptSecret('webhook-secret')! });
}

function apiOpensEveryRow(tables: Record<string, Row[]>) {
  setEnv(API_ENV);
  for (const spec of REGISTRY) {
    for (const row of tables[spec.table]!) {
      expect(decryptForColumn(spec.table, spec.column, row.value)).toBeTruthy();
    }
  }
}

describe('the rotation tool proves the key material it holds against stored values', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });
  afterEach(() => {
    for (const key of ENV_KEYS) {
      const value = originalEnv[key];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  it('refuses to write anything when the active key id opens none of the values the API sealed under it', async () => {
    const tables = sealedBeforeSwitch();
    apiWroteAfterSwitch(tables);
    const fake = fakeDb(tables);

    setEnv(MISMATCHED_ENV);
    const stats = await reencryptRegisteredSecrets({ dryRun: false, executor: fake.executor, registry: REGISTRY, logger: silent });

    expect(fake.writes).toEqual([]);
    expect(stats.updated).toBe(0);
    expect(stats.keyRefusal).toMatch(/none of the 1 stored value\(s\) under the active key id new open/);
    // The override for "nothing to prove against" does not apply: here the key is shown to be wrong.
    const again = await reencryptRegisteredSecrets({
      dryRun: false, executor: fake.executor, registry: REGISTRY, logger: silent, allowUnprovenActiveKey: true,
    });
    expect(fake.writes).toEqual([]);
    expect(again.keyRefusal).toMatch(/none of the 1 stored value\(s\)/);
    apiOpensEveryRow(tables);
  });

  it('refuses when no stored value is under the active key id yet, unless told to go ahead without proof', async () => {
    const tables = sealedBeforeSwitch();
    const fake = fakeDb(tables);

    setEnv(API_ENV);
    const dry = await reencryptRegisteredSecrets({ dryRun: true, executor: fake.executor, registry: REGISTRY, logger: silent });
    expect(dry.keyRefusal).toMatch(/no stored value is under the active key id new yet/);
    expect(dry.keyRefusal).toMatch(/--allow-unproven-active-key/);

    const refused = await reencryptRegisteredSecrets({ dryRun: false, executor: fake.executor, registry: REGISTRY, logger: silent });
    expect(refused.keyRefusal).toMatch(/no stored value is under the active key id new yet/);
    expect(fake.writes).toEqual([]);

    const warn = vi.fn();
    const allowed = await reencryptRegisteredSecrets({
      dryRun: false, executor: fake.executor, registry: REGISTRY, logger: { ...silent, warn }, allowUnprovenActiveKey: true,
    });
    expect(allowed.keyRefusal).toBeNull();
    expect(fake.writes).toHaveLength(2);
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/no stored value proves the active key id new/));
    apiOpensEveryRow(tables);
  });

  it('writes when the active key id opens a value the API sealed under it, and reports what each key id opened', async () => {
    const tables = sealedBeforeSwitch();
    apiWroteAfterSwitch(tables);
    const fake = fakeDb(tables);

    setEnv(API_ENV);
    const stats = await reencryptRegisteredSecrets({ dryRun: false, executor: fake.executor, registry: REGISTRY, logger: silent });

    expect(stats.keyRefusal).toBeNull();
    expect(stats.keyProof.entries).toEqual(expect.arrayContaining([
      expect.objectContaining({ keyId: 'new', active: true, opened: 1, notOpened: 0 }),
      expect.objectContaining({ keyId: 'old', active: false, opened: 2, notOpened: 0 }),
    ]));
    expect(fake.writes.sort()).toEqual([`m365_connections:${id(2)}`, `manifest_signing_keys:${id(1)}`]);
    apiOpensEveryRow(tables);
  });

  it('refuses when some values under the active key id open and some do not, unless told to go ahead', async () => {
    const tables = sealedBeforeSwitch();
    apiWroteAfterSwitch(tables);
    // A value under the active key id sealed with other material (an earlier run with other material, or damage).
    setEnv(MISMATCHED_ENV);
    tables.webhooks!.push({ id: id(4), value: encryptSecret('other-material-secret')! });
    const fake = fakeDb(tables);

    setEnv(API_ENV);
    const refused = await reencryptRegisteredSecrets({ dryRun: false, executor: fake.executor, registry: REGISTRY, logger: silent });
    expect(fake.writes).toEqual([]);
    expect(refused.keyRefusal).toMatch(/1 of 2 stored value\(s\) under the active key id new open and 1 do not/);
    expect(refused.keyRefusal).toMatch(/--allow-unproven-active-key/);

    const allowed = await reencryptRegisteredSecrets({
      dryRun: false, executor: fake.executor, registry: REGISTRY, logger: silent, allowUnprovenActiveKey: true,
    });
    expect(allowed.keyRefusal).toBeNull();
    expect(fake.writes).toHaveLength(2);
  });

  it('opens every value under the active key id before writing, so other material placed after the first values is still seen', async () => {
    const tables = sealedBeforeSwitch();
    // An earlier run sealed many values under the active key id with this shell's (other) material.
    setEnv(MISMATCHED_ENV);
    for (let n = 100; n < 160; n++) tables.m365_connections!.push({ id: id(n), value: encryptSecret(`earlier-run-${n}`)! });
    // The running API's own values under the active key id come later in registry order.
    apiWroteAfterSwitch(tables);
    const fake = fakeDb(tables);

    setEnv(MISMATCHED_ENV);
    const stats = await reencryptRegisteredSecrets({ dryRun: false, executor: fake.executor, registry: REGISTRY, logger: silent });

    expect(stats.keyRefusal).toMatch(/60 of 61 stored value\(s\) under the active key id new open and 1 do not/);
    expect(fake.writes).toEqual([]);
  });

  it('samples the agent update signing key first, whatever its place in the registry', async () => {
    // Sampling applies to key ids other than the active one, so both values sit under the old key id.
    setEnv(BEFORE_SWITCH);
    const tables: Record<string, Row[]> = {
      manifest_signing_keys: [{ id: id(1), status: 'active', value: encryptSecret('signing-seed')! }],
      m365_connections: [],
      webhooks: [],
    };
    setEnv({ APP_ENCRYPTION_KEY: 'test-foreign-old-key-material', APP_ENCRYPTION_KEY_ID: 'old' });
    tables.m365_connections!.push({ id: id(2), value: encryptSecret('damaged-or-foreign')! });
    const fake = fakeDb(tables);

    setEnv(API_ENV);
    const stats = await reencryptRegisteredSecrets({
      dryRun: true, executor: fake.executor, registry: [M365, MANIFEST], logger: silent, keyProofSamplePerKey: 1,
    });
    expect(stats.keyProof.entries).toEqual(expect.arrayContaining([
      expect.objectContaining({ keyId: 'old', opened: 1, notOpened: 0 }),
    ]));
  });

  it('reports an old keyring entry that opens none of the stored values named with it', async () => {
    const tables = sealedBeforeSwitch();
    apiWroteAfterSwitch(tables);
    const fake = fakeDb(tables);

    setEnv(keyring(API_NEW_MATERIAL, 'test-mistyped-old-key-material'));
    const stats = await reencryptRegisteredSecrets({ dryRun: true, executor: fake.executor, registry: REGISTRY, logger: silent });

    expect(stats.keyRefusal).toBeNull();
    expect(stats.keyProof.entries).toEqual(expect.arrayContaining([
      expect.objectContaining({ keyId: 'old', active: false, configured: true, opened: 0, notOpened: 2 }),
    ]));
    const lines = formatRotationReport({ transient: [], keyProof: stats.keyProof }).join('\n');
    expect(lines).toMatch(/old: opens none of the 2 stored value\(s\) named with it/);
  });

  it('verify names the key ids it proved against stored values and the ones it could not', async () => {
    const tables = sealedBeforeSwitch();
    apiWroteAfterSwitch(tables);
    const fake = fakeDb(tables);
    setEnv(API_ENV);
    await reencryptRegisteredSecrets({ dryRun: false, executor: fake.executor, registry: REGISTRY, logger: silent });

    const verify = await verifyRegisteredSecrets({ executor: fake.executor, registry: REGISTRY, logger: silent });
    expect(verify.ok).toBe(true);
    const text = formatRotationReport({ verify, transient: [] }).join('\n');
    expect(text).toMatch(/VERIFY OK/);
    expect(text).toMatch(/proved against stored values: new \(3 opened\)/);
    expect(text).toMatch(/not proved: old \(no stored value is named with it\)/);
  });

  it('verify in an environment holding other material under the active key id fails and says the active key id is not proved', async () => {
    const tables = sealedBeforeSwitch();
    apiWroteAfterSwitch(tables);
    const fake = fakeDb(tables);
    setEnv(API_ENV);
    await reencryptRegisteredSecrets({ dryRun: false, executor: fake.executor, registry: REGISTRY, logger: silent });

    setEnv(MISMATCHED_ENV);
    const verify = await verifyRegisteredSecrets({ executor: fake.executor, registry: REGISTRY, logger: silent });
    expect(verify.ok).toBe(false);
    const text = formatRotationReport({ verify, transient: [] }).join('\n');
    expect(text).toMatch(/VERIFY FAILED/);
    expect(text).toMatch(/the active key id new opens none of the 3 stored value\(s\) under it/);
  });
});
