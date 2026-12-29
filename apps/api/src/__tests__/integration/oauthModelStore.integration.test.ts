/**
 * Real-Redis coverage for #13656 W4e: the OAuth provider models that have no
 * Postgres table are kept in Redis when Redis is configured, so one written on
 * one API process is read, expired and destroyed the same way on another.
 *
 * Two logical API processes run in this one Node process: A and B are two
 * module graphs (vi.resetModules), each with its own adapter module and its own
 * Redis client, against the same Redis. The pattern is the one of
 * clusterWaiters.integration.test.ts. `down` is a third graph whose configured
 * Redis does not answer.
 *
 * Run:
 *   pnpm test-stack up
 *   cd apps/api && npx vitest run --config vitest.integration.config.ts \
 *     src/__tests__/integration/oauthModelStore.integration.test.ts
 */
import './setup';

import { createHash, randomUUID } from 'crypto';
import { once } from 'events';
import { createServer } from 'http';
import type { AddressInfo } from 'net';
import { eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Provider } from 'oidc-provider';
import { oauthRevocationRetries } from '../../db/schema';
import { sealServerSealedGrant } from '../../services/serverSealedGrant';
import { createPartner, createUser } from './db-utils';
import { getTestDb, getTestRedis } from './setup';

interface Instance {
  adapter: typeof import('../../oauth/adapter');
  store: typeof import('../../oauth/redisModelStore');
  revocation: typeof import('../../oauth/revocationCache');
  redis: typeof import('../../services/redis');
  db: typeof import('../../db');
}

/** One import at a time, never in a Promise.all (#11483; see the shards suite). */
async function loadInstance(): Promise<Instance> {
  vi.resetModules();
  const redis = await import('../../services/redis');
  const db = await import('../../db');
  const adapter = await import('../../oauth/adapter');
  const store = await import('../../oauth/redisModelStore');
  const revocation = await import('../../oauth/revocationCache');
  return { adapter, store, revocation, redis, db };
}

/** The provider's models without a Postgres table. */
const MODELS = [
  'AccessToken',
  'BackchannelAuthenticationRequest',
  'ClientCredentials',
  'DeviceCode',
  'InitialAccessToken',
  'PreAuthorizedCode',
  'PushedAuthorizationRequest',
  'RegistrationAccessToken',
  'ReplayDetection',
] as const;

let A: Instance;
let B: Instance;
let down: Instance;

beforeAll(async () => {
  vi.stubEnv('NODE_ENV', 'staging');
  A = await loadInstance();
  B = await loadInstance();
  // Port 1 refuses. Loaded, and its client created, while the address points there.
  vi.stubEnv('REDIS_URL', 'redis://:unused@127.0.0.1:1');
  vi.stubEnv('REDIS_COMMAND_TIMEOUT_MS', '500');
  down = await loadInstance();
  down.redis.getRedis();
  vi.unstubAllEnvs();
  expect(A.adapter.BreezeOidcAdapter).not.toBe(B.adapter.BreezeOidcAdapter);
}, 60_000);

// The shared setup resets the database and Redis before each test and insists on
// NODE_ENV=test for that, so the store's environment is set after it, per test.
beforeEach(() => { vi.stubEnv('NODE_ENV', 'staging'); });
afterEach(() => { vi.unstubAllEnvs(); });

afterAll(async () => {
  for (const instance of [A, B, down]) {
    instance.redis.getRedis()?.disconnect();
    await instance.redis.closeRedis();
    await instance.db.closeDb();
  }
});

const adapter = (instance: Instance, model: string) => new instance.adapter.BreezeOidcAdapter(model);
const keys = () => getTestRedis().keys('oauth:model*');
/** A record as the store keeps it: sealed for its own key. */
const sealedRecord = (key: string, expiresAt: number | null) => sealServerSealedGrant('oauth-provider-model', key,
  { payload: {}, restoreJti: true, save: randomUUID(), expiresAt }, { ttlSeconds: expiresAt === null ? null : 61 });
const sleep = (ms: number) => new Promise<void>((done) => { setTimeout(done, ms); });

