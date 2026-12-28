import type { RedisOptions } from 'ioredis';
import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CLUSTER_CACHE_CHANNEL,
  ClusterCacheBus,
  decodeInvalidation,
  encodeInvalidation,
  type ClusterCacheBusOptions,
  type ClusterInvalidationMessage,
  type PublisherLike,
  type SubscriberLike,
} from './clusterCacheBus';
import { registerClusterCache } from './clusterCacheRegistry';
import { metricsRegistry } from './metricsRegistry';

type SubscribeMode = 'resolve' | 'reject' | 'deferred';

class FakeSubscriber extends EventEmitter {
  mode: SubscribeMode = 'resolve';
  deferreds: Array<{ resolve: (v: unknown) => void; reject: (e: unknown) => void }> = [];
  subscribe = vi.fn((_channel: string): Promise<unknown> => {
    if (this.mode === 'resolve') return Promise.resolve(1);
    if (this.mode === 'reject') return Promise.reject(new Error('subscribe refused'));
    return new Promise((resolve, reject) => this.deferreds.push({ resolve, reject }));
  });
  quit = vi.fn(async () => 'OK');
  disconnect = vi.fn();
  deliver(raw: string, channel = CLUSTER_CACHE_CHANNEL): void {
    this.emit('message', channel, raw);
  }
}

function target(name: string) {
  return { name, invalidate: vi.fn((_key?: string) => {}) };
}

function msg(over: Partial<ClusterInvalidationMessage> = {}): ClusterInvalidationMessage {
  return { v: 1, cache: 'c1', key: 'org-1', origin: 'other', sentAtMs: 1_000, ...over };
}

const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

function makeBus(over: Partial<ClusterCacheBusOptions> = {}) {
  const sub = new FakeSubscriber();
  const published: Array<[string, string]> = [];
  const publisher: PublisherLike = {
    publish: vi.fn(async (channel: string, message: string) => {
      published.push([channel, message]);
      return 1;
    }),
  };
  const bus = new ClusterCacheBus({
    origin: 'self',
    getPublisher: () => publisher,
    createSubscriber: () => sub as unknown as SubscriberLike,
    now: () => 1_500,
    ...over,
  });
  return { bus, sub, publisher, published };
}

describe('decodeInvalidation (#8144)', () => {
  it('round-trips a valid message, including key null', () => {
    expect(decodeInvalidation(encodeInvalidation(msg()))).toEqual(msg());
    expect(decodeInvalidation(encodeInvalidation(msg({ key: null })))).toEqual(msg({ key: null }));
  });

  it.each([
    ['bad JSON', '{nope'],
    ['not an object', '"x"'],
    ['v !== 1', JSON.stringify({ ...msg(), v: 2 })],
    ['missing cache', JSON.stringify({ ...msg(), cache: undefined })],
    ['empty cache', JSON.stringify({ ...msg(), cache: '' })],
    ['numeric key', JSON.stringify({ ...msg(), key: 42 })],
    ['missing key', JSON.stringify({ v: 1, cache: 'c1', origin: 'o', sentAtMs: 1 })],
    ['key over 256 chars', JSON.stringify({ ...msg(), key: 'k'.repeat(257) })],
    ['missing origin', JSON.stringify({ ...msg(), origin: undefined })],
    ['non-finite sentAtMs', JSON.stringify({ ...msg(), sentAtMs: 'soon' })],
  ])('rejects %s', (_label, raw) => {
    expect(decodeInvalidation(raw)).toBeNull();
  });

  it('accepts a key of exactly 256 chars', () => {
    expect(decodeInvalidation(encodeInvalidation(msg({ key: 'k'.repeat(256) })))?.key).toHaveLength(256);
  });
});

