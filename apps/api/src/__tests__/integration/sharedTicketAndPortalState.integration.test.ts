/**
 * Real-Redis, real-Postgres coverage for #13656 W4e: event WebSocket tickets
 * and customer-portal state are kept in Redis whenever Redis is configured, so
 * what one API process writes the next one honours, once where it is single-use.
 *
 * Two logical API processes run in this one Node process: A and B are two
 * module graphs (vi.resetModules), each with its own in-memory stores and its
 * own Redis client, against the same Redis, with NODE_ENV=staging. `down` is a
 * graph whose configured Redis does not answer; `memory` is one with no Redis
 * configured. The pattern is the one of clusterWaiters.integration.test.ts.
 *
 * Run:
 *   pnpm test-stack up
 *   cd apps/api && npx vitest run --config vitest.integration.config.ts \
 *     src/__tests__/integration/sharedTicketAndPortalState.integration.test.ts
 */
import './setup';

import { randomUUID } from 'crypto';
import { Hono } from 'hono';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { portalUsers, users } from '../../db/schema';
import { eq } from 'drizzle-orm';
import { createMailLink } from '../../services/mailLinks/store';
import { createOrganization, createPartner, createUser } from './db-utils';
import { getTestDb, getTestRedis } from './setup';

interface Instance {
  redis: typeof import('../../services/redis');
  db: typeof import('../../db');
  events: typeof import('../../routes/eventWs');
  portalAuth: typeof import('../../routes/portal/auth');
  portalHelpers: typeof import('../../routes/portal/helpers');
  sessions: typeof import('../../routes/portal/browserSession');
  capability: typeof import('../../routes/portal/capabilityTokens');
  oidcState: typeof import('../../services/portalOidc/stateStore');
  proofRun: typeof import('../../services/portalOidc/proofRunStore');
  rateLimit: typeof import('../../services/portal/rateLimit');
  reports: typeof import('../../services/portal/reportsSelfService');
}

/** One import at a time, never in a Promise.all (#11483; see the shards suite). */
async function loadInstance(): Promise<Instance> {
  vi.resetModules();
  const redis = await import('../../services/redis');
  const db = await import('../../db');
  const events = await import('../../routes/eventWs');
  const portalAuth = await import('../../routes/portal/auth');
  const portalHelpers = await import('../../routes/portal/helpers');
  const sessions = await import('../../routes/portal/browserSession');
  const capability = await import('../../routes/portal/capabilityTokens');
  const oidcState = await import('../../services/portalOidc/stateStore');
  const proofRun = await import('../../services/portalOidc/proofRunStore');
  const rateLimit = await import('../../services/portal/rateLimit');
  const reports = await import('../../services/portal/reportsSelfService');
  return { redis, db, events, portalAuth, portalHelpers, sessions, capability, oidcState, proofRun, rateLimit, reports };
}

const REDIS_VARS = ['REDIS_URL', 'REDIS_HOST', 'REDIS_PASSWORD', 'REDIS_PASSWORD_FILE'];
const unsetRedis = () => { for (const name of REDIS_VARS) vi.stubEnv(name, ''); };

let A: Instance;
let B: Instance;
let down: Instance;
let memory: Instance;

beforeAll(async () => {
  // The portal reads its backend once, at module load.
  vi.stubEnv('NODE_ENV', 'staging');
  A = await loadInstance();
  B = await loadInstance();
  // Port 1 refuses. Loaded, and its client created, while the address points there.
  vi.stubEnv('REDIS_URL', 'redis://:unused@127.0.0.1:1');
  vi.stubEnv('REDIS_COMMAND_TIMEOUT_MS', '500');
  down = await loadInstance();
  down.redis.getRedis();
  unsetRedis();
  memory = await loadInstance();
  vi.unstubAllEnvs();
}, 120_000);

// The shared setup resets the database and Redis before each test and insists on
// NODE_ENV=test for that, so the environment is set after it, per test.
beforeEach(() => { vi.stubEnv('NODE_ENV', 'staging'); });
afterEach(() => { vi.unstubAllEnvs(); });

afterAll(async () => {
  for (const instance of [A, B, down, memory]) {
    instance.redis.getRedis()?.disconnect();
    await instance.redis.closeRedis();
    await instance.db.closeDb();
  }
});

async function seedOrgUser() {
  const partner = await createPartner();
  const org = await createOrganization({ partnerId: partner.id });
  const user = await createUser({
    partnerId: partner.id, orgId: org.id, email: `w4e-${randomUUID()}@example.test`, withMembership: true,
  });
  return { partner, org, user };
}
async function mint(instance: Instance, seed: Awaited<ReturnType<typeof seedOrgUser>>): Promise<string> {
  const { ticket } = await instance.events.createEventWsTicket(seed.user.id, seed.org.id, null, { orgId: seed.org.id });
  return ticket;
}

