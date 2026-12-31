/**
 * A warm partner IP allowlist answers without a database transaction, and the
 * decision is the one a cold read makes. Real authMiddleware and org routes on
 * real PostgreSQL and Redis.
 *
 * Statements are counted with a postgres.js `debug` hook on the request pool
 * only (see agentHotPathQueryBudget.integration.test.ts); fixtures use another
 * client and are not counted.
 */
import './setup';
import { eq } from 'drizzle-orm';
import { Hono } from 'hono';
import Redis from 'ioredis';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const recorder = vi.hoisted(() => ({ recording: false, statements: [] as string[], params: [] as unknown[][] }));

vi.mock('postgres', async (importOriginal) => {
  const actual = await importOriginal<typeof import('postgres')>();
  const original = (actual as unknown as { default: (...args: unknown[]) => unknown }).default;
  const wrapped = (url: unknown, options?: { connection?: { application_name?: string } }) =>
    options?.connection?.application_name === 'breeze-api'
      ? original(url, {
          ...options,
          debug: (_connection: number, query: string, params?: unknown[]) => {
            if (!recorder.recording) return;
            recorder.statements.push(query);
            recorder.params.push(params ?? []);
          },
        })
      : original(url, options);
  Object.assign(wrapped, original);
  return { ...actual, default: wrapped };
});

import { partners } from '../../db/schema';
import { orgRoutes } from '../../routes/orgs';
import { ClusterCacheBus, __setClusterCacheBusForTests, type SubscriberLike } from '../../services/clusterCacheBus';
import { clearPartnerAllowlistCache } from '../../services/ipAllowlist';
import { setupTestEnvironment, type TestEnvironment } from './db-utils';
import { getTestDb } from './setup';

const ALLOWED = '203.0.113.5';
const BLOCKED = '198.51.100.9';
const REDIS_URL = process.env.REDIS_URL || 'redis://:breeze_test@localhost:6380';

const app = new Hono().route('/orgs', orgRoutes);

function get(env: TestEnvironment, ip: string, path = '/orgs/partners/me'): Promise<Response> {
  return Promise.resolve(app.request(
    path,
    { headers: { Authorization: `Bearer ${env.token}` } },
    { incoming: { socket: { remoteAddress: ip } } },
  ));
}

async function writeAllowlist(partnerId: string, ipAllowlist: string[]): Promise<void> {
  await getTestDb().update(partners).set({ settings: { security: { ipAllowlist } } }).where(eq(partners.id, partnerId));
}

async function record(run: () => Promise<Response>) {
  recorder.statements = [];
  recorder.params = [];
  recorder.recording = true;
  try {
    const response = await run();
    // Work deferred past the response belongs to the request's cost.
    await new Promise((resolve) => setTimeout(resolve, 250));
    return { status: response.status, statements: recorder.statements, params: recorder.params };
  } finally {
    recorder.recording = false;
  }
}

describe('partner IP allowlist with a warm cache (real DB)', () => {
  const originalMode = process.env.IP_ALLOWLIST_ENFORCEMENT_MODE;
  const originalTrust = process.env.TRUST_PROXY_HEADERS;

  beforeEach(() => {
    process.env.IP_ALLOWLIST_ENFORCEMENT_MODE = 'enforce';
    process.env.TRUST_PROXY_HEADERS = 'false';
  });

  afterEach(() => {
    if (originalMode === undefined) delete process.env.IP_ALLOWLIST_ENFORCEMENT_MODE;
    else process.env.IP_ALLOWLIST_ENFORCEMENT_MODE = originalMode;
    if (originalTrust === undefined) delete process.env.TRUST_PROXY_HEADERS;
    else process.env.TRUST_PROXY_HEADERS = originalTrust;
  });

  it.each([
    ['partner', '/orgs/partners/me'],
    ['partner', '/orgs/organizations'],
    ['organization', '/orgs/organizations'],
  ] as const)('a warm %s request to %s saves the whole allowlist transaction', async (scope, path) => {
    const env = await setupTestEnvironment({ scope });
    await writeAllowlist(env.partner.id, [ALLOWED]);
    // Fill every other cache the request uses, so only the allowlist differs.
    expect((await get(env, ALLOWED, path)).status).toBe(200);
    expect((await get(env, ALLOWED, path)).status).toBe(200);

    clearPartnerAllowlistCache(env.partner.id);
    const cold = await record(() => get(env, ALLOWED, path));
    const warm = await record(() => get(env, ALLOWED, path));

    expect([cold.status, warm.status]).toEqual([200, 200]);
    // begin, set_config, the partners read, commit.
    expect(cold.statements.length - warm.statements.length).toBe(4);

    // The MFA policy reads the same column, but not as its transaction's first read.
    const read = cold.statements.findIndex((q, i) =>
      /^select "settings" from "partners"/i.test(q) && /^select set_config\('breeze\.scope'/.test(cold.statements[i - 1] ?? ''));
    expect(read).toBeGreaterThan(0);
    expect(cold.params[read - 1]?.[0]).toBe('system');
  });

  it('warm answers still allow, still block, and stay with their own partner', async () => {
    const a = await setupTestEnvironment({ scope: 'partner' });
    const b = await setupTestEnvironment({ scope: 'partner' });
    await writeAllowlist(a.partner.id, [ALLOWED]);
    await writeAllowlist(b.partner.id, [BLOCKED]);

    for (const _pass of ['cold', 'warm']) {
      expect((await get(a, ALLOWED)).status).toBe(200);
      expect((await get(b, BLOCKED)).status).toBe(200);
      const deniedA = await get(a, BLOCKED);
      expect(deniedA.status).toBe(403);
      expect(await deniedA.json()).toMatchObject({ code: 'ip_not_allowed' });
      expect((await get(b, ALLOWED)).status).toBe(403);
    }
  });

  it('a change saved on another API process reaches a warm cache through Redis', async () => {
    const env = await setupTestEnvironment({ scope: 'partner' });
    await writeAllowlist(env.partner.id, [ALLOWED]);

    const connections: Redis[] = [];
    const bus = (origin: string) => {
      const publisher = new Redis(REDIS_URL);
      const subscriber = new Redis(REDIS_URL, { lazyConnect: true });
      connections.push(publisher, subscriber);
      return new ClusterCacheBus({ origin, getPublisher: () => publisher, createSubscriber: () => subscriber as unknown as SubscriberLike });
    };
    const thisProcess = bus('this-process');
    const otherProcess = bus('other-process');
    __setClusterCacheBusForTests(thisProcess);
    try {
      expect(await thisProcess.start()).toBe('subscribed');
      expect((await get(env, ALLOWED)).status).toBe(200);

      await writeAllowlist(env.partner.id, [BLOCKED]);
      // Not announced yet: this process still answers from its warm cache.
      expect((await get(env, ALLOWED)).status).toBe(200);

      expect(await otherProcess.publish('partner-ip-allowlist', env.partner.id)).toBe('published');
      await vi.waitFor(async () => expect((await get(env, ALLOWED)).status).toBe(403), { timeout: 5_000, interval: 50 });
      expect((await get(env, BLOCKED)).status).toBe(200);
    } finally {
      __setClusterCacheBusForTests(null);
      await thisProcess.stop();
      for (const connection of connections) connection.disconnect();
    }
  });
});