describe('process default bus (#8144)', () => {
  it('publishes on the shared getRedis() client with INSTANCE_ID as origin', async () => {
    const { getClusterCacheBus } = await import('./clusterCacheBus');
    const { INSTANCE_ID } = await import('./instanceIdentity');
    const { getRedis } = await import('./redis');
    const shared = getRedis() as unknown as { publish: ReturnType<typeof vi.fn> };
    shared.publish.mockClear();
    await expect(getClusterCacheBus().publish('factory-test', 'org-1')).resolves.toBe('published');
    const [channel, raw] = shared.publish.mock.calls[0]!;
    expect(channel).toBe(CLUSTER_CACHE_CHANNEL);
    expect(decodeInvalidation(raw as string)).toMatchObject({ cache: 'factory-test', key: 'org-1', origin: INSTANCE_ID });
  });

  it('subscribes on its own duplicate() named breeze:cluster-cache', async () => {
    const { getRedis } = await import('./redis');
    const sub = new FakeSubscriber();
    const duplicate = vi.fn((_options: RedisOptions) => sub);
    const shared = getRedis() as unknown as Record<string, unknown>;
    shared.duplicate = duplicate;
    try {
      const { getClusterCacheBus } = await import('./clusterCacheBus');
      const bus = getClusterCacheBus();
      await expect(bus.start()).resolves.toBe('subscribed');
      expect(duplicate).toHaveBeenCalledWith({ connectionName: 'breeze:cluster-cache', commandTimeout: undefined });
      expect(sub.subscribe).toHaveBeenCalledWith(CLUSTER_CACHE_CHANNEL);
      await bus.stop();
    } finally {
      delete shared.duplicate;
    }
  });
});

describe('ClusterCacheBus construction (#8144)', () => {
  it('rejects an empty origin (every receiver would drop its messages as malformed)', () => {
    expect(() => makeBus({ origin: '' })).toThrow(/origin/);
  });
});

describe('ClusterCacheBus.publish (#8144)', () => {
  afterEach(() => vi.useRealTimers());

  it('publishes the encoded message on the channel', async () => {
    const { bus, published } = makeBus();
    await expect(bus.publish('c1', 'org-1')).resolves.toBe('published');
    expect(published).toEqual([
      [CLUSTER_CACHE_CHANNEL, encodeInvalidation({ v: 1, cache: 'c1', key: 'org-1', origin: 'self', sentAtMs: 1_500 })],
    ]);
  });

  it('returns unavailable with no publisher', async () => {
    const { bus } = makeBus({ getPublisher: () => null });
    await expect(bus.publish('c1', 'org-1')).resolves.toBe('unavailable');
  });

  it('returns failed when publish rejects or getPublisher throws', async () => {
    const { bus } = makeBus({ getPublisher: () => ({ publish: () => Promise.reject(new Error('boom')) }) });
    await expect(bus.publish('c1', 'org-1')).resolves.toBe('failed');
    const { bus: bus2 } = makeBus({ getPublisher: () => { throw new Error('getter'); } });
    await expect(bus2.publish('c1', null)).resolves.toBe('failed');
  });

  it('returns timeout (not failed) when publish never settles within publishTimeoutMs', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { bus } = makeBus({ getPublisher: () => ({ publish: () => new Promise<number>(() => {}) }), publishTimeoutMs: 1_000 });
    const pending = bus.publish('c1', 'org-1');
    await vi.advanceTimersByTimeAsync(1_000);
    await expect(pending).resolves.toBe('timeout');
    const text = await metricsRegistry.getSingleMetricAsString('breeze_cluster_cache_invalidations_published_total');
    expect(text).toContain('cache="c1",outcome="timeout"} 1');
  });

  it('counts each outcome on the published series', async () => {
    const { bus } = makeBus({ getPublisher: () => null });
    await bus.publish('count-me', 'org-1');
    const text = await metricsRegistry.getSingleMetricAsString('breeze_cluster_cache_invalidations_published_total');
    expect(text).toContain('cache="count-me",outcome="unavailable"} 1');
  });

  it('widens an oversize key to a whole-cache invalidation instead of sending one receivers drop', async () => {
    const { bus, published } = makeBus();
    await bus.publish('c1', 'k'.repeat(300));
    expect(decodeInvalidation(published[0]![1])?.key).toBeNull();
  });
});