describe('event WebSocket tickets with NODE_ENV=staging', () => {
  it('a ticket minted on A is accepted once on B, and refused the second time on either', async () => {
    const seed = await seedOrgUser();
    const ticket = await mint(A, seed);
    await expect(B.events.consumeTicket(ticket)).resolves.toMatchObject({ userId: seed.user.id, orgId: seed.org.id });
    await expect(B.events.consumeTicket(ticket)).resolves.toBeNull();
    await expect(A.events.consumeTicket(ticket)).resolves.toBeNull();
  });

  it('of concurrent upgrades with one ticket on both, exactly one wins', async () => {
    const seed = await seedOrgUser();
    const ticket = await mint(A, seed);
    const results = await Promise.all(Array.from({ length: 10 }, (_, i) => (i % 2 ? A : B).events.consumeTicket(ticket)));
    expect(results.filter(Boolean)).toHaveLength(1);
  });

  it('a ticket refused by the live check is not spent, as before', async () => {
    const seed = await seedOrgUser();
    const ticket = await mint(A, seed);
    await getTestDb().update(users).set({ status: 'disabled' }).where(eq(users.id, seed.user.id));
    await expect(B.events.consumeTicket(ticket)).resolves.toBeNull();
    await getTestDb().update(users).set({ status: 'active' }).where(eq(users.id, seed.user.id));
    await expect(A.events.consumeTicket(ticket)).resolves.toMatchObject({ userId: seed.user.id });
  });

  it('lives 30 seconds, under a key that does not contain the ticket', async () => {
    const ticket = await mint(A, await seedOrgUser());
    const keys = await getTestRedis().keys('event:ws_ticket:*');
    expect(keys).toHaveLength(1);
    expect(keys[0]).not.toContain(ticket);
    expect(await getTestRedis().get(keys[0]!)).not.toContain(ticket);
    const ttl = await getTestRedis().pttl(keys[0]!);
    expect(ttl).toBeGreaterThan(25_000);
    expect(ttl).toBeLessThanOrEqual(30_000);
    await getTestRedis().del(keys[0]!);
    await expect(B.events.consumeTicket(ticket)).resolves.toBeNull();
  });

  describe('a ticket minted by the release that keyed Redis by the raw ticket', () => {
    /** Re-keys a fresh ticket to what that release wrote: the same record under the ticket itself. */
    async function mintByPreviousRelease(seed: Awaited<ReturnType<typeof seedOrgUser>>): Promise<string> {
      const ticket = await mint(A, seed);
      const redis = getTestRedis();
      const [hashed] = await redis.keys('event:ws_ticket:*');
      await redis.setex(`event:ws_ticket:${ticket}`, 30, (await redis.get(hashed!))!);
      await redis.del(hashed!);
      return ticket;
    }

    it('is accepted once, and its record is gone', async () => {
      const seed = await seedOrgUser();
      const ticket = await mintByPreviousRelease(seed);
      await expect(B.events.consumeTicket(ticket)).resolves.toMatchObject({ userId: seed.user.id, orgId: seed.org.id });
      expect(await getTestRedis().keys('event:ws_ticket:*')).toEqual([]);
      await expect(A.events.consumeTicket(ticket)).resolves.toBeNull();
    });

    it('is won by exactly one of concurrent upgrades', async () => {
      const ticket = await mintByPreviousRelease(await seedOrgUser());
      const results = await Promise.all(Array.from({ length: 10 }, (_, i) => (i % 2 ? A : B).events.consumeTicket(ticket)));
      expect(results.filter(Boolean)).toHaveLength(1);
    });

    it('does not make the stored hash of a current ticket usable as a ticket', async () => {
      const seed = await seedOrgUser();
      const ticket = await mint(A, seed);
      const [key] = await getTestRedis().keys('event:ws_ticket:*');
      await expect(B.events.consumeTicket(key!.slice('event:ws_ticket:'.length))).resolves.toBeNull();
      await expect(B.events.consumeTicket(ticket)).resolves.toMatchObject({ userId: seed.user.id });
    });
  });

  it('with Redis configured and not answering, an upgrade gets a retryable 503 and no ticket is minted', async () => {
    const seed = await seedOrgUser();
    await expect(mint(down, seed)).rejects.toBeInstanceOf(down.events.EventTicketStoreUnavailableError);
    const upgrade = down.events.createEventWsRoutes(() => () => new Response('upgraded'));
    const res = await upgrade.request('/ws?ticket=anything', { headers: { upgrade: 'websocket' } });
    expect(res.status).toBe(503);
    expect(res.headers.get('retry-after')).toBe('5');
  }, 20_000);

  it('with Redis not configured, a ticket is accepted once by the process that minted it', async () => {
    unsetRedis();
    const seed = await seedOrgUser();
    const ticket = await mint(memory, seed);
    expect(await getTestRedis().keys('event:ws_ticket:*')).toEqual([]);
    await expect(A.events.consumeTicket(ticket)).resolves.toBeNull();
    await expect(memory.events.consumeTicket(ticket)).resolves.toMatchObject({ userId: seed.user.id });
    await expect(memory.events.consumeTicket(ticket)).resolves.toBeNull();
  });
});

