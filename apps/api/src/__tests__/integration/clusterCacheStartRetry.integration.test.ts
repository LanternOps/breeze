/**
 * #8638: the cluster cache subscriber is started again when its boot start ended
 * `failed` or `unavailable`, so a process that booted while Redis was down or
 * absent stops serving its hot-path caches by TTL alone once Redis is back.
 *
 * Two buses with distinct origins stand in for two API processes over the one
 * real Redis. Bus B's connection goes through a local TCP proxy that refuses
 * connections until the test lets them through ("Redis down"), or B has no
 * subscriber at all ("Redis absent at init", as getRedis() returns null).
 */
import { randomUUID } from 'node:crypto';
import { connect as connectTcp, createServer, type AddressInfo, type Server, type Socket } from 'node:net';
import Redis from 'ioredis';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ClusterCacheBus, type PublisherLike, type SubscriberLike } from '../../services/clusterCacheBus';
import { HotPathTtlCache } from '../../services/hotPathCache';

const REDIS_URL = process.env.REDIS_URL || 'redis://:breeze_test@localhost:6380';

async function waitUntil(pred: () => boolean, timeoutMs: number): Promise<void> {
  const started = Date.now();
  while (!pred()) {
    if (Date.now() - started > timeoutMs) throw new Error(`condition not met within ${timeoutMs}ms`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

describe('cluster cache — subscriber start retry (#8638)', () => {
  let connections: Redis[];
  let buses: ClusterCacheBus[];
  let open: Set<Socket>;
  let proxy: Server;
  let proxyPort: number;
  let name: string;
  let busA: ClusterCacheBus;
  let busB: ClusterCacheBus;
  let cacheA: HotPathTtlCache<string, string>;
  let cacheB: HotPathTtlCache<string, string>;
  let redisUp: boolean;
  let makeSubscriberB: () => SubscriberLike | null;

  const listen = (port: number) => new Promise<void>((done) => { proxy.listen(port, '127.0.0.1', done); });
  const stopListening = () => new Promise<void>((done) => { proxy.close(() => done()); });

  beforeEach(async () => {
    connections = [];
    buses = [];
    open = new Set();
    redisUp = false;
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const target = new URL(REDIS_URL);
    proxy = createServer((client) => {
      const upstream = connectTcp(Number(target.port), target.hostname);
      for (const socket of [client, upstream]) {
        open.add(socket);
        socket.on('error', () => {});
        socket.on('close', () => { open.delete(socket); client.destroy(); upstream.destroy(); });
      }
      client.pipe(upstream);
      upstream.pipe(client);
    });
    // Reserve a port nothing listens on: connections to it are refused.
    await listen(0);
    proxyPort = (proxy.address() as AddressInfo).port;
    await stopListening();

    const viaProxy = new URL(REDIS_URL);
    viaProxy.hostname = '127.0.0.1';
    viaProxy.port = String(proxyPort);

    const publisherA = new Redis(REDIS_URL, { maxRetriesPerRequest: 1 });
    const subscriberA = new Redis(REDIS_URL, { lazyConnect: true });
    const publisherB = new Redis(REDIS_URL, { maxRetriesPerRequest: 1 });
    connections.push(publisherA, subscriberA, publisherB);
    makeSubscriberB = () => {
      // Like getRedis().duplicate(): lazy, so the bus's listeners exist before the first `ready`.
      const sub = new Redis(viaProxy.toString(), { lazyConnect: true, maxRetriesPerRequest: 1, retryStrategy: () => null });
      connections.push(sub);
      return sub as unknown as SubscriberLike;
    };
    name = `cc-retry-${randomUUID()}`;
    busA = new ClusterCacheBus({
      origin: 'inst-a',
      getPublisher: () => publisherA as unknown as PublisherLike,
      createSubscriber: () => subscriberA as unknown as SubscriberLike,
    });
    busB = new ClusterCacheBus({
      origin: 'inst-b',
      getPublisher: () => publisherB as unknown as PublisherLike,
      createSubscriber: () => makeSubscriberB(),
    });
    buses.push(busA, busB);
    cacheA = new HotPathTtlCache<string, string>({ name, ttlMs: 60_000, maxEntries: 100, cluster: { bus: busA } });
    cacheB = new HotPathTtlCache<string, string>({ name, ttlMs: 60_000, maxEntries: 100, cluster: { bus: busB } });
    expect(await busA.start()).toBe('subscribed');
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    for (const bus of buses) await bus.stop();
    for (const conn of connections) conn.disconnect();
    for (const socket of open) socket.destroy();
    if (proxy.listening) await stopListening();
  });

  async function seed(cache: HotPathTtlCache<string, string>, key: string, value: string): Promise<void> {
    await cache.getOrLoad(key, async () => value);
    expect(cache.peek(key)).toBe(value);
  }

  async function expectInvalidationsReachB(): Promise<void> {
    await seed(cacheB, 'org-1', 'fresh');
    cacheA.invalidateAroundCommit('org-1');
    await waitUntil(() => cacheB.peek('org-1') === undefined, 2_000);
  }

  it('the cluster cache subscriber starts after Redis recovers', async () => {
    await seed(cacheB, 'cached-before', 'old');
    // Redis refuses B's connection: the boot start ends failed and the bus keeps trying.
    expect(await busB.start()).toBe('failed');
    expect(busB.subscribed).toBe(false);
    await seed(cacheB, 'cached-during-outage', 'old');

    await listen(proxyPort);
    await waitUntil(() => busB.subscribed, 15_000);

    // Invalidations published during the outage were missed: the retry cleared the caches.
    expect(cacheB.peek('cached-before')).toBeUndefined();
    expect(cacheB.peek('cached-during-outage')).toBeUndefined();
    await expectInvalidationsReachB();
  }, 30_000);

  it('the cluster cache subscriber starts when Redis was absent at init', async () => {
    // getRedis() returns null while the shared client is marked unavailable: no subscriber at all.
    const real = makeSubscriberB;
    makeSubscriberB = () => (redisUp ? real() : null);
    await seed(cacheB, 'cached-before', 'old');
    expect(await busB.start()).toBe('unavailable');
    expect(busB.subscribed).toBe(false);

    redisUp = true;
    await listen(proxyPort);
    await waitUntil(() => busB.subscribed, 15_000);

    expect(cacheB.peek('cached-before')).toBeUndefined();
    await expectInvalidationsReachB();
  }, 30_000);
});