describe('ClusterCacheBus receive (#8144)', () => {
  it('invalidates the attached target by key, and the whole cache for key null', async () => {
    const { bus, sub } = makeBus();
    const t = target('c1');
    bus.attach(t);
    await bus.start();
    sub.deliver(encodeInvalidation(msg()));
    sub.deliver(encodeInvalidation(msg({ key: null })));
    expect(t.invalidate).toHaveBeenNthCalledWith(1, 'org-1');
    expect(t.invalidate).toHaveBeenNthCalledWith(2);
    expect(t.invalidate.mock.calls[1]).toHaveLength(0);
  });

  it('ignores its own origin', async () => {
    const { bus, sub } = makeBus();
    const t = target('c1');
    bus.attach(t);
    await bus.start();
    sub.deliver(encodeInvalidation(msg({ origin: 'self' })));
    expect(t.invalidate).not.toHaveBeenCalled();
  });

  it('drops unknown caches, malformed messages and other channels without throwing', async () => {
    const { bus, sub } = makeBus();
    const t = target('c1');
    bus.attach(t);
    await bus.start();
    expect(() => sub.deliver(encodeInvalidation(msg({ cache: 'nobody' })))).not.toThrow();
    expect(() => sub.deliver('{garbage')).not.toThrow();
    expect(() => sub.deliver(encodeInvalidation(msg()), 'some-other-channel')).not.toThrow();
    expect(t.invalidate).not.toHaveBeenCalled();
  });

  it('attach replaces a target with the same name', async () => {
    const { bus, sub } = makeBus();
    const first = target('c1');
    const second = target('c1');
    bus.attach(first);
    bus.attach(second);
    await bus.start();
    sub.deliver(encodeInvalidation(msg()));
    expect(first.invalidate).not.toHaveBeenCalled();
    expect(second.invalidate).toHaveBeenCalledWith('org-1');
  });

  it('a throwing target does not escape the message handler, and is counted as error', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { bus, sub } = makeBus();
    bus.attach({ name: 'throws-on-receive', invalidate: () => { throw new Error('bad cache'); } });
    await bus.start();
    expect(() => sub.deliver(encodeInvalidation(msg({ cache: 'throws-on-receive' })))).not.toThrow();
    const text = await metricsRegistry.getSingleMetricAsString('breeze_cluster_cache_invalidations_received_total');
    expect(text).toContain('cache="throws-on-receive",result="error"} 1');
    err.mockRestore();
  });

  it('finds targets through clusterCacheRegistry when nothing is attached', async () => {
    const { bus, sub } = makeBus();
    const t = target('registry-only-target');
    registerClusterCache(t);
    await bus.start();
    sub.deliver(encodeInvalidation(msg({ cache: 'registry-only-target' })));
    expect(t.invalidate).toHaveBeenCalledWith('org-1');
  });
});

