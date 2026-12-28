import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// #13656 W2d: the cluster waiter set, its id-only wire and its subscription
// loop, with a fake Redis client. Two module graphs against a real Redis are in
// __tests__/integration/clusterWaiters.integration.test.ts.

type FakeConnection = EventEmitter & {
  options: Record<string, unknown>;
  subscribe: ReturnType<typeof vi.fn<(channel: string) => Promise<unknown>>>;
  disconnect: ReturnType<typeof vi.fn<() => void>>;
};
const seam = vi.hoisted(() => ({
  client: null as null | Record<string, unknown>,
  /** Every method called on the shared client, by name: the "Redis commands" of a path. */
  calls: [] as string[],
  peers: [] as string[],
}));
vi.mock('./redis', () => ({
  getRedis: vi.fn(() => seam.client),
  getRedisConnection: vi.fn(),
  getBullMQConnection: vi.fn(),
}));
vi.mock('./instanceRegistry', () => ({ provenPeerInstances: vi.fn(() => seam.peers) }));
vi.mock('../config/env', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../config/env')>()),
  breezeRole: vi.fn(() => 'all'),
}));

import { breezeRole } from '../config/env';
import { INSTANCE_ID } from './instanceIdentity';
import { metricsRegistry } from './metricsRegistry';
import {
  CLUSTER_WAITER_PUBLISHED_METRIC,
  CLUSTER_WAITER_RECEIVED_METRIC,
  CLUSTER_WAITER_SUBSCRIBE_FAILURES_METRIC,
  CLUSTER_WAITER_SUBSCRIBER_UP_METRIC,
} from './clusterWaitersMetrics';
import {
  applyClusterWaiterMessage,
  CLUSTER_WAITER_CHANNEL,
  CLUSTER_WAITER_PUBLISH_TIMEOUT_MS,
  CLUSTER_WAITER_SUBSCRIBE_RETRY_MIN_MS,
  CLUSTER_WAITER_SUBSCRIBE_TIMEOUT_MS,
  createClusterWaiters,
  isClusterWaiterSubscriberUp,
  parseClusterWaiterSignal,
  startClusterWaiterSubscriber,
  stopClusterWaiterSubscriber,
  type ClusterWaitOutcome,
} from './clusterWaiters';

const connections: FakeConnection[] = [];
const published: Array<[string, string]> = [];

/**
 * A shared client that records every method called on it. `publish` answers
 * with `publishAnswer`; `duplicate` makes a subscriber connection answering
 * SUBSCRIBE with `subscribeAnswer(n)`.
 */
function recordingClient(options: {
  publishAnswer?: () => Promise<unknown>;
  subscribeAnswer?: (connection: number) => Promise<unknown>;
} = {}): Record<string, unknown> {
  const target: Record<string, unknown> = {
    publish: (channel: string, message: string) => {
      published.push([channel, message]);
      return (options.publishAnswer ?? (async () => 1))();
    },
    duplicate: (connectionOptions: Record<string, unknown>) => {
      const n = connections.length;
      const connection: FakeConnection = Object.assign(new EventEmitter(), {
        options: connectionOptions,
        subscribe: vi.fn<(channel: string) => Promise<unknown>>(() => (options.subscribeAnswer ?? (async () => 1))(n)),
        disconnect: vi.fn<() => void>(),
      });
      connections.push(connection);
      return connection;
    },
  };
  return new Proxy(target, {
    get(object, property) {
      const value = object[property as string];
      if (typeof value !== 'function') return value;
      return (...args: unknown[]) => {
        seam.calls.push(String(property));
        return (value as (...a: unknown[]) => unknown)(...args);
      };
    },
  });
}

async function counter(name: string, labels: Record<string, string>): Promise<number> {
  const metric = await metricsRegistry.getSingleMetric(name)!.get();
  return metric.values.find((v) => Object.entries(labels).every(([k, value]) => v.labels[k] === value))?.value ?? 0;
}
async function upGauge(): Promise<number | undefined> {
  return (await metricsRegistry.getSingleMetric(CLUSTER_WAITER_SUBSCRIBER_UP_METRIC)!.get()).values[0]?.value;
}