describe('an OAuth provider model without a table, on two API processes', () => {
  it.each(MODELS)('a %s written on A is read on B', async (model) => {
    const id = randomUUID();
    const payload = { jti: id, kind: model, clientId: 'c1', nested: { scope: 'mcp:read' } };
    await adapter(A, model).upsert(id, payload, 60);
    await expect(adapter(B, model).find(id)).resolves.toEqual(payload);
    await expect(adapter(A, model).find(id)).resolves.toEqual(payload);
    // The same id under another model is another record.
    await expect(adapter(B, model === 'DeviceCode' ? 'AccessToken' : 'DeviceCode').find(id)).resolves.toBeUndefined();
  });

  it('every model expires for both with the TTL the provider gave', async () => {
    for (const model of MODELS) await adapter(A, model).upsert('short', { jti: 'short' }, 3);
    for (const model of MODELS) await expect(adapter(B, model).find('short'), model).resolves.toEqual({ jti: 'short' });
    await sleep(3_100);
    for (const model of MODELS) {
      await expect(adapter(A, model).find('short'), model).resolves.toBeUndefined();
      await expect(adapter(B, model).find('short'), model).resolves.toBeUndefined();
    }
  }, 15_000);

  it('keeps the exact TTL in Redis, and none for a model saved without one', async () => {
    await adapter(A, 'PushedAuthorizationRequest').upsert('with-ttl', { jti: 'with-ttl' }, 60);
    await adapter(A, 'RegistrationAccessToken').upsert('no-ttl', { jti: 'no-ttl' });
    const entry = (model: string, id: string) =>
      `oauth:model:${model}:${createHash('sha256').update(id).digest('hex')}`;
    const ttl = await getTestRedis().pttl(entry('PushedAuthorizationRequest', 'with-ttl'));
    expect(ttl).toBeGreaterThan(55_000);
    expect(ttl).toBeLessThanOrEqual(60_000);
    expect(await getTestRedis().pttl(entry('RegistrationAccessToken', 'no-ttl'))).toBe(-1);
  });

  it('a record saved with no time left is not stored', async () => {
    await adapter(A, 'ReplayDetection').upsert('late', { jti: 'late' }, 0);
    await adapter(A, 'PushedAuthorizationRequest').upsert('late', { jti: 'late' }, -5);
    await expect(adapter(A, 'ReplayDetection').find('late')).resolves.toBeUndefined();
    expect(await keys()).toEqual([]);
  });

  it.each(MODELS.filter((m) => m !== 'AccessToken'))('a %s destroyed on B is gone on A', async (model) => {
    await adapter(A, model).upsert('gone', { jti: 'gone' }, 60);
    await adapter(B, model).destroy('gone');
    await expect(adapter(A, model).find('gone')).resolves.toBeUndefined();
    expect(await keys()).toEqual([]);
  });

  it('an opaque AccessToken written on A and revoked on B is marked revoked and gone on A', async () => {
    const id = randomUUID();
    const exp = Math.floor(Date.now() / 1000) + 600;
    await adapter(A, 'AccessToken').upsert(id, { jti: id, exp, accountId: randomUUID() }, 600);
    await adapter(B, 'AccessToken').destroy(id);
    await expect(A.revocation.isJtiRevoked(id)).resolves.toBe(true);
    await expect(adapter(A, 'AccessToken').find(id)).resolves.toBeUndefined();
    expect(await keys()).toEqual([]);
  });

  it('reads only what the API sealed for that very record', async () => {
    const entry = (model: string, id: string) => `oauth:model:${model}:${createHash('sha256').update(id).digest('hex')}`;
    const redis = getTestRedis();
    const record = { payload: { clientId: 'c1', kind: 'RegistrationAccessToken' }, restoreJti: true, save: 'x', expiresAt: null };
    const seal = (at: string) => sealServerSealedGrant('oauth-provider-model', at, record, { ttlSeconds: null });
    const key = entry('RegistrationAccessToken', 'token-1');
    for (const value of [
      JSON.stringify(record),
      seal(entry('RegistrationAccessToken', 'another-id')),
      seal(entry('InitialAccessToken', 'token-1')),
      sealServerSealedGrant('password-reset', key, record, { ttlSeconds: 60 }),
      seal(key).replace(/[^.]+$/, 'A'.repeat(43)),
    ]) {
      await redis.set(key, value);
      await expect(adapter(A, 'RegistrationAccessToken').find('token-1')).resolves.toBeUndefined();
    }
    await redis.set(key, seal(key));
    await expect(adapter(B, 'RegistrationAccessToken').find('token-1')).resolves.toMatchObject({ clientId: 'c1', jti: 'token-1' });
    // A replay record nobody can read still refuses the second use.
    await redis.set(entry('ReplayDetection', 'proof'), 'overwritten', 'PX', 60_000);
    await expect(adapter(A, 'ReplayDetection').upsert('proof', { jti: 'proof' }, 60)).rejects.toThrow();
  });

  it('writes neither the id nor its copy in the payload to Redis', async () => {
    const id = `secret-${randomUUID()}`;
    for (const model of MODELS) await adapter(A, model).upsert(id, { jti: id, clientId: 'c1' }, 60);
    const stored = await keys();
    expect(stored.length).toBeGreaterThanOrEqual(MODELS.length);
    for (const key of stored) {
      expect(key).not.toContain(id);
      const kind = await getTestRedis().type(key);
      const value = kind === 'zset'
        ? JSON.stringify(await getTestRedis().zrange(key, 0, -1))
        : await getTestRedis().get(key);
      expect(value, key).not.toContain(id);
      if (kind !== 'zset') expect(Buffer.from(value!.split('.')[1]!, 'base64url').toString('utf8'), key).not.toContain(id);
    }
  });

  it('holds a model under its cap by dropping the oldest records, whichever process wrote them', async () => {
    const cap = 5;
    for (let i = 0; i <= cap; i += 1) {
      await (i % 2 ? B : A).store.saveRedisModel('PushedAuthorizationRequest', `p${i}`, { jti: `p${i}` }, { expiresInSeconds: 60, cap });
    }
    await expect(adapter(B, 'PushedAuthorizationRequest').find('p0')).resolves.toBeUndefined();
    for (let i = 1; i <= cap; i += 1) {
      await expect(adapter(B, 'PushedAuthorizationRequest').find(`p${i}`), `p${i}`).resolves.toEqual({ jti: `p${i}` });
    }
    // Saving a record again keeps it and makes it the newest; nothing else is dropped for it.
    await A.store.saveRedisModel('PushedAuthorizationRequest', 'p1', { jti: 'p1' }, { expiresInSeconds: 60, cap });
    await A.store.saveRedisModel('PushedAuthorizationRequest', 'p6', { jti: 'p6' }, { expiresInSeconds: 60, cap });
    await expect(adapter(B, 'PushedAuthorizationRequest').find('p1')).resolves.toEqual({ jti: 'p1' });
    await expect(adapter(B, 'PushedAuthorizationRequest').find('p2')).resolves.toBeUndefined();
  });

  // #14376 item 2: with mixed TTLs, an expired newer record leaves the index
  // before a live older one is dropped for room.
  it('drops records that have expired before it drops a live older one for room', async () => {
    const cap = 2;
    const save = (i: Instance, id: string, ttl: number) => i.store.saveRedisModel('PushedAuthorizationRequest', id, { jti: id }, { expiresInSeconds: ttl, cap });
    await save(A, 'live-old', 60);
    await save(B, 'short-new', 1);
    await new Promise((resolve) => setTimeout(resolve, 1_200));
    await save(A, 'live-new', 60);

    await expect(adapter(B, 'PushedAuthorizationRequest').find('live-old')).resolves.toEqual({ jti: 'live-old' });
    await expect(adapter(B, 'PushedAuthorizationRequest').find('live-new')).resolves.toEqual({ jti: 'live-new' });
    expect(await getTestRedis().zcard('oauth:model-index:PushedAuthorizationRequest')).toBe(2);

    // The cap still holds once nothing has expired.
    await save(B, 'live-newest', 60);
    await expect(adapter(A, 'PushedAuthorizationRequest').find('live-old')).resolves.toBeUndefined();
    await expect(adapter(A, 'PushedAuthorizationRequest').find('live-newest')).resolves.toEqual({ jti: 'live-newest' });
  });

  it('an index written by the previous release, with no expiry index, still holds the cap', async () => {
    const hash = (id: string) => createHash('sha256').update(id).digest('hex');
    const redis = getTestRedis();
    // What the previous release leaves: records and an insertion-ordered index, nothing else.
    for (const [i, id] of ['old-1', 'old-2'].entries()) {
      const key = `oauth:model:PushedAuthorizationRequest:${hash(id)}`;
      await redis.set(key, sealedRecord(key, Date.now() + 60_000), 'PX', 60_000);
      await redis.zadd('oauth:model-index:PushedAuthorizationRequest', i + 1, hash(id));
    }
    await A.store.saveRedisModel('PushedAuthorizationRequest', 'new-1', { jti: 'new-1' }, { expiresInSeconds: 60, cap: 2 });

    await expect(adapter(B, 'PushedAuthorizationRequest').find('old-1')).resolves.toBeUndefined();
    await expect(adapter(B, 'PushedAuthorizationRequest').find('old-2')).resolves.toEqual({ jti: 'old-2' });
    await expect(adapter(B, 'PushedAuthorizationRequest').find('new-1')).resolves.toEqual({ jti: 'new-1' });
  });

  // The previous release's members carry no expiry score, so an inherited
  // record that has already expired would still count toward the cap.
  it('an expired record inherited from the previous release leaves before a live older one is dropped for room', async () => {
    const hash = (id: string) => createHash('sha256').update(id).digest('hex');
    const redis = getTestRedis();
    const record = (id: string) => `oauth:model:PushedAuthorizationRequest:${hash(id)}`;
    // Previous release: an older live record A, a newer B whose record has expired.
    await redis.set(record('inherited-a'), sealedRecord(record('inherited-a'), Date.now() + 60_000), 'PX', 60_000);
    await redis.zadd('oauth:model-index:PushedAuthorizationRequest', 1, hash('inherited-a'), 2, hash('inherited-b'));

    await A.store.saveRedisModel('PushedAuthorizationRequest', 'arrives-c', { jti: 'arrives-c' }, { expiresInSeconds: 60, cap: 2 });

    await expect(adapter(B, 'PushedAuthorizationRequest').find('inherited-a')).resolves.toEqual({ jti: 'inherited-a' });
    await expect(adapter(B, 'PushedAuthorizationRequest').find('arrives-c')).resolves.toEqual({ jti: 'arrives-c' });
    expect(await redis.zrange('oauth:model-index:PushedAuthorizationRequest', 0, -1))
      .toEqual([hash('inherited-a'), hash('arrives-c')]);
    // A is now scored by its own record's TTL; the two indexes agree again.
    const scoreA = Number(await redis.zscore('oauth:model-expiry:PushedAuthorizationRequest', hash('inherited-a')));
    expect(scoreA).toBeGreaterThan(Date.now() + 55_000);
    expect(scoreA).toBeLessThanOrEqual(Date.now() + 60_000);
    expect(await redis.zcard('oauth:model-expiry:PushedAuthorizationRequest')).toBe(2);
  });

  it('an inherited record without a TTL is scored as never expiring, and a stale expiry entry is removed', async () => {
    const hash = (id: string) => createHash('sha256').update(id).digest('hex');
    const redis = getTestRedis();
    await redis.set(`oauth:model:RegistrationAccessToken:${hash('forever')}`, JSON.stringify({
      payload: {}, restoreJti: true, save: randomUUID(), expiresAt: null,
    }));
    await redis.zadd('oauth:model-index:RegistrationAccessToken', 1, hash('forever'));
    // A member a previous-release writer dropped from the index only.
    await redis.zadd('oauth:model-expiry:RegistrationAccessToken', Date.now() + 60_000, hash('dropped'));
    await redis.zadd('oauth:model-index:RegistrationAccessToken', 2, hash('unscored-gone'));

    await adapter(A, 'RegistrationAccessToken').upsert('next', { jti: 'next' }, 60);

    expect(await redis.zscore('oauth:model-expiry:RegistrationAccessToken', hash('forever'))).toBe('inf');
    expect(await redis.zscore('oauth:model-expiry:RegistrationAccessToken', hash('dropped'))).toBeNull();
    expect(await redis.zscore('oauth:model-index:RegistrationAccessToken', hash('unscored-gone'))).toBeNull();
    expect(await redis.zcard('oauth:model-index:RegistrationAccessToken'))
      .toBe(await redis.zcard('oauth:model-expiry:RegistrationAccessToken'));
  });

  it('trims more expired entries than one ZREM call takes', async () => {
    const redis = getTestRedis();
    const members = Array.from({ length: 2_500 }, (_, i) => `expired-${i}`);
    await redis.zadd('oauth:model-index:PushedAuthorizationRequest', ...members.flatMap((m, i) => [i + 1, m]));
    await redis.zadd('oauth:model-expiry:PushedAuthorizationRequest', ...members.flatMap((m) => [1, m]));

    await A.store.saveRedisModel('PushedAuthorizationRequest', 'after', { jti: 'after' }, { expiresInSeconds: 60, cap: 10 });

    expect(await redis.zcard('oauth:model-index:PushedAuthorizationRequest')).toBe(1);
    expect(await redis.zcard('oauth:model-expiry:PushedAuthorizationRequest')).toBe(1);
    await expect(adapter(B, 'PushedAuthorizationRequest').find('after')).resolves.toEqual({ jti: 'after' });
  });

  it('scores a record saved again without a TTL as never expiring, and keeps no expiry entry once destroyed', async () => {
    const hash = (id: string) => createHash('sha256').update(id).digest('hex');
    const expiryKey = 'oauth:model-expiry:RegistrationAccessToken';
    await adapter(A, 'RegistrationAccessToken').upsert('exp-1', { jti: 'exp-1' }, 60);
    await adapter(A, 'RegistrationAccessToken').upsert('exp-2', { jti: 'exp-2' }, 60);
    expect(await getTestRedis().zscore(expiryKey, hash('exp-1'))).not.toBeNull();

    await adapter(B, 'RegistrationAccessToken').upsert('exp-1', { jti: 'exp-1' });
    expect(await getTestRedis().zscore(expiryKey, hash('exp-1'))).toBe('inf');
    // Follows the index: no end once a record without a TTL is in it.
    expect(await getTestRedis().pttl(expiryKey)).toBe(-1);
    await adapter(B, 'RegistrationAccessToken').destroy('exp-2');
    expect(await getTestRedis().zscore(expiryKey, hash('exp-2'))).toBeNull();
  });

  it('the cap index does not outlive the records of a model that expires', async () => {
    await adapter(A, 'PushedAuthorizationRequest').upsert('idx-1', { jti: 'idx-1' }, 60);
    await adapter(A, 'PushedAuthorizationRequest').upsert('idx-2', { jti: 'idx-2' }, 1);
    const ttl = await getTestRedis().pttl('oauth:model-index:PushedAuthorizationRequest');
    expect(ttl).toBeGreaterThan(55_000);
    expect(ttl).toBeLessThanOrEqual(60_000);
    const expiryTtl = await getTestRedis().pttl('oauth:model-expiry:PushedAuthorizationRequest');
    expect(expiryTtl).toBeGreaterThan(55_000);
    expect(expiryTtl).toBeLessThanOrEqual(60_000);
    await adapter(A, 'RegistrationAccessToken').upsert('idx-3', { jti: 'idx-3' });
    await adapter(A, 'RegistrationAccessToken').upsert('idx-4', { jti: 'idx-4' }, 60);
    expect(await getTestRedis().pttl('oauth:model-index:RegistrationAccessToken')).toBe(-1);
  });
});

