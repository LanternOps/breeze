/**
 * Portal registration W2 (#11379): capability tokens are consumed ATOMICALLY
 * (Review Focus 4 — the invite link double-clicked or opened in two tabs gives
 * exactly one activation): new ones on real Postgres, ones of an earlier version on
 * real Redis.
 *
 * Before W2 the invite token was read and deleted in two round trips, so two
 * concurrent consumers could both read it. The Lua GET+DEL runs as one
 * server-side step.
 *
 * Run:
 *   pnpm test-stack up
 *   cd apps/api && npx vitest run -c vitest.integration.config.ts \
 *     src/__tests__/integration/portalCapabilityTokens.integration.test.ts
 */
import './setup';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { __testOnly } from '../../routes/portal/capabilityTokens';
import { createMailLink } from '../../services/mailLinks/store';
import { closeRedis, getRedis } from '../../services/redis';
import { previousAccessRequest, previousPortalLink, type PreviousVersionEntry } from '../../testUtils/previousVersionLinks';

const RUN = !!process.env.REDIS_URL;

describe.skipIf(!RUN)('portal capability token consume against real Redis', () => {
  afterAll(async () => { await closeRedis(); });

  it('two concurrent consumes of one token: exactly one wins', async () => {
    const redis = getRedis()!;
    const key = `portal:invite:${randomUUID()}`;
    await redis.set(key, '{"v":2}', 'EX', 60);
    const [a, b] = await Promise.all([
      __testOnly.consumeFromRedis(redis, key),
      __testOnly.consumeFromRedis(redis, key),
    ]);
    expect([a, b].filter(Boolean)).toEqual(['{"v":2}']);
    expect(await redis.exists(key)).toBe(0);
  });

  it('many concurrent consumes still yield exactly one value', async () => {
    const redis = getRedis()!;
    const key = `portal:reset:${randomUUID()}`;
    await redis.set(key, 'payload', 'EX', 60);
    const results = await Promise.all(Array.from({ length: 20 }, () => __testOnly.consumeFromRedis(redis, key)));
    expect(results.filter((r) => r !== null)).toHaveLength(1);
  });

  it('a missing key consumes to null', async () => {
    expect(await __testOnly.consumeFromRedis(getRedis()!, `portal:invite:${randomUUID()}`)).toBeNull();
  });
});

/**
 * Self-registration links (portal registration W6 #11383, plan D8; Review Focus 4)
 * and tokens of an earlier version, through the PUBLIC functions with the Redis
 * backend on. `PORTAL_USE_REDIS` is read once at module load, so the portal modules
 * are re-imported fresh with `PORTAL_STATE_BACKEND=redis` for this block.
 */