let nsCounter = 0;
/** Namespaces are unique per process, so each test makes its own. */
function freshNamespace(prefix = 'test'): string {
  nsCounter += 1;
  return `${prefix}-${nsCounter}`;
}

/** A namespace's remote-cancel declaration for these tests: `tunnel-http-T<n>-` with `tunnel_closed`. */
const tunnelShape = (prefix: string, code: string) => /^tunnel-http-T\d+-$/.test(prefix) && code === 'tunnel_closed';

function recorder<T>() {
  const outcomes: ClusterWaitOutcome<T>[] = [];
  return { outcomes, settle: (outcome: ClusterWaitOutcome<T>) => { outcomes.push(outcome); } };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  connections.length = 0;
  published.length = 0;
  seam.calls.length = 0;
  seam.client = null;
  seam.peers = [];
  vi.mocked(breezeRole).mockReturnValue('all');
});
afterEach(() => {
  stopClusterWaiterSubscriber();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('one API process: the waiter set is the old in-memory map', () => {
  it('a local result settles the local waiter synchronously, with zero Redis commands', () => {
    seam.client = recordingClient();
    const waiters = createClusterWaiters<string>(freshNamespace(), { remoteResolve: true });
    const { outcomes, settle } = recorder<string>();
    waiters.register('cmd-1', 60_000, settle);

    expect(waiters.resolveLocal('cmd-1', 'answer')).toBe(true);
    // Same call stack: no microtask, no timer, no Redis.
    expect(outcomes).toEqual([{ kind: 'local', value: 'answer' }]);
    expect(seam.calls).toEqual([]);
    expect(waiters.size()).toBe(0);
  });

  it('with no proven peer, an announce and a cancel send nothing to Redis', async () => {
    seam.client = recordingClient();
    const ns = freshNamespace();
    const waiters = createClusterWaiters<string>(ns, { remoteResolve: true, remoteCancel: tunnelShape });
    const { outcomes, settle } = recorder<string>();
    waiters.register('tunnel-http-T1-a', 60_000, settle);

    waiters.announceResolved('probe-x');
    expect(waiters.cancelByPrefix('tunnel-http-T1-', 'tunnel_closed')).toBe(1);
    await vi.advanceTimersByTimeAsync(0);

    expect(outcomes).toEqual([{ kind: 'cancelled', code: 'tunnel_closed' }]);
    expect(seam.calls).toEqual([]);
    expect(await counter(CLUSTER_WAITER_PUBLISHED_METRIC, { ns, op: 'resolved', result: 'no_peer' })).toBe(1);
    expect(await counter(CLUSTER_WAITER_PUBLISHED_METRIC, { ns, op: 'cancel', result: 'no_peer' })).toBe(1);
  });

  it('Redis down changes nothing for a local waiter (no client, or a client that throws)', async () => {
    const ns = freshNamespace();
    const waiters = createClusterWaiters<string>(ns, { remoteResolve: true });
    for (const client of [null, { publish: () => { throw new Error('ECONNREFUSED'); } }]) {
      seam.client = client;
      seam.peers = ['peer-1'];
      const { outcomes, settle } = recorder<string>();
      waiters.register('a-1', 60_000, settle);
      waiters.register('b-1', 60_000, settle);
      expect(waiters.resolveLocal('a-1', 'ok')).toBe(true);
      expect(waiters.cancelByPrefix('b-', 'tunnel_closed')).toBe(1);
      waiters.announceResolved('elsewhere');
      await vi.advanceTimersByTimeAsync(CLUSTER_WAITER_PUBLISH_TIMEOUT_MS);
      expect(outcomes).toEqual([{ kind: 'local', value: 'ok' }, { kind: 'cancelled', code: 'tunnel_closed' }]);
    }
  });

  it('a wait settles timeout once, and a result after it finds no waiter', async () => {
    const waiters = createClusterWaiters<string>(freshNamespace(), { remoteResolve: true });
    const { outcomes, settle } = recorder<string>();
    waiters.register('slow', 50, settle);
    await vi.advanceTimersByTimeAsync(50);
    expect(outcomes).toEqual([{ kind: 'timeout' }]);
    expect(waiters.resolveLocal('slow', 'late')).toBe(false);
    expect(outcomes).toHaveLength(1);
  });

  it('a settle that throws does not stop a cancel from settling the other matching waiters', () => {
    const waiters = createClusterWaiters<string>(freshNamespace(), { remoteResolve: false });
    const { outcomes, settle } = recorder<string>();
    waiters.register('t-1', 60_000, () => { throw new Error('caller fault'); });
    waiters.register('t-2', 60_000, settle);
    expect(waiters.cancelByPrefix('t-', 'tunnel_closed')).toBe(2);
    expect(outcomes).toEqual([{ kind: 'cancelled', code: 'tunnel_closed' }]);
    expect(waiters.size()).toBe(0);
  });

  it('cancel by prefix settles only the matching ids and answers the local count', () => {
    const waiters = createClusterWaiters<string>(freshNamespace(), { remoteResolve: false });
    const { outcomes, settle } = recorder<string>();
    waiters.register('http-T1-a', 60_000, settle);
    waiters.register('http-T2-b', 60_000, settle);
    expect(waiters.cancelByPrefix('http-T1-', 'tunnel_closed')).toBe(1);
    expect(outcomes).toEqual([{ kind: 'cancelled', code: 'tunnel_closed' }]);
    expect(waiters.resolveLocal('http-T2-b', 'ok')).toBe(true);
  });

  it('a replaced registration still times out, and its timer never removes the newer one', async () => {
    const waiters = createClusterWaiters<string>(freshNamespace(), { remoteResolve: true });
    const first = recorder<string>();
    const second = recorder<string>();
    waiters.register('same', 50, first.settle);
    waiters.register('same', 60_000, second.settle);
    await vi.advanceTimersByTimeAsync(50);
    // The replaced waiter still ends, at its own timeout: it never hangs.
    expect(first.outcomes).toEqual([{ kind: 'timeout' }]);
    expect(waiters.resolveLocal('same', 'ok')).toBe(true);
    expect(second.outcomes).toEqual([{ kind: 'local', value: 'ok' }]);
  });

  it('one waiter set per namespace', () => {
    const ns = freshNamespace();
    createClusterWaiters<string>(ns, { remoteResolve: true });
    expect(() => createClusterWaiters<string>(ns, { remoteResolve: true })).toThrow(/already/);
  });
});

describe('the wire carries ids and fixed codes only', () => {
  const resolved = { v: 1, op: 'resolved', origin: 'instance-b', ns: 'asset-probe', id: 'probe-1' };
  const cancel = { v: 1, op: 'cancel', origin: 'instance-c', ns: 'agent-command', prefix: 'tunnel-http-T1-', code: 'tunnel_closed' };

  it('parses exactly the two shapes', () => {
    expect(parseClusterWaiterSignal(JSON.stringify(resolved))).toEqual(resolved);
    expect(parseClusterWaiterSignal(JSON.stringify(cancel))).toEqual(cancel);
  });

  it('rejects a signal with any field beyond its shape: a result never rides along', () => {
    for (const extra of [{ result: { status: 'ok' } }, { stdout: 'secret' }, { error: 'x' }, { payload: {} }, { prefix: 'p' }]) {
      expect(parseClusterWaiterSignal(JSON.stringify({ ...resolved, ...extra })), JSON.stringify(extra)).toBeNull();
    }
    expect(parseClusterWaiterSignal(JSON.stringify({ ...cancel, id: 'x' }))).toBeNull();
    expect(parseClusterWaiterSignal(JSON.stringify({ ...cancel, stdout: 'x' }))).toBeNull();
  });

  it('rejects malformed values', () => {
    const bad = [
      'not json', 'null', '[]',
      JSON.stringify({ ...resolved, v: 2 }),
      JSON.stringify({ ...resolved, op: 'resolve' }),
      JSON.stringify({ ...resolved, ns: 'Bad NS' }),
      JSON.stringify({ ...resolved, origin: '' }),
      JSON.stringify({ ...resolved, id: '' }),
      JSON.stringify({ ...resolved, id: 'x'.repeat(257) }),
      JSON.stringify({ ...resolved, id: 'has space' }),
      JSON.stringify({ ...cancel, code: 'Tunnel closed!' }),
      JSON.stringify({ ...cancel, prefix: '' }),
      JSON.stringify({ v: 1, op: 'resolved', origin: 'b', ns: 'asset-probe' }),
    ];
    for (const raw of bad) expect(parseClusterWaiterSignal(raw), raw).toBeNull();
  });

  it('with a proven peer, an announce publishes exactly {v, op, origin, ns, id} on the channel', async () => {
    seam.client = recordingClient();
    seam.peers = ['peer-1'];
    const ns = freshNamespace();
    const waiters = createClusterWaiters<string>(ns, { remoteResolve: true, remoteCancel: tunnelShape });
    waiters.announceResolved('probe-abc');
    waiters.cancelByPrefix('tunnel-http-T9-', 'tunnel_closed');
    await vi.advanceTimersByTimeAsync(0);

    expect(published.map(([channel]) => channel)).toEqual([CLUSTER_WAITER_CHANNEL, CLUSTER_WAITER_CHANNEL]);
    expect(published.map(([, message]) => JSON.parse(message))).toEqual([
      { v: 1, op: 'resolved', origin: INSTANCE_ID, ns, id: 'probe-abc' },
      { v: 1, op: 'cancel', origin: INSTANCE_ID, ns, prefix: 'tunnel-http-T9-', code: 'tunnel_closed' },
    ]);
    expect(await counter(CLUSTER_WAITER_PUBLISHED_METRIC, { ns, op: 'resolved', result: 'published' })).toBe(1);
  });

  it('an id or code outside the wire rules is not sent; the local cancel still runs', async () => {
    seam.client = recordingClient();
    seam.peers = ['peer-1'];
    const ns = freshNamespace();
    const waiters = createClusterWaiters<string>(ns, { remoteResolve: true });
    const { outcomes, settle } = recorder<string>();
    waiters.register('t-1', 60_000, settle);
    expect(waiters.cancelByPrefix('t-', 'Free text error')).toBe(1);
    waiters.announceResolved('has space');
    await vi.advanceTimersByTimeAsync(0);
    expect(outcomes).toEqual([{ kind: 'cancelled', code: 'Free text error' }]);
    expect(published).toEqual([]);
    expect(await counter(CLUSTER_WAITER_PUBLISHED_METRIC, { ns, op: 'cancel', result: 'invalid' })).toBe(1);
    expect(await counter(CLUSTER_WAITER_PUBLISHED_METRIC, { ns, op: 'resolved', result: 'invalid' })).toBe(1);
  });

  it('a cancel the namespace would not take from another process is not sent; the local cancel still runs', async () => {
    seam.client = recordingClient();
    seam.peers = ['peer-1'];
    const declared = freshNamespace();
    const undeclared = freshNamespace();
    const withShape = createClusterWaiters<string>(declared, { remoteResolve: false, remoteCancel: tunnelShape });
    const withNone = createClusterWaiters<string>(undeclared, { remoteResolve: true });
    const { outcomes, settle } = recorder<string>();
    withShape.register('tunnel-http-T1-a', 60_000, settle);
    withNone.register('tunnel-http-T2-a', 60_000, settle);
    expect(withShape.cancelByPrefix('tunnel-http-', 'tunnel_closed')).toBe(1);
    expect(withNone.cancelByPrefix('tunnel-http-T2-', 'tunnel_closed')).toBe(1);
    await vi.advanceTimersByTimeAsync(0);
    expect(outcomes).toEqual([{ kind: 'cancelled', code: 'tunnel_closed' }, { kind: 'cancelled', code: 'tunnel_closed' }]);
    expect(published).toEqual([]);
    expect(await counter(CLUSTER_WAITER_PUBLISHED_METRIC, { ns: declared, op: 'cancel', result: 'invalid' })).toBe(1);
    expect(await counter(CLUSTER_WAITER_PUBLISHED_METRIC, { ns: undeclared, op: 'cancel', result: 'invalid' })).toBe(1);
  });

  it('a publish Redis never answers is given up at the deadline and counted', async () => {
    seam.client = recordingClient({ publishAnswer: () => new Promise(() => {}) });
    seam.peers = ['peer-1'];
    const ns = freshNamespace();
    createClusterWaiters<string>(ns, { remoteResolve: true }).announceResolved('probe-q');
    await vi.advanceTimersByTimeAsync(CLUSTER_WAITER_PUBLISH_TIMEOUT_MS);
    expect(await counter(CLUSTER_WAITER_PUBLISHED_METRIC, { ns, op: 'resolved', result: 'timeout' })).toBe(1);
  });
});

describe('a received signal', () => {
  const signal = (fields: Record<string, unknown>) => JSON.stringify({ v: 1, origin: 'instance-other', ...fields });

  it('resolved: settles the local waiter as remote; a second copy finds none and is counted no_waiter', async () => {
    const ns = freshNamespace();
    const waiters = createClusterWaiters<string>(ns, { remoteResolve: true });
    const { outcomes, settle } = recorder<string>();
    waiters.register('probe-1', 60_000, settle);
    applyClusterWaiterMessage(signal({ op: 'resolved', ns, id: 'probe-1' }));
    applyClusterWaiterMessage(signal({ op: 'resolved', ns, id: 'probe-1' }));
    expect(outcomes).toEqual([{ kind: 'remote' }]);
    expect(await counter(CLUSTER_WAITER_RECEIVED_METRIC, { ns, op: 'resolved', result: 'resolved' })).toBe(1);
    expect(await counter(CLUSTER_WAITER_RECEIVED_METRIC, { ns, op: 'resolved', result: 'no_waiter' })).toBe(1);
  });

  it('a result that arrives after the wait timed out is dropped and counted', async () => {
    const ns = freshNamespace();
    const waiters = createClusterWaiters<string>(ns, { remoteResolve: true });
    const { outcomes, settle } = recorder<string>();
    waiters.register('probe-late', 20, settle);
    await vi.advanceTimersByTimeAsync(20);
    applyClusterWaiterMessage(signal({ op: 'resolved', ns, id: 'probe-late' }));
    expect(outcomes).toEqual([{ kind: 'timeout' }]);
    expect(await counter(CLUSTER_WAITER_RECEIVED_METRIC, { ns, op: 'resolved', result: 'no_waiter' })).toBe(1);
  });

  it('cancel: settles the matching local waiters with the code', () => {
    const ns = freshNamespace();
    const waiters = createClusterWaiters<string>(ns, { remoteResolve: false, remoteCancel: tunnelShape });
    const { outcomes, settle } = recorder<string>();
    waiters.register('tunnel-http-T1-a', 60_000, settle);
    waiters.register('tunnel-http-T2-a', 60_000, settle);
    applyClusterWaiterMessage(signal({ op: 'cancel', ns, prefix: 'tunnel-http-T1-', code: 'tunnel_closed' }));
    expect(outcomes).toEqual([{ kind: 'cancelled', code: 'tunnel_closed' }]);
    expect(waiters.size()).toBe(1);
  });

  it('a message with an extra field settles nothing and is counted rejected', async () => {
    const ns = freshNamespace();
    const waiters = createClusterWaiters<string>(ns, { remoteResolve: true });
    const { outcomes, settle } = recorder<string>();
    waiters.register('probe-2', 60_000, settle);
    const before = await counter(CLUSTER_WAITER_RECEIVED_METRIC, { ns: 'unknown', result: 'rejected' });
    applyClusterWaiterMessage(signal({ op: 'resolved', ns, id: 'probe-2', result: { status: 'ok' } }));
    expect(outcomes).toEqual([]);
    expect(await counter(CLUSTER_WAITER_RECEIVED_METRIC, { ns: 'unknown', result: 'rejected' })).toBe(before + 1);
  });

  it('a resolve for a namespace that takes none is rejected: its result cannot cross', async () => {
    const ns = freshNamespace();
    const waiters = createClusterWaiters<string>(ns, { remoteResolve: false });
    const { outcomes, settle } = recorder<string>();
    waiters.register('cmd-1', 60_000, settle);
    applyClusterWaiterMessage(signal({ op: 'resolved', ns, id: 'cmd-1' }));
    expect(outcomes).toEqual([]);
    expect(await counter(CLUSTER_WAITER_RECEIVED_METRIC, { ns, op: 'resolved', result: 'rejected' })).toBe(1);
  });

  it('cancel: a namespace that declares no remote cancel takes none (rejected, counted, nothing settles)', async () => {
    const ns = freshNamespace();
    const waiters = createClusterWaiters<string>(ns, { remoteResolve: true });
    const { outcomes, settle } = recorder<string>();
    waiters.register('tunnel-http-T1-a', 60_000, settle);
    applyClusterWaiterMessage(signal({ op: 'cancel', ns, prefix: 'tunnel-http-T1-', code: 'tunnel_closed' }));
    expect(outcomes).toEqual([]);
    expect(waiters.size()).toBe(1);
    expect(await counter(CLUSTER_WAITER_RECEIVED_METRIC, { ns, op: 'cancel', result: 'rejected' })).toBe(1);
    // Its own cancels still settle here.
    expect(waiters.cancelByPrefix('tunnel-http-T1-', 'tunnel_closed')).toBe(1);
    expect(outcomes).toEqual([{ kind: 'cancelled', code: 'tunnel_closed' }]);
  });

  it('cancel: only the shape the namespace declares is taken; anything else is rejected and counted', async () => {
    const ns = freshNamespace();
    const waiters = createClusterWaiters<string>(ns, { remoteResolve: false, remoteCancel: tunnelShape });
    const { outcomes, settle } = recorder<string>();
    waiters.register('tunnel-http-T1-a', 60_000, settle);
    for (const [prefix, code] of [['tunnel-http-', 'tunnel_closed'], ['tunnel-', 'tunnel_closed'], ['tunnel-http-T1-', 'timeout'], ['t', 'tunnel_closed']]) {
      applyClusterWaiterMessage(signal({ op: 'cancel', ns, prefix, code }));
    }
    expect(outcomes).toEqual([]);
    expect(await counter(CLUSTER_WAITER_RECEIVED_METRIC, { ns, op: 'cancel', result: 'rejected' })).toBe(4);
    applyClusterWaiterMessage(signal({ op: 'cancel', ns, prefix: 'tunnel-http-T1-', code: 'tunnel_closed' }));
    expect(outcomes).toEqual([{ kind: 'cancelled', code: 'tunnel_closed' }]);
  });

  it('cancel: a declaration that throws is a rejection, never a throw out of the subscriber', async () => {
    const ns = freshNamespace();
    const waiters = createClusterWaiters<string>(ns, { remoteResolve: false, remoteCancel: () => { throw new Error('boom'); } });
    const { outcomes, settle } = recorder<string>();
    waiters.register('tunnel-http-T1-a', 60_000, settle);
    expect(() => applyClusterWaiterMessage(signal({ op: 'cancel', ns, prefix: 'tunnel-http-T1-', code: 'tunnel_closed' }))).not.toThrow();
    expect(outcomes).toEqual([]);
    expect(await counter(CLUSTER_WAITER_RECEIVED_METRIC, { ns, op: 'cancel', result: 'rejected' })).toBe(1);
  });

  it('its own message, and an unknown namespace, settle nothing', async () => {
    const ns = freshNamespace();
    const waiters = createClusterWaiters<string>(ns, { remoteResolve: true });
    const { outcomes, settle } = recorder<string>();
    waiters.register('probe-3', 60_000, settle);
    applyClusterWaiterMessage(JSON.stringify({ v: 1, origin: INSTANCE_ID, op: 'resolved', ns, id: 'probe-3' }));
    applyClusterWaiterMessage(signal({ op: 'resolved', ns: 'nobody-here', id: 'probe-3' }));
    expect(outcomes).toEqual([]);
    expect(await counter(CLUSTER_WAITER_RECEIVED_METRIC, { ns, op: 'resolved', result: 'self' })).toBe(1);
    expect(await counter(CLUSTER_WAITER_RECEIVED_METRIC, { ns: 'unknown', result: 'unknown_namespace' })).toBeGreaterThanOrEqual(1);
  });
});

describe('the subscription loop', () => {
  it('is one dedicated connection with a stated command deadline, no reconnect and no resubscribe', async () => {
    seam.client = recordingClient();
    startClusterWaiterSubscriber();
    startClusterWaiterSubscriber();
    await vi.advanceTimersByTimeAsync(0);
    expect(connections).toHaveLength(1);
    expect(connections[0]!.subscribe.mock.calls).toEqual([[CLUSTER_WAITER_CHANNEL]]);
    expect(Object.prototype.hasOwnProperty.call(connections[0]!.options, 'commandTimeout')).toBe(true);
    expect(connections[0]!.options).toMatchObject({ commandTimeout: undefined, autoResubscribe: false });
    expect((connections[0]!.options.retryStrategy as (times: number) => unknown)(1)).toBeNull();
    expect(isClusterWaiterSubscriberUp()).toBe(true);
    expect(await upGauge()).toBe(1);
  });

  it('applies the messages of its channel to the waiter sets', async () => {
    seam.client = recordingClient();
    const ns = freshNamespace();
    const waiters = createClusterWaiters<string>(ns, { remoteResolve: true });
    const { outcomes, settle } = recorder<string>();
    waiters.register('probe-sub', 60_000, settle);
    startClusterWaiterSubscriber();
    await vi.advanceTimersByTimeAsync(0);
    const message = JSON.stringify({ v: 1, op: 'resolved', origin: 'other', ns, id: 'probe-sub' });
    connections[0]!.emit('message', 'another-channel', message);
    expect(outcomes).toEqual([]);
    connections[0]!.emit('message', CLUSTER_WAITER_CHANNEL, message);
    expect(outcomes).toEqual([{ kind: 'remote' }]);
  });

  it('started with no Redis client, it subscribes once there is one', async () => {
    const before = await counter(CLUSTER_WAITER_SUBSCRIBE_FAILURES_METRIC, { reason: 'unavailable' });
    startClusterWaiterSubscriber();
    await vi.advanceTimersByTimeAsync(CLUSTER_WAITER_SUBSCRIBE_RETRY_MIN_MS);
    expect(await counter(CLUSTER_WAITER_SUBSCRIBE_FAILURES_METRIC, { reason: 'unavailable' })).toBe(before + 2);
    expect(isClusterWaiterSubscriberUp()).toBe(false);
    seam.client = recordingClient();
    await vi.advanceTimersByTimeAsync(2 * CLUSTER_WAITER_SUBSCRIBE_RETRY_MIN_MS);
    expect(connections).toHaveLength(1);
    expect(isClusterWaiterSubscriberUp()).toBe(true);
  });

  it('a lost subscription subscribes again on a new connection; an unanswered one never piles up', async () => {
    seam.client = recordingClient();
    startClusterWaiterSubscriber();
    await vi.advanceTimersByTimeAsync(0);
    connections[0]!.emit('end');
    expect(isClusterWaiterSubscriberUp()).toBe(false);
    seam.client = recordingClient({ subscribeAnswer: () => new Promise(() => {}) });
    for (let elapsed = 0; elapsed < 60_000; elapsed += 500) {
      await vi.advanceTimersByTimeAsync(500);
      expect(connections.filter((c) => c.disconnect.mock.calls.length === 0).length).toBeLessThanOrEqual(1);
    }
    expect(connections.length).toBeGreaterThan(2);
    seam.client = recordingClient();
    await vi.advanceTimersByTimeAsync(CLUSTER_WAITER_SUBSCRIBE_TIMEOUT_MS + 30_000);
    expect(isClusterWaiterSubscriberUp()).toBe(true);
  });

  it('is not made on the worker role', async () => {
    vi.mocked(breezeRole).mockReturnValue('worker');
    seam.client = recordingClient();
    startClusterWaiterSubscriber();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(connections).toHaveLength(0);
  });
});