describe('through the provider library', () => {
  const provider = (instance: Instance) => new Provider('https://issuer.example', {
    adapter: instance.adapter.BreezeOidcAdapter as never,
    features: { devInteractions: { enabled: false } },
  }) as unknown as {
    ReplayDetection: { unique(iss: string, jti: string, exp: number): Promise<boolean> };
    PushedAuthorizationRequest: {
      new (input: Record<string, unknown>): { save(ttl: number): Promise<string> };
      find(id: string): Promise<{ jti: string; request: string; isValid: boolean } | undefined>;
    };
    RegistrationAccessToken: {
      new (input: Record<string, unknown>): { save(): Promise<string> };
      find(id: string): Promise<{ clientId: string } | undefined>;
    };
  };
  const inAMinute = () => Math.floor(Date.now() / 1000) + 60;

  it('a proof accepted once on A is refused the second time on either', async () => {
    const [a, b] = [provider(A), provider(B)];
    const jti = randomUUID();
    await expect(a.ReplayDetection.unique('client', jti, inAMinute())).resolves.toBe(true);
    await expect(b.ReplayDetection.unique('client', jti, inAMinute())).resolves.toBe(false);
    await expect(a.ReplayDetection.unique('client', jti, inAMinute())).resolves.toBe(false);
  });

  it('of concurrent presentations of one proof on both, exactly one is accepted', async () => {
    const [a, b] = [provider(A), provider(B)];
    const jti = randomUUID();
    const results = await Promise.allSettled(
      Array.from({ length: 12 }, (_, i) => (i % 2 ? a : b).ReplayDetection.unique('client', jti, inAMinute())),
    );
    expect(results.filter((r) => r.status === 'fulfilled' && r.value)).toHaveLength(1);
    for (const r of results) {
      if (r.status === 'rejected') expect(r.reason).toMatchObject({ error: 'invalid_request', statusCode: 400 });
    }
  });

  it('a first presentation stays accepted when the client has to send the save again', async () => {
    const redis = A.redis.getRedis()!;
    const original = redis.eval.bind(redis) as (...args: unknown[]) => Promise<unknown>;
    const spy = vi.spyOn(redis, 'eval').mockImplementationOnce((async (...args: unknown[]) => {
      await original(...args);
      return original(...args);
    }) as never);
    const jti = randomUUID();
    await expect(provider(A).ReplayDetection.unique('client', jti, inAMinute())).resolves.toBe(true);
    expect(spy).toHaveBeenCalledOnce();
    spy.mockRestore();
    await expect(provider(B).ReplayDetection.unique('client', jti, inAMinute())).resolves.toBe(false);
  });

  it('a damaged record reads as no record, not as a server fault', async () => {
    await adapter(A, 'PushedAuthorizationRequest').upsert('damaged', { jti: 'damaged' }, 60);
    const [key] = await getTestRedis().keys('oauth:model:PushedAuthorizationRequest:*');
    await getTestRedis().set(key!, '{');
    await expect(adapter(B, 'PushedAuthorizationRequest').find('damaged')).resolves.toBeUndefined();
  });

  it('a pushed request saved on A is valid on B', async () => {
    const id = await new (provider(A).PushedAuthorizationRequest)({ request: 'header.payload.' }).save(60);
    await expect(provider(B).PushedAuthorizationRequest.find(id)).resolves
      .toMatchObject({ jti: id, request: 'header.payload.', isValid: true });
  });

  it('a registration access token issued on A is found on B', async () => {
    const value = await new (provider(A).RegistrationAccessToken)({ clientId: 'c1' }).save();
    await expect(provider(B).RegistrationAccessToken.find(value)).resolves.toMatchObject({ clientId: 'c1' });
  });
});