async function seedPortalUser() {
  const partner = await createPartner();
  const org = await createOrganization({ partnerId: partner.id });
  const [user] = await getTestDb().insert(portalUsers).values({
    orgId: org.id, email: `w4e-portal-${randomUUID()}@example.test`, status: 'active', browserAccess: 'granted', passwordHash: 'unused',
  }).returning();
  return { partner, org, user: user! };
}
type PortalSeed = Awaited<ReturnType<typeof seedPortalUser>>;
/** Mints a browser session on `instance` inside a request, as the login route does. */
async function session(instance: Instance, { user, org }: PortalSeed): Promise<{ token: string }> {
  let minted: Promise<{ token: string }> | undefined;
  const app = new Hono();
  app.post('/login', async (c) => {
    minted = instance.sessions.mintPortalBrowserSession(c, {
      portalUserId: user.id, orgId: org.id, authEpoch: user.authEpoch, method: 'password',
    });
    await minted.catch(() => undefined);
    return c.body(null, 204);
  });
  await app.request('/login', { method: 'POST' });
  return minted!;
}
async function probe(instance: Instance, token: string): Promise<number> {
  const app = new Hono();
  app.get('/api/v1/portal/probe', instance.portalAuth.portalAuthMiddleware, (c) => c.json({ ok: true }));
  return (await app.request('/api/v1/portal/probe', { headers: { Authorization: `Bearer ${token}` } })).status;
}
const LIMIT = { windowMs: 60_000, maxAttempts: 3, blockMs: 60_000 };
const selfRegistration = (orgId: string) => ({
  orgId, email: `w4e-${randomUUID()}@example.test`, name: 'Pat', domain: 'example.test', policyFingerprint: 'f1',
});
const proofRun = () => ({
  orgId: randomUUID(), partnerId: randomUUID(), createdByUserId: randomUUID(), expectedTenantId: randomUUID(),
});
const oidcInput = { provider: 'google' as const, purpose: { kind: 'login' as const }, hostOrgId: null, authority: 'https://accounts.google.com' };

describe('portal state with NODE_ENV=staging', () => {
  it('a session minted on A is accepted on B', async () => {
    const { token } = await session(A, await seedPortalUser());
    expect(await probe(B, token)).toBe(200);
    expect(A.portalHelpers.portalSessions.size).toBe(0);
  });

  it('a capability token issued on A is consumed once, on B', async () => {
    const { user, org } = await seedPortalUser();
    const raw = await A.capability.issuePortalCapabilityToken({
      purpose: 'reset', portalUserId: user.id, orgId: org.id, email: user.email, authEpoch: user.authEpoch,
    });
    await expect(B.capability.consumePortalCapabilityToken('reset', raw!)).resolves.not.toBeNull();
    await expect(A.capability.consumePortalCapabilityToken('reset', raw!)).resolves.toBeNull();
    await expect(B.capability.consumePortalCapabilityToken('reset', raw!)).resolves.toBeNull();
  });

  it('a self-registration link made anywhere is consumed once, on B', async () => {
    const { org } = await seedPortalUser();
    const claims = A.capability.portalSelfRegistrationClaims(selfRegistration(org.id));
    const token = `w4e-${randomUUID()}`;
    await createMailLink({
      subject: { purpose: 'portal_self_register', address: claims.email }, claims: { ...claims }, token, delivery: 'caller',
    });
    await expect(B.capability.consumePortalSelfRegistrationToken(token)).resolves.not.toBeNull();
    await expect(A.capability.consumePortalSelfRegistrationToken(token)).resolves.toBeNull();
  });

  it('a sign-in flow started on A finishes once, on B', async () => {
    const flow = await A.oidcState.createPortalOidcState(oidcInput);
    await expect(B.oidcState.consumePortalOidcState(flow.state, flow.bindingCookie)).resolves.toMatchObject({ nonce: flow.nonce });
    await expect(A.oidcState.consumePortalOidcState(flow.state, flow.bindingCookie)).resolves.toBeNull();
  });

  it('a tenant proof link issued on A is read and consumed once on B', async () => {
    const run = await A.proofRun.createPortalEntraProofRun(proofRun());
    const peeked = await B.proofRun.peekPortalEntraProofRun(run.token);
    expect(peeked?.record.runId).toBe(run.runId);
    await expect(B.proofRun.consumePortalEntraProofRunByHash(peeked!.tokenHash)).resolves.toMatchObject({ runId: run.runId });
    await expect(A.proofRun.consumePortalEntraProofRunByHash(peeked!.tokenHash)).resolves.toBeNull();
  });

  it('attempts count together on both, and a block holds on both', async () => {
    const key = `w4e:${randomUUID()}`;
    for (const instance of [A, B, A]) {
      await expect(instance.rateLimit.checkRateLimit(key, LIMIT)).resolves.toMatchObject({ allowed: true });
    }
    await expect(B.rateLimit.checkRateLimit(key, LIMIT)).resolves.toMatchObject({ allowed: false });
    await expect(A.rateLimit.checkRateLimit(key, LIMIT)).resolves.toMatchObject({ allowed: false });
  });
});

