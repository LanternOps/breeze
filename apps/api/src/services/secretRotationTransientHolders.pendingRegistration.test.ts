import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../db', () => ({
  db: {},
  withSystemDbAccessContext: vi.fn(),
  withSystemDbAccessContextIsolated: vi.fn(async (fn: () => Promise<unknown>) => fn()),
}));

// In-memory Redis stand-in: the index read and the one Lua script pending sign-ups write with,
// and the cursor scan the completion check reads with. SCAN hands back one key
// per page whatever COUNT asks for, so the cursor loop is exercised. There is
// no KEYS command: a holder that tried a blocking KEYS would throw here.
const store = new Map<string, string>();
const fakeRedis = {
  get: vi.fn(async (key: string) => store.get(key) ?? null),
  // Compare-and-set, as SUPERSEDE_AND_STORE_SCRIPT: KEYS[3] is the old token's key.
  eval: vi.fn(async (_script: string, numKeys: number, ...rest: string[]) => {
    const [emailIndexKey, newPendingKey, prevPendingKey] = rest.slice(0, numKeys) as [string, string, string?];
    const [, sealed, tokenHash, expectedPrev] = rest.slice(numKeys) as [string, string, string, string];
    if ((store.get(emailIndexKey) ?? '') !== expectedPrev) return 0;
    if (prevPendingKey) store.delete(prevPendingKey);
    store.set(newPendingKey, sealed);
    store.set(emailIndexKey, tokenHash);
    return 1;
  }),
  scan: vi.fn(async (cursor: string, _match: 'MATCH', pattern: string, _count: 'COUNT', _n: number) => {
    const prefix = pattern.endsWith('*') ? pattern.slice(0, -1) : pattern;
    const keys = [...store.keys()].filter((k) => k.startsWith(prefix)).sort();
    const at = Number(cursor);
    const next = at + 1 >= keys.length ? '0' : String(at + 1);
    return [next, keys.slice(at, at + 1)] as [string, string[]];
  }),
  mget: vi.fn(async (...keys: string[]) => keys.map((k) => store.get(k) ?? null)),
};

vi.mock('./redis', () => ({
  getRedis: () => fakeRedis,
}));

import { createPendingRegistration } from './pendingRegistration';
import { sealServerSealedGrant } from './serverSealedGrant';
import {
  TRANSIENT_SECRET_HOLDERS,
  reportTransientSecretHolders,
  transientCompletionLine,
  transientHoldersIncomplete,
  type TransientHolderReport,
} from './secretRotationTransientHolders';
import { formatRotationReport, rotationVerifyPassed } from './secretRotationVerify';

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

const HOLDER = 'redis:pending-reg';

/** The database holders report nothing, so only the Redis holders decide. */
const emptyExecutor = { execute: vi.fn(async () => [{ present: true, live: 0, old: 0 }]) };