describe('ClusterCacheBus.start (#8144)', () => {
  afterEach(() => vi.useRealTimers());

  it('resolves subscribed, and returns the same promise when called twice', async () => {
    const { bus, sub } = makeBus();
    const p1 = bus.start();
    expect(bus.start()).toBe(p1);
    await expect(p1).resolves.toBe('subscribed');
    expect(bus.subscribed).toBe(true);
    expect(sub.subscribe).toHaveBeenCalledTimes(1);
    expect(sub.subscribe).toHaveBeenCalledWith(CLUSTER_CACHE_CHANNEL);
  });

  it('resolves unavailable without a subscriber', async () => {
    const { bus } = makeBus({ createSubscriber: () => null });
    await expect(bus.start()).resolves.toBe('unavailable');
    expect(bus.subscribed).toBe(false);
  });

  it('resolves failed and disconnects when subscribe rejects', async () => {
    const { bus, sub } = makeBus();
    sub.mode = 'reject';
    await expect(bus.start()).resolves.toBe('failed');
    expect(sub.disconnect).toHaveBeenCalled();
    expect(bus.subscribed).toBe(false);
  });

  it('on timeout keeps the subscriber, and a late subscribe resolves into a resync (D9)', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { bus, sub } = makeBus({ subscribeTimeoutMs: 1_000 });
    const t = target('c1');
    bus.attach(t);
    sub.mode = 'deferred';
    const started = bus.start();
    await vi.advanceTimersByTimeAsync(1_000);
    await expect(started).resolves.toBe('timeout');
    expect(sub.disconnect).not.toHaveBeenCalled();
    expect(sub.quit).not.toHaveBeenCalled();
    expect(bus.subscribed).toBe(false);

    sub.deferreds[0]!.resolve(1);
    await vi.advanceTimersByTimeAsync(0);
    expect(bus.subscribed).toBe(true);
    expect(t.invalidate).toHaveBeenCalledTimes(1);
    expect(t.invalidate.mock.calls[0]).toHaveLength(0);
  });

  it('a late rejection after the timeout raises no unhandled rejection', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    try {
      const { bus, sub } = makeBus({ subscribeTimeoutMs: 1_000 });
      sub.mode = 'deferred';
      const started = bus.start();
      await vi.advanceTimersByTimeAsync(1_000);
      await expect(started).resolves.toBe('timeout');
      sub.deferreds[0]!.reject(new Error('late refusal'));
      vi.useRealTimers();
      await flush();
      await flush();
      expect(unhandled).not.toHaveBeenCalled();
      expect(bus.subscribed).toBe(false);
    } finally {
      process.off('unhandledRejection', unhandled);
    }
  });
});

describe('ClusterCacheBus reconnect resync (D6, #8144)', () => {
  let bus: ClusterCacheBus;
  let sub: FakeSubscriber;
  let t1: ReturnType<typeof target>;
  let t2: ReturnType<typeof target>;

  beforeEach(() => {
    ({ bus, sub } = makeBus());
    t1 = target('c1');
    t2 = target('c2');
    bus.attach(t1);
    bus.attach(t2);
  });

  it('the first ready, even while the first subscribe is pending, clears nothing', async () => {
    sub.mode = 'deferred';
    const started = bus.start();
    sub.emit('ready');
    sub.deferreds[0]!.resolve(1);
    await expect(started).resolves.toBe('subscribed');
    await flush();
    expect(t1.invalidate).not.toHaveBeenCalled();
    expect(sub.subscribe).toHaveBeenCalledTimes(1);
  });

  it('a subscriber already connected at start() treats its next ready as a reconnect', async () => {
    (sub as unknown as { status: string }).status = 'ready';
    await bus.start();
    sub.emit('ready');
    await flush();
    expect(sub.subscribe).toHaveBeenCalledTimes(2);
    expect(t1.invalidate).toHaveBeenCalledTimes(1);
  });

  it('a later ready re-subscribes, and clears every target only once the subscribe resolves', async () => {
    await bus.start();
    sub.emit('ready');
    sub.mode = 'deferred';
    sub.emit('close');
    expect(bus.subscribed).toBe(false);
    sub.emit('ready');
    await flush();
    expect(sub.subscribe).toHaveBeenCalledTimes(2);
    expect(t1.invalidate).not.toHaveBeenCalled();
    sub.deferreds[0]!.resolve(1);
    await flush();
    expect(t1.invalidate).toHaveBeenCalledTimes(1);
    expect(t2.invalidate).toHaveBeenCalledTimes(1);
    expect(bus.subscribed).toBe(true);
  });

  it('two reconnects produce two clears, and the resync series moves', async () => {
    const before = (await metricsRegistry.getSingleMetric('breeze_cluster_cache_resyncs_total')!.get()).values[0]?.value ?? 0;
    await bus.start();
    sub.emit('ready');
    sub.emit('ready');
    await flush();
    sub.emit('ready');
    await flush();
    expect(t1.invalidate).toHaveBeenCalledTimes(2);
    const after = (await metricsRegistry.getSingleMetric('breeze_cluster_cache_resyncs_total')!.get()).values[0]?.value ?? 0;
    expect(after - before).toBe(2);
  });

  it('a throwing target does not stop the resync of the others', async () => {
    bus.attach({ name: 'c1', invalidate: () => { throw new Error('bad'); } });
    await bus.start();
    sub.emit('ready');
    sub.emit('ready');
    await flush();
    expect(t2.invalidate).toHaveBeenCalledTimes(1);
  });

  it('a failed re-subscribe leaves the bus unsubscribed and clears nothing', async () => {
    await bus.start();
    sub.emit('ready');
    sub.mode = 'reject';
    sub.emit('ready');
    await flush();
    expect(bus.subscribed).toBe(false);
    expect(t1.invalidate).not.toHaveBeenCalled();
  });

  it('after stop(), a late ready or message invalidates nothing', async () => {
    await bus.start();
    sub.emit('ready');
    await bus.stop();
    expect(sub.quit).toHaveBeenCalled();
    expect(bus.subscribed).toBe(false);
    sub.emit('ready');
    sub.deliver(encodeInvalidation(msg()));
    await flush();
    expect(t1.invalidate).not.toHaveBeenCalled();
    expect(sub.subscribe).toHaveBeenCalledTimes(1);
  });

  it('stop() falls back to disconnect() when quit() rejects', async () => {
    await bus.start();
    sub.quit.mockRejectedValueOnce(new Error('EPIPE'));
    await expect(bus.stop()).resolves.toBeUndefined();
    expect(sub.disconnect).toHaveBeenCalled();
  });
});