describe('portal report generation with NODE_ENV=staging', () => {
  it('one report of a type runs at a time across both, and only its holder frees the slot', async () => {
    const key = `portal:report:in-flight:${randomUUID()}:w4e`;
    const release = await A.reports.acquireInFlight(key);
    await expect(B.reports.acquireInFlight(key)).rejects.toBeInstanceOf(B.reports.PortalReportRateLimitError);
    await release();
    const releaseB = await B.reports.acquireInFlight(key);
    await release();
    await expect(A.reports.acquireInFlight(key)).rejects.toBeInstanceOf(A.reports.PortalReportRateLimitError);
    await releaseB();
  });
});

describe('portal state with Redis configured and not answering', () => {
  it('refuses with a retryable answer and keeps nothing in memory', async () => {
    const seed = await seedPortalUser();
    expect(await probe(down, 'any-session-token')).toBe(503);
    await expect(session(down, seed)).rejects.toBeInstanceOf(down.sessions.PortalSessionStoreUnavailableError);
    expect(down.portalHelpers.portalSessions.size).toBe(0);
    // Once the client has seen the refusal, getRedis() answers null.
    await vi.waitFor(() => expect(down.redis.getRedis()).toBeNull(), { timeout: 10_000 });
    await expect(session(down, seed)).rejects.toBeInstanceOf(down.sessions.PortalSessionStoreUnavailableError);
    expect(await probe(down, 'any-session-token')).toBe(503);
    await expect(down.oidcState.createPortalOidcState(oidcInput as never)).rejects
      .toBeInstanceOf(down.oidcState.PortalOidcStateUnavailableError);
    await expect(down.rateLimit.checkRateLimit('w4e:down', LIMIT)).resolves.toEqual({ allowed: false, retryAfterSeconds: 60 });
    expect(down.rateLimit.portalRateLimitBuckets.size).toBe(0);
    expect(down.portalHelpers.portalOidcStates.size).toBe(0);
  }, 30_000);
});

describe('portal sessions while Redis is connected but too slow', () => {
  it('a lookup that times out answers 503, and a session that was not written is not handed out', async () => {
    const seed = await seedPortalUser();
    const { token } = await session(A, seed);
    const redis = A.redis.getRedis()!;
    const timedOut = new Error('Command timed out');
    const get = vi.spyOn(redis, 'get').mockRejectedValue(timedOut);
    expect(await probe(A, token)).toBe(503);
    get.mockRestore();
    expect(await probe(A, token)).toBe(200);

    const original = redis.multi.bind(redis) as () => ReturnType<typeof redis.multi>;
    const multi = vi.spyOn(redis, 'multi').mockImplementation((() => {
      const chain = original();
      chain.exec = () => Promise.reject(timedOut);
      return chain;
    }) as never);
    await expect(session(A, seed)).rejects.toBeInstanceOf(A.sessions.PortalSessionStoreUnavailableError);
    multi.mockRestore();
  });
});

describe('portal state with Redis not configured, or memory chosen', () => {
  it('stays in the process that wrote it', async () => {
    unsetRedis();
    const seed = await seedPortalUser();
    const { token } = await session(memory, seed);
    expect(await probe(memory, token)).toBe(200);
    expect(await probe(A, token)).toBe(401);
    const flow = await memory.oidcState.createPortalOidcState(oidcInput);
    await expect(memory.oidcState.consumePortalOidcState(flow.state, flow.bindingCookie)).resolves.not.toBeNull();
    for (let i = 0; i < LIMIT.maxAttempts; i += 1) {
      await expect(memory.rateLimit.checkRateLimit('w4e:mem', LIMIT)).resolves.toMatchObject({ allowed: true });
    }
    await expect(memory.rateLimit.checkRateLimit('w4e:mem', LIMIT)).resolves.toMatchObject({ allowed: false });
    expect(await getTestRedis().keys('portal:*')).toEqual([]);
  });
});
