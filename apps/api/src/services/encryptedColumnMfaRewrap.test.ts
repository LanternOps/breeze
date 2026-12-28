import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';

vi.mock('../db', () => ({
  db: {},
  withSystemDbAccessContext: vi.fn(),
}));

/**
 * Legacy `users.mfa_secret` rows (sealed with the general key) are rewrapped
 * under the MFA key by the rotation walker. The MFA key in the script's
 * environment must be the one the API uses: a rewrap under any other key
 * overwrites the only copy of the user's second factor with a value nobody
 * can open. The walker proves the key against values already under it before
 * writing anything.
 */

const ENV_KEYS = [
  'APP_ENCRYPTION_KEY',
  'APP_ENCRYPTION_KEY_ID',
  'APP_ENCRYPTION_KEYRING',
  'MFA_ENCRYPTION_KEY',
  'NODE_ENV',
  'ENABLE_AAD_V3',
] as const;
const originalEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));

function setEnv(env: Partial<Record<(typeof ENV_KEYS)[number], string>>) {
  for (const key of ENV_KEYS) if (key !== 'NODE_ENV') delete process.env[key];
  process.env.NODE_ENV = 'test';
  Object.assign(process.env, env);
}

// Throwaway key material generated for these tests only.
const GENERAL = { APP_ENCRYPTION_KEY: 'test-general-key-material', APP_ENCRYPTION_KEY_ID: 'k1' };
const API_MFA_KEY = 'test-api-mfa-key-material';
const OTHER_MFA_KEY = 'test-other-mfa-key-material';
const TOTP = 'JBSWY3DPEHPK3PXP';
const silent = { log: vi.fn(), warn: vi.fn(), error: vi.fn() };
const dialect = new PgDialect();

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

/** Fresh module graph, so the MFA key cache reads the environment set now. */
async function fresh() {
  vi.resetModules();
  const registry = await import('./encryptedColumnRegistry');
  const mfa = await import('./mfaSecretCrypto');
  const crypto = await import('./secretCrypto');
  const verify = await import('./secretRotationVerify');
  return { registry, mfa, crypto, verify };
}

/** A users table in memory; UPDATE is a compare-and-set like the real one. */
function usersTable(rows: Array<{ id: string; value: string }>) {
  const writes: string[] = [];
  const executor = {
    execute: vi.fn(async (query: any) => {
      const { sql, params } = dialect.sqlToQuery(query);
      if (sql.includes('to_regclass')) return [{ present: params[0] === 'public.users' }];
      if (/^\s*UPDATE/i.test(sql)) {
        const [next, rowId, previous] = params as string[];
        const row = rows.find((r) => r.id === rowId);
        if (!row || row.value !== previous) return [];
        row.value = next!;
        writes.push(rowId!);
        return [{ updated: 1 }];
      }
      const lastId = String(params.find((p) => typeof p === 'string' && /^[0-9a-f-]{36}$/.test(p)) ?? '');
      return rows.filter((r) => r.id > lastId).sort((a, b) => a.id.localeCompare(b.id)).map((r) => ({ ...r }));
    }),
  };
  return { executor, rows, writes };
}

function mfaSpec(registry: typeof import('./encryptedColumnRegistry')) {
  return registry.encryptedColumnRegistry.find((s) => s.table === 'users' && s.column === 'mfa_secret')!;
}