describe('ClusterCacheBus start retry (#8638)', () => {
  const MIN = 1_000;
  const MAX = 30_000;
  let warn: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  });
  afterEach(() => {
    warn.mockRestore();
    vi.useRealTimers();
  });

  /** A factory that hands out one fake per call, each with its own subscribe mode. */
  function sequence(modes: Array<SubscribeMode | 'null' | 'throw'>) {
    const subs: FakeSubscriber[] = [];
    let calls = 0;
    const createSubscriber = vi.fn((): SubscriberLike | null => {
      const mode = modes[Math.min(calls, modes.length - 1)]!;
      calls += 1;
      if (mode === 'null') return null;
      if (mode === 'throw') throw new Error('duplicate failed');
      const sub = new FakeSubscriber();
      sub.mode = mode;
      subs.push(sub);
      return sub as unknown as SubscriberLike;
    });
    return { subs, createSubscriber, calls: () => calls };
  }
  const tick = (ms: number) => vi.advanceTimersByTimeAsync(ms);

  it('retries an unavailable start, resyncs on that subscribe, and leaves no timer after it', async () => {
    const seq = sequence(['null', 'resolve']);
    const { bus } = makeBus({ createSubscriber: seq.createSubscriber });
    const t = target('c1');
    bus.attach(t);
    await expect(bus.start()).resolves.toBe('unavailable');
    expect(vi.getTimerCount()).toBe(1);
    await tick(MIN);
    expect(bus.subscribed).toBe(true);
    expect(seq.calls()).toBe(2);
    expect(t.invalidate).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('retries a failed start (rejected subscribe, throwing factory) and disconnects the dropped connection', async () => {
    const seq = sequence(['reject', 'throw', 'resolve']);
    const { bus } = makeBus({ createSubscriber: seq.createSubscriber });
    await expect(bus.start()).resolves.toBe('failed');
    expect(seq.subs[0]!.disconnect).toHaveBeenCalledTimes(1);
    await tick(MIN);
    expect(bus.subscribed).toBe(false);
    await tick(2 * MIN);
    expect(bus.subscribed).toBe(true);
    expect(seq.calls()).toBe(3);
  });

  it('backs off 1 s doubling to a 30 s cap', async () => {
    const seq = sequence(['null']);
    const { bus } = makeBus({ createSubscriber: seq.createSubscriber });
    await bus.start();
    const waits: number[] = [];
    let expected = MIN;
    for (let i = 0; i < 8; i += 1) {
      const before = seq.calls();
      await tick(expected - 1);
      expect(seq.calls()).toBe(before);
      await tick(1);
      expect(seq.calls()).toBe(before + 1);
      waits.push(expected);
      expected = Math.min(expected * 2, MAX);
    }
    expect(waits).toEqual([1_000, 2_000, 4_000, 8_000, 16_000, 30_000, 30_000, 30_000]);
  });

  it('a restart after stop() begins again at 1 s, not where the last streak ended', async () => {
    const seq = sequence(['null', 'null', 'null', 'null', 'resolve']);
    const { bus } = makeBus({ createSubscriber: seq.createSubscriber });
    await bus.start();
    await tick(MIN);
    await tick(2 * MIN);
    expect(seq.calls()).toBe(3); // the next wait would be 8 s
    await bus.stop();
    await bus.start();
    expect(seq.calls()).toBe(4);
    await tick(MIN);
    expect(bus.subscribed).toBe(true);
    expect(seq.calls()).toBe(5);
  });

  it('a first success does not resync', async () => {
    const seq = sequence(['resolve']);
    const { bus } = makeBus({ createSubscriber: seq.createSubscriber });
    const t = target('c1');
    bus.attach(t);
    await expect(bus.start()).resolves.toBe('subscribed');
    await tick(60_000);
    expect(t.invalidate).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('a timeout is not retried: the subscriber is kept', async () => {
    const seq = sequence(['deferred']);
    const { bus } = makeBus({ createSubscriber: seq.createSubscriber, subscribeTimeoutMs: 1_000 });
    const started = bus.start();
    await tick(1_000);
    await expect(started).resolves.toBe('timeout');
    await tick(60_000);
    expect(seq.calls()).toBe(1);
  });

  it('a subscribe rejected after the boot timeout drops that connection and retries', async () => {
    const seq = sequence(['deferred', 'resolve']);
    const { bus } = makeBus({ createSubscriber: seq.createSubscriber, subscribeTimeoutMs: 1_000 });
    const t = target('c1');
    bus.attach(t);
    const started = bus.start();
    await tick(1_000);
    await expect(started).resolves.toBe('timeout');
    seq.subs[0]!.deferreds[0]!.reject(new Error('refused'));
    await tick(0);
    expect(seq.subs[0]!.disconnect).toHaveBeenCalledTimes(1);
    await tick(MIN);
    expect(bus.subscribed).toBe(true);
    expect(seq.calls()).toBe(2);
    expect(t.invalidate).toHaveBeenCalledTimes(1);
  });

  it('stop() during the wait cancels the retry, and start() works again afterwards', async () => {
    const seq = sequence(['null', 'resolve']);
    const { bus } = makeBus({ createSubscriber: seq.createSubscriber });
    await bus.start();
    expect(vi.getTimerCount()).toBe(1);
    await bus.stop();
    expect(vi.getTimerCount()).toBe(0);
    await tick(60_000);
    expect(seq.calls()).toBe(1);
    await expect(bus.start()).resolves.toBe('subscribed');
    expect(seq.calls()).toBe(2);
  });

  it('stop() during a retry attempt abandons it: that connection is released and nothing resyncs or retries', async () => {
    const seq = sequence(['null', 'deferred']);
    const { bus } = makeBus({ createSubscriber: seq.createSubscriber, subscribeTimeoutMs: 5_000 });
    const t = target('c1');
    bus.attach(t);
    await bus.start();
    await tick(MIN);
    expect(seq.calls()).toBe(2);
    await bus.stop();
    expect(seq.subs[0]!.quit).toHaveBeenCalled();
    seq.subs[0]!.deferreds[0]!.resolve(1);
    await tick(60_000);
    expect(bus.subscribed).toBe(false);
    expect(t.invalidate).not.toHaveBeenCalled();
    expect(seq.calls()).toBe(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('never holds two connections: one attempt at a time', async () => {
    const seq = sequence(['reject', 'reject', 'deferred']);
    const { bus } = makeBus({ createSubscriber: seq.createSubscriber, subscribeTimeoutMs: 100_000 });
    await bus.start();
    await tick(MIN);
    await tick(2 * MIN);
    expect(seq.calls()).toBe(3);
    // The third is still pending: no timer may start a fourth beside it.
    await tick(120_000);
    expect(seq.calls()).toBe(3);
    expect(seq.subs[0]!.disconnect).toHaveBeenCalledTimes(1);
    expect(seq.subs[1]!.disconnect).toHaveBeenCalledTimes(1);
    expect(seq.subs[2]!.disconnect).not.toHaveBeenCalled();
  });

  it('start() called while a retry is waiting returns the first attempt and makes no extra connection', async () => {
    const seq = sequence(['null', 'resolve']);
    const { bus } = makeBus({ createSubscriber: seq.createSubscriber });
    const first = bus.start();
    expect(bus.start()).toBe(first);
    await first;
    expect(bus.start()).toBe(first);
    expect(seq.calls()).toBe(1);
  });

  it('logs a failing loop rate-limited, not once per attempt', async () => {
    const seq = sequence(['null']);
    const { bus } = makeBus({ createSubscriber: seq.createSubscriber });
    await bus.start();
    for (let i = 0; i < 5; i += 1) await tick(MAX);
    expect(seq.calls()).toBeGreaterThan(5);
    expect(warn.mock.calls.filter((c: unknown[]) => String(c[0]).includes('Redis unavailable')).length).toBeLessThanOrEqual(1 + Math.ceil((5 * MAX) / 60_000));
  });

  describe('with Redis not configured, as before the retry existed', () => {
    it.each([['null', 'unavailable'], ['throw', 'failed'], ['reject', 'failed']] as const)(
      'a start that ends by %s is %s, with no timer and no second attempt', async (mode, outcome) => {
        const seq = sequence([mode]);
        const { bus } = makeBus({ createSubscriber: seq.createSubscriber, retryStart: () => false });
        await expect(bus.start()).resolves.toBe(outcome);
        expect(vi.getTimerCount()).toBe(0);
        await tick(10 * MAX);
        expect(seq.calls()).toBe(1);
        expect(warn.mock.calls.flat().join()).not.toContain('retrying');
      },
    );

    it('a subscribe refused after the boot timeout is still made good, as a kept connection was', async () => {
      const seq = sequence(['deferred', 'resolve']);
      const { bus } = makeBus({ createSubscriber: seq.createSubscriber, retryStart: () => false, subscribeTimeoutMs: 100 });
      const started = bus.start();
      await tick(100);
      await expect(started).resolves.toBe('timeout');
      seq.subs[0]!.deferreds[0]!.reject(new Error('refused'));
      await tick(MIN);
      expect(bus.subscribed).toBe(true);
    });
  });

  describe('the process bus', () => {
    const VARS = ['REDIS_URL', 'REDIS_HOST', 'REDIS_PASSWORD', 'REDIS_PASSWORD_FILE'];
    async function attempts(configured: boolean): Promise<number> {
      for (const name of VARS) vi.stubEnv(name, '');
      if (configured) vi.stubEnv('REDIS_HOST', 'redis');
      const getRedis = vi.fn(() => null);
      vi.resetModules();
      vi.doMock('./redis', () => ({ getRedis }));
      try {
        const bus = (await import('./clusterCacheBus')).getClusterCacheBus();
        await expect(bus.start()).resolves.toBe('unavailable');
        await tick(MIN + 2 * MIN);
        await bus.stop();
        return getRedis.mock.calls.length;
      } finally {
        vi.doUnmock('./redis');
        vi.resetModules();
        vi.unstubAllEnvs();
      }
    }

    it('retries when Redis is configured and absent at boot', async () => {
      expect(await attempts(true)).toBe(3);
    });
    it('tries once when Redis is not configured', async () => {
      expect(await attempts(false)).toBe(1);
    });
  });
});