describe('an opaque AccessToken revoked while Redis fails', () => {
  it('at the revocation endpoint: when Redis fails after the token was found, the revocation is queued in Postgres', async () => {
    const broken = () => Promise.reject(new Error('Command timed out'));
    const partner = await createPartner();
    const user = await createUser({ partnerId: partner.id, email: `w4e-${randomUUID()}@example.test` });
    const id = randomUUID();
    const exp = Math.floor(Date.now() / 1000) + 600;
    await adapter(A, 'AccessToken').upsert(id, {
      jti: id, kind: 'AccessToken', iat: exp - 600, exp, accountId: user.id, clientId: 'c1', grantId: 'g1',
    }, 600);
    const provider = new Provider('http://issuer.example', {
      adapter: A.adapter.BreezeOidcAdapter as never,
      clients: [{ client_id: 'c1', token_endpoint_auth_method: 'none', redirect_uris: ['https://client.example/cb'] }],
      features: { devInteractions: { enabled: false }, revocation: { enabled: true } },
    });
    provider.on('server_error', () => {});
    const server = createServer(provider.callback()).listen(0, '127.0.0.1');
    await once(server, 'listening');
    const redis = A.redis.getRedis()!;
    const get = redis.get.bind(redis);
    let found = false;
    vi.spyOn(redis, 'get').mockImplementation((async (key: string) => {
      if (found) return broken();
      const value = await get(key);
      found = value !== null;
      return value;
    }) as never);
    vi.spyOn(redis, 'set').mockImplementation(broken as never);
    vi.spyOn(redis, 'multi').mockImplementation(() => { throw new Error('Command timed out'); });
    try {
      const res = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/token/revocation`, {
        method: 'POST',
        body: new URLSearchParams({ token: id, token_type_hint: 'access_token', client_id: 'c1' }),
      });
      expect(found).toBe(true);
      expect(res.status).toBe(503);
      expect(await res.json()).toMatchObject({ error: 'temporarily_unavailable' });
    } finally {
      vi.restoreAllMocks();
      server.close();
    }
    const queued = await getTestDb().select().from(oauthRevocationRetries).where(eq(oauthRevocationRetries.markerId, id));
    expect(queued).toMatchObject([{ userId: user.id, markerType: 'jti', completedAt: null }]);
    expect(Math.floor(queued[0]!.expiresAt.getTime() / 1000)).toBe(exp);
  });
});

it('an AccessToken destroyed in a request that loaded another one is marked with its own expiry', async () => {
  const id = randomUUID();
  const now = Math.floor(Date.now() / 1000);
  await adapter(A, 'AccessToken').upsert(id, { jti: id, exp: now + 600, accountId: randomUUID() }, 600);
  const ctx = vi.spyOn(Provider, 'ctx', 'get').mockReturnValue({
    oidc: { entities: { AccessToken: { jti: 'another', exp: now + 60, accountId: randomUUID() } } },
  } as never);
  try {
    await adapter(A, 'AccessToken').destroy(id);
  } finally {
    ctx.mockRestore();
  }
  expect(await getTestRedis().ttl(`oauth:revoked:${id}`)).toBeGreaterThan(500);
});

describe('with Redis configured and not answering', () => {
  it.each(MODELS)('%s: every operation is refused as temporarily unavailable, and nothing is kept in memory', async (model) => {
    const refused = { error: 'temporarily_unavailable', statusCode: 503, expose: true };
    const store = adapter(down, model);
    await expect(store.upsert('x', { jti: 'x' }, 60)).rejects.toMatchObject(refused);
    await expect(store.find('x')).rejects.toMatchObject(refused);
    await expect(store.destroy('x')).rejects.toMatchObject(refused);
    expect(down.adapter._inMemoryEntryCountForTests(model)).toBe(0);
  }, 20_000);
});

describe('with Redis not configured', () => {
  it.each(MODELS)('%s stays in this process, and Redis is not asked', async (model) => {
    for (const name of ['REDIS_URL', 'REDIS_HOST', 'REDIS_PASSWORD', 'REDIS_PASSWORD_FILE']) vi.stubEnv(name, '');
    try {
      const store = adapter(A, model);
      await store.upsert('mem', { jti: 'mem' }, 60);
      await expect(store.find('mem')).resolves.toEqual({ jti: 'mem' });
      await expect(adapter(B, model).find('mem')).resolves.toBeUndefined();
      expect(A.adapter._inMemoryEntryCountForTests(model)).toBe(1);
      expect(await keys()).toEqual([]);
    } finally {
      A.adapter._resetInMemoryStoreForTests();
    }
  });
});