/** A registered-column pass that found nothing outstanding. */
const cleanVerify = {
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

function signup(email: string) {
  return createPendingRegistration({
    email,
    companyName: 'Acme',
    name: 'Admin',
    passwordHash: 'argon2-hash',
    acceptTerms: true,
    termsVersion: 'v1',
    hostedExpectation: true,
  });
}

async function report(): Promise<{ all: TransientHolderReport[]; pending: TransientHolderReport }> {
  const all = await reportTransientSecretHolders({ executor: emptyExecutor, redis: fakeRedis, activeKeyId: 'new' });
  const pending = all.find((r) => r.name === HOLDER);
  expect(pending, `${HOLDER} is reported`).toBeDefined();
  return { all, pending: pending! };
}

describe('transient holder: pending sign-up records', () => {
  beforeEach(() => {
    store.clear();
    fakeRedis.scan.mockClear();
    fakeRedis.mget.mockClear();
    setEnv(ROTATING);
  });

  afterEach(() => {
    for (const key of ENV_KEYS) {
      if (originalEnv[key] === undefined) delete process.env[key];
      else process.env[key] = originalEnv[key];
    }
  });

  it('is one of the holders the rotation tool reports', () => {
    expect(TRANSIENT_SECRET_HOLDERS.map((h) => h.name)).toContain(HOLDER);
  });

  it('counts and names a pending sign-up sealed under an old key id, and not one under the active key', async () => {
    setEnv(OLD);
    await signup('before@corp.example');
    setEnv(ROTATING);
    await signup('after@corp.example');

    const { all, pending } = await report();
    expect(pending).toMatchObject({ status: 'counted', liveItems: 2, oldKeyItems: 1 });
    // The email index keys (`pending-reg-email:`) hold no sealed value and are not read as records.
    expect(fakeRedis.scan).toHaveBeenCalledWith(expect.any(String), 'MATCH', 'pending-reg:*', 'COUNT', 500);

    const line = transientCompletionLine(all);
    expect(line).toMatch(/old key must stay configured: 1 transient item\(s\)/i);
    const text = formatRotationReport({ verify: cleanVerify, transient: all }).join('\n');
    expect(text).toContain(`${HOLDER}: 2 live item(s), 1 under an old key id — lifetime: 1 hour`);
    expect(text).not.toMatch(/VERIFY OK/);
    expect(rotationVerifyPassed(cleanVerify, all)).toBe(false);
  });

  it('passes once every pending sign-up is under the active key', async () => {
    await signup('one@corp.example');
    await signup('two@corp.example');

    const { all, pending } = await report();
    expect(pending).toMatchObject({ status: 'counted', liveItems: 2, oldKeyItems: 0 });
    expect(transientHoldersIncomplete(all)).toEqual([]);
    expect(transientCompletionLine(all)).toMatch(/no counted transient holder carries an old key id/i);
    expect(formatRotationReport({ verify: cleanVerify, transient: all }).join('\n')).toMatch(/VERIFY OK/);
    expect(rotationVerifyPassed(cleanVerify, all)).toBe(true);
  });

  it('an empty store counts zero and passes', async () => {
    const { all, pending } = await report();
    expect(pending).toMatchObject({ status: 'counted', liveItems: 0, oldKeyItems: 0 });
    expect(rotationVerifyPassed(cleanVerify, all)).toBe(true);
  });

  it('a stored value it cannot read as a sealed record leaves the holder uncounted, never a silent pass', async () => {
    await signup('honest@corp.example');
    store.set(`pending-reg:${'a'.repeat(64)}`, 'not a sealed grant');
    store.set(`pending-reg:${'b'.repeat(64)}`, 'sg1.%%%.sig');
    // A well-formed grant whose claims carry no encrypted record body.
    store.set(
      `pending-reg:${'c'.repeat(64)}`,
      sealServerSealedGrant('pending-registration', `pending-reg:${'c'.repeat(64)}`, { body: 'plain' }, { ttlSeconds: 3600 }),
    );

    const { all, pending } = await report();
    expect(pending.status).toBe('not_counted');
    expect(pending.reason).toMatch(/3 stored value\(s\) could not be read as a sealed sign-up record/);
    expect(pending).toMatchObject({ liveItems: 1, oldKeyItems: 0 });
    expect(transientHoldersIncomplete(all)).toEqual([HOLDER]);
    const text = formatRotationReport({ verify: cleanVerify, transient: all }).join('\n');
    expect(text).toContain(`${HOLDER}: COULD NOT BE COUNTED`);
    expect(text).toMatch(new RegExp(`VERIFY INCOMPLETE: 1 transient holder\\(s\\) could not be counted \\(${HOLDER}\\)`));
    expect(text).not.toMatch(/VERIFY OK/);
    expect(rotationVerifyPassed(cleanVerify, all)).toBe(false);
  });

  it('says it cannot count pending sign-ups when Redis is not reachable', async () => {
    const all = await reportTransientSecretHolders({ executor: emptyExecutor, redis: null, activeKeyId: 'new' });
    const pending = all.find((r) => r.name === HOLDER)!;
    expect(pending.status).toBe('not_counted');
    expect(pending.reason).toMatch(/Redis/);
  });
});