describe.skipIf(!RUN)('portal links against real Postgres and Redis', () => {
  type Tokens = typeof import('../../routes/portal/capabilityTokens');
  type Schemas = typeof import('../../routes/portal/schemas');
  type RedisMod = typeof import('../../services/redis');
  let tokens: Tokens;
  let schemas: Schemas;
  let redisMod: RedisMod;
  const savedBackend = process.env.PORTAL_STATE_BACKEND;

  beforeAll(async () => {
    process.env.PORTAL_STATE_BACKEND = 'redis';
    vi.resetModules();
    tokens = await import('../../routes/portal/capabilityTokens');
    schemas = await import('../../routes/portal/schemas');
    redisMod = await import('../../services/redis');
    // The block is worthless unless the fresh modules really took the Redis backend.
    expect(schemas.PORTAL_USE_REDIS).toBe(true);
  });

  afterAll(async () => {
    await redisMod?.closeRedis();
    if (savedBackend === undefined) delete process.env.PORTAL_STATE_BACKEND;
    else process.env.PORTAL_STATE_BACKEND = savedBackend;
    vi.resetModules();
  });

  const selfRegisterFields = () => ({
    orgId: randomUUID(),
    email: `Pat-${randomUUID().slice(0, 8)}@Selfreg.Example.com`,
    name: 'Pat Person',
    domain: 'Selfreg.Example.com',
    policyFingerprint: 'f'.repeat(64),
  });

  /** A self-registration link as the worker stores it. */
  async function selfRegisterLink() {
    const claims = tokens.portalSelfRegistrationClaims(selfRegisterFields());
    const token = randomUUID();
    await createMailLink({ subject: { purpose: 'portal_self_register', address: claims.email }, claims: { ...claims }, token, delivery: 'caller' });
    return { token, claims };
  }
  const plant = async (entries: PreviousVersionEntry[]) => {
    for (const { key, value, ttlSeconds } of entries) await redisMod.getRedis()!.set(key, value, 'EX', ttlSeconds);
  };

  it('self_register: of many consumers at once exactly one gets the normalized payload', async () => {
    const { token, claims } = await selfRegisterLink();
    expect(claims).toMatchObject({ email: expect.stringMatching(/^pat-.*@selfreg\.example\.com$/), domain: 'selfreg.example.com' });
    const results = await Promise.all(Array.from({ length: 20 }, () => tokens.consumePortalSelfRegistrationToken(token)));
    expect(results.filter((r) => r !== null)).toEqual([claims]);
    expect(await tokens.consumePortalSelfRegistrationToken(token)).toBeNull();
  });

  it('a self_register token is not found by the invite/reset consumers, nor the other way round', async () => {
    const { token } = await selfRegisterLink();
    expect(await tokens.peekPortalCapabilityToken('invite', token)).toBeNull();
    expect(await tokens.consumePortalCapabilityToken('invite', token)).toBeNull();
    expect(await tokens.consumePortalCapabilityToken('reset', token)).toBeNull();
    expect(await tokens.consumePortalCapabilityTokenByHash('invite', tokens.hashPortalCapabilityToken(token))).toBeNull();
    expect(await tokens.consumePortalSelfRegistrationToken(token)).toMatchObject({ purpose: 'self_register' });

    const reset = await tokens.issuePortalCapabilityToken({
      purpose: 'reset', portalUserId: randomUUID(), orgId: randomUUID(), email: 'pat@selfreg.example.com', authEpoch: 1,
    });
    expect(await tokens.consumePortalSelfRegistrationToken(reset)).toBeNull();
    expect(await tokens.consumePortalCapabilityToken('reset', reset)).toMatchObject({ format: 'v2', payload: { purpose: 'reset' } });
  });

  it.each(['invite', 'reset'] as const)('an %s token of the previous version: exactly one consumer gets it', async (purpose) => {
    const token = randomUUID();
    await plant(previousPortalLink(purpose, token, { portalUserId: randomUUID(), orgId: randomUUID(), email: 'pat@selfreg.example.com', authEpoch: 1 }));
    expect(await tokens.peekPortalCapabilityToken(purpose, token)).toMatchObject({ format: 'v2', payload: { purpose } });
    const results = await Promise.all(Array.from({ length: 20 }, () => tokens.consumePortalCapabilityToken(purpose, token)));
    expect(results.filter((r) => r !== null)).toHaveLength(1);
  });

  it('a self_register link of the previous version: exactly one consumer gets it', async () => {
    const token = randomUUID();
    await plant(previousAccessRequest(token, selfRegisterFields()));
    const results = await Promise.all(Array.from({ length: 20 }, () => tokens.consumePortalSelfRegistrationToken(token)));
    expect(results.filter((r) => r !== null)).toHaveLength(1);
  });

  it('a payload planted under the other family\'s key is refused by purpose (and burned)', async () => {
    const redis = redisMod.getRedis()!;
    const raw = `planted-${randomUUID()}`;
    const hash = tokens.hashPortalCapabilityToken(raw);
    const selfPayload = JSON.stringify({ v: 2, purpose: 'self_register', ...selfRegisterFields() });
    const invitePayload = JSON.stringify({
      v: 2, purpose: 'invite', portalUserId: randomUUID(), orgId: randomUUID(), email: 'pat@selfreg.example.com', authEpoch: 1,
    });

    await redis.set(schemas.PORTAL_REDIS_KEYS.inviteToken(hash), selfPayload, 'EX', 60);
    await redis.set(schemas.PORTAL_REDIS_KEYS.resetToken(hash), selfPayload, 'EX', 60);
    await redis.set(schemas.PORTAL_REDIS_KEYS.selfRegisterToken(hash), invitePayload, 'EX', 60);

    expect(await tokens.consumePortalCapabilityToken('invite', raw)).toBeNull();
    expect(await tokens.consumePortalCapabilityToken('reset', raw)).toBeNull();
    expect(await tokens.consumePortalSelfRegistrationToken(raw)).toBeNull();
    expect(await redis.exists(
      schemas.PORTAL_REDIS_KEYS.inviteToken(hash),
      schemas.PORTAL_REDIS_KEYS.resetToken(hash),
      schemas.PORTAL_REDIS_KEYS.selfRegisterToken(hash),
    )).toBe(0);
  });
});