describe('rewrapping legacy MFA secrets proves the MFA key first', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });
  afterEach(() => {
    for (const key of ENV_KEYS) {
      const value = originalEnv[key];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    vi.resetModules();
  });

  /** One row already under the API's MFA key, one legacy general-key row. */
  async function seedWithApiKey() {
    setEnv({ ...GENERAL, MFA_ENCRYPTION_KEY: API_MFA_KEY });
    const api = await fresh();
    const own = api.mfa.encryptMfaTotpSecret(TOTP)!;
    const legacy = api.crypto.encryptSecret(TOTP, { aad: 'users.mfa_secret' })!;
    return { own, legacy };
  }

  it('refuses to rewrap any row when a value already under the MFA key does not open with the script\'s key', async () => {
    const { own, legacy } = await seedWithApiKey();
    const table = usersTable([{ id: id(1), value: own }, { id: id(2), value: legacy }]);

    setEnv({ ...GENERAL, MFA_ENCRYPTION_KEY: OTHER_MFA_KEY });
    const script = await fresh();
    const stats = await script.registry.reencryptRegisteredSecrets({
      dryRun: false, executor: table.executor, registry: [mfaSpec(script.registry)], logger: silent,
    });

    expect(table.writes).toEqual([]);
    expect(stats.updated).toBe(0);
    expect(stats.refused).toEqual([
      expect.objectContaining({ table: 'users', column: 'mfa_secret', rowsLeft: 1, reason: expect.stringMatching(/none of the 1 value\(s\) already under the MFA key open/) }),
    ]);

    // Every row still opens through the login reader with the API's key.
    setEnv({ ...GENERAL, MFA_ENCRYPTION_KEY: API_MFA_KEY });
    const reader = await fresh();
    for (const row of table.rows) expect(reader.mfa.decryptMfaTotpSecret(row.value)).toBe(TOTP);
  });

  it('rewraps when the script\'s key opens every value already under it, and the API then opens the result', async () => {
    const { own, legacy } = await seedWithApiKey();
    const table = usersTable([{ id: id(1), value: own }, { id: id(2), value: legacy }]);

    setEnv({ ...GENERAL, MFA_ENCRYPTION_KEY: API_MFA_KEY });
    const script = await fresh();
    const stats = await script.registry.reencryptRegisteredSecrets({
      dryRun: false, executor: table.executor, registry: [mfaSpec(script.registry)], logger: silent,
    });
    expect(stats.refused).toEqual([]);
    expect(stats.errors).toEqual([]);
    expect(table.writes).toEqual([id(2)]);
    expect(table.rows[1]!.value).toMatch(/^mfa:v1:/);

    const reader = await fresh();
    for (const row of table.rows) expect(reader.mfa.decryptMfaTotpSecret(row.value)).toBe(TOTP);
  });

  it('with no value under the MFA key to prove against, refuses unless the operator allows an unproven key', async () => {
    const { legacy } = await seedWithApiKey();

    setEnv({ ...GENERAL, MFA_ENCRYPTION_KEY: API_MFA_KEY });
    const script = await fresh();
    const refusedTable = usersTable([{ id: id(2), value: legacy }]);
    const refused = await script.registry.reencryptRegisteredSecrets({
      dryRun: false, executor: refusedTable.executor, registry: [mfaSpec(script.registry)], logger: silent,
    });
    expect(refusedTable.writes).toEqual([]);
    expect(refused.refused).toEqual([
      expect.objectContaining({ table: 'users', column: 'mfa_secret', rowsLeft: 1, reason: expect.stringMatching(/no value under the MFA key/) }),
    ]);

    const allowedTable = usersTable([{ id: id(2), value: legacy }]);
    const allowed = await script.registry.reencryptRegisteredSecrets({
      dryRun: false, executor: allowedTable.executor, registry: [mfaSpec(script.registry)], logger: silent, allowUnprovenMfaKey: true,
    });
    expect(allowed.refused).toEqual([]);
    expect(allowedTable.writes).toEqual([id(2)]);
    expect(script.mfa.decryptMfaTotpSecret(allowedTable.rows[0]!.value)).toBe(TOTP);
  });

  it('the dry run reports the same refusal and writes nothing', async () => {
    const { own, legacy } = await seedWithApiKey();
    const table = usersTable([{ id: id(1), value: own }, { id: id(2), value: legacy }]);
    setEnv({ ...GENERAL, MFA_ENCRYPTION_KEY: OTHER_MFA_KEY });
    const script = await fresh();
    const stats = await script.registry.reencryptRegisteredSecrets({
      dryRun: true, executor: table.executor, registry: [mfaSpec(script.registry)], logger: silent,
    });
    expect(stats.refused).toHaveLength(1);
    expect(stats.changed).toBe(0);
    expect(table.writes).toEqual([]);
  });

  it('refuses, naming the variable, when MFA_ENCRYPTION_KEY is not set and legacy rows exist', async () => {
    const { own, legacy } = await seedWithApiKey();
    const table = usersTable([{ id: id(1), value: own }, { id: id(2), value: legacy }]);
    setEnv({ ...GENERAL, NODE_ENV: 'production' });
    const script = await fresh();
    const stats = await script.registry.reencryptRegisteredSecrets({
      dryRun: false, executor: table.executor, registry: [mfaSpec(script.registry)], logger: silent,
    });
    expect(table.writes).toEqual([]);
    expect(stats.refused).toEqual([
      expect.objectContaining({ rowsLeft: 1, reason: expect.stringMatching(/MFA_ENCRYPTION_KEY is not set/) }),
    ]);
  });

  it('does not need the MFA key at all when no legacy row is left', async () => {
    const { own } = await seedWithApiKey();
    const table = usersTable([{ id: id(1), value: own }]);
    setEnv({ ...GENERAL, NODE_ENV: 'production' });
    const script = await fresh();
    const stats = await script.registry.reencryptRegisteredSecrets({
      dryRun: false, executor: table.executor, registry: [mfaSpec(script.registry)], logger: silent,
      // Nothing here is sealed with the general key, so nothing proves it either.
      allowUnprovenActiveKey: true,
    });
    expect(stats.keyRefusal).toBeNull();
    expect(stats.refused).toEqual([]);
    expect(stats.errors).toEqual([]);
    expect(table.writes).toEqual([]);
  });

  /** A value under an MFA key nobody holds: a row damaged or sealed under an earlier MFA key. */
  async function sealedUnderEarlierMfaKey(): Promise<string> {
    setEnv({ ...GENERAL, MFA_ENCRYPTION_KEY: 'test-earlier-mfa-key-material' });
    const earlier = await fresh();
    return earlier.mfa.encryptMfaTotpSecret(TOTP)!;
  }

  it('says the key is wrong only when none of the values already under the MFA key open', async () => {
    const { own: first } = await seedWithApiKey();
    const { own: second, legacy } = await seedWithApiKey();
    const table = usersTable([{ id: id(1), value: first }, { id: id(2), value: legacy }, { id: id(3), value: second }]);

    setEnv({ ...GENERAL, MFA_ENCRYPTION_KEY: OTHER_MFA_KEY });
    const script = await fresh();
    const stats = await script.registry.reencryptRegisteredSecrets({
      dryRun: false, executor: table.executor, registry: [mfaSpec(script.registry)], logger: silent,
    });
    expect(table.writes).toEqual([]);
    expect(stats.refused).toEqual([
      expect.objectContaining({ reason: expect.stringMatching(/none of the 2 value\(s\) already under the MFA key open with MFA_ENCRYPTION_KEY/) }),
    ]);
    expect(stats.unopenableOwnKeyRows).toEqual([]);
  });

  it('when some values under the MFA key open and one does not, names that user id and rewraps only once the operator has checked the key', async () => {
    const damaged = await sealedUnderEarlierMfaKey();
    const { own, legacy } = await seedWithApiKey();
    const table = usersTable([{ id: id(1), value: own }, { id: id(2), value: legacy }, { id: id(3), value: damaged }]);

    setEnv({ ...GENERAL, MFA_ENCRYPTION_KEY: API_MFA_KEY });
    const script = await fresh();
    const refused = await script.registry.reencryptRegisteredSecrets({
      dryRun: false, executor: table.executor, registry: [mfaSpec(script.registry)], logger: silent,
    });
    expect(table.writes).toEqual([]);
    expect(refused.refused).toEqual([
      expect.objectContaining({ reason: expect.stringMatching(/1 of 2 value\(s\) already under the MFA key open and 1 do not/) }),
    ]);
    expect(refused.refused[0]!.reason).toMatch(/--allow-unproven-mfa-key/);
    expect(refused.unopenableOwnKeyRows).toEqual([{ table: 'users', column: 'mfa_secret', rows: 1, ids: [id(3)] }]);

    const warn = vi.fn();
    const stats = await script.registry.reencryptRegisteredSecrets({
      dryRun: false, executor: table.executor, registry: [mfaSpec(script.registry)], logger: { ...silent, warn }, allowUnprovenMfaKey: true,
    });
    expect(stats.refused).toEqual([]);
    expect(stats.errors).toEqual([]);
    expect(table.writes).toEqual([id(2)]);
    expect(script.mfa.decryptMfaTotpSecret(table.rows[1]!.value)).toBe(TOTP);
    expect(table.rows[2]!.value).toBe(damaged);
    expect(stats.unopenableOwnKeyRows).toEqual([{ table: 'users', column: 'mfa_secret', rows: 1, ids: [id(3)] }]);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining(id(3)));
  });

  it('holding an earlier MFA key that opens one old row, it does not rewrap: "some open" alone does not prove the key', async () => {
    const earlierRow = await sealedUnderEarlierMfaKey();
    const { own, legacy } = await seedWithApiKey();
    const table = usersTable([{ id: id(1), value: own }, { id: id(2), value: legacy }, { id: id(3), value: earlierRow }]);

    setEnv({ ...GENERAL, MFA_ENCRYPTION_KEY: 'test-earlier-mfa-key-material' });
    const script = await fresh();
    const stats = await script.registry.reencryptRegisteredSecrets({
      dryRun: false, executor: table.executor, registry: [mfaSpec(script.registry)], logger: silent,
    });
    expect(table.writes).toEqual([]);
    expect(stats.refused).toHaveLength(1);
    expect(stats.refused[0]!.reason).toMatch(/MFA_ENCRYPTION_KEY here is an earlier key/);

    setEnv({ ...GENERAL, MFA_ENCRYPTION_KEY: API_MFA_KEY });
    const reader = await fresh();
    expect(reader.mfa.decryptMfaTotpSecret(table.rows[1]!.value)).toBe(TOTP);
  });

  it('verify keeps failing on an MFA value that does not open, names its user id, and passes once the operator accepts it', async () => {
    const damaged = await sealedUnderEarlierMfaKey();
    const { own } = await seedWithApiKey();
    const table = usersTable([{ id: id(1), value: own }, { id: id(3), value: damaged }]);
    setEnv({ ...GENERAL, MFA_ENCRYPTION_KEY: API_MFA_KEY });
    const script = await fresh();
    const registry = [mfaSpec(script.registry)];

    const failing = await script.verify.verifyRegisteredSecrets({ executor: table.executor, registry, logger: silent });
    expect(failing.ok).toBe(false);
    expect(failing.unopenable).toEqual([expect.objectContaining({ location: 'users.mfa_secret', rows: 1, ids: [id(3)] })]);
    const failingText = script.verify.formatRotationReport({ verify: failing, transient: [] }).join('\n');
    expect(failingText).toMatch(/VERIFY FAILED/);
    expect(failingText).toContain(`user id(s): ${id(3)}`);
    expect(failingText).toMatch(/--accept-unopenable-mfa-users/);
    expect(failingText).toMatch(/or MFA_ENCRYPTION_KEY here is an earlier key/);

    const accepted = await script.verify.verifyRegisteredSecrets({
      executor: table.executor, registry, logger: silent, acceptUnopenableMfaUserIds: [id(3)],
    });
    expect(accepted.ok).toBe(true);
    expect(accepted.unopenable).toEqual([]);
    expect(accepted.acceptedUnopenable).toEqual([{ location: 'users.mfa_secret', ids: [id(3)] }]);
    const acceptedText = script.verify.formatRotationReport({ verify: accepted, transient: [] }).join('\n');
    expect(acceptedText).toMatch(/VERIFY OK/);
    expect(acceptedText).toContain(`accepted as not opening (--accept-unopenable-mfa-users): ${id(3)}`);
  });

  it('verify does not accept MFA values that do not open when none under the MFA key opens: the key is wrong', async () => {
    const { own } = await seedWithApiKey();
    const table = usersTable([{ id: id(1), value: own }]);
    setEnv({ ...GENERAL, MFA_ENCRYPTION_KEY: OTHER_MFA_KEY });
    const script = await fresh();

    const verify = await script.verify.verifyRegisteredSecrets({
      executor: table.executor, registry: [mfaSpec(script.registry)], logger: silent, acceptUnopenableMfaUserIds: [id(1)],
    });
    expect(verify.ok).toBe(false);
    expect(verify.acceptedUnopenable).toEqual([]);
    const text = script.verify.formatRotationReport({ verify, transient: [] }).join('\n');
    expect(text).toMatch(/none of the 1 value\(s\) under the MFA key open/);
  });
});
