import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// #13656 W2c: the disconnect subscription loop, with a fake Redis client. The
// same loop against a real Redis whose connections are killed, or that is
// refused at first, is in __tests__/integration/agentRoutingFanout.integration.test.ts.

type FakeConnection = EventEmitter & {
  options: Record<string, unknown>;
  subscribe: ReturnType<typeof vi.fn<(channel: string) => Promise<unknown>>>;
  disconnect: ReturnType<typeof vi.fn<() => void>>;
};
const seam = vi.hoisted(() => ({ client: null as null | { duplicate: (options: Record<string, unknown>) => unknown } }));
vi.mock('./redis', () => ({
  getRedis: vi.fn(() => seam.client),
  getRedisConnection: vi.fn(),
  getBullMQConnection: vi.fn(),
}));
vi.mock('../config/env', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../config/env')>()),
  breezeRole: vi.fn(() => 'all'),
}));
const applied = vi.hoisted(() => vi.fn<(raw: string, sockets: unknown) => number>(() => 1));
vi.mock('./agentCommandRelayEvict', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./agentCommandRelayEvict')>()),
  handleAgentDisconnectBroadcast: applied,
}));

import { AGENT_DISCONNECT_CHANNEL } from './agentCommandRelayEvict';
import { __resetRelayRedisFailureLogForTests } from './agentCommandRelay';
import { breezeRole } from '../config/env';
import {
  AGENT_DISCONNECT_SUBSCRIBE_RETRY_MAX_MS,
  AGENT_DISCONNECT_SUBSCRIBE_RETRY_MIN_MS,
  AGENT_DISCONNECT_SUBSCRIBE_TIMEOUT_MS,
  isAgentDisconnectSubscriberUp,
  startAgentDisconnectSubscriber,
  stopAgentDisconnectSubscriber,
} from './agentDisconnectSubscriber';
import { metricsRegistry } from './metricsRegistry';
import { AGENT_ROUTING_SUBSCRIBE_FAILURES_METRIC, AGENT_ROUTING_SUBSCRIBER_UP_METRIC } from './agentRoutingMetrics';

const connections: FakeConnection[] = [];
const never = () => new Promise<unknown>(() => {});

/** A shared client whose duplicates answer SUBSCRIBE with `answer(n)`, n counting connections from 0. */
function redisWith(answer: (connection: number) => Promise<unknown>) {
  return {
    duplicate: (options: Record<string, unknown>) => {
      const n = connections.length;
      const connection: FakeConnection = Object.assign(new EventEmitter(), {
        options,
        subscribe: vi.fn<(channel: string) => Promise<unknown>>(() => answer(n)),
        disconnect: vi.fn<() => void>(),
      });
      connections.push(connection);
      return connection;
    },
  };
}
/** Connections neither dropped by the loop nor ended by the server. */
const open = () => connections.filter((c) => c.disconnect.mock.calls.length === 0);

async function failures(reason: string): Promise<number> {
  const metric = await metricsRegistry.getSingleMetric(AGENT_ROUTING_SUBSCRIBE_FAILURES_METRIC)!.get();
  return metric.values.find((v) => v.labels.reason === reason)?.value ?? 0;
}
async function upGauge(): Promise<number | undefined> {
  return (await metricsRegistry.getSingleMetric(AGENT_ROUTING_SUBSCRIBER_UP_METRIC)!.get()).values[0]?.value;
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  __resetRelayRedisFailureLogForTests();
  connections.length = 0;
  applied.mockClear();
  seam.client = null;
  vi.mocked(breezeRole).mockReturnValue('all');
});
afterEach(() => {
  stopAgentDisconnectSubscriber();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('the subscription', () => {
  it('is one dedicated connection with no command deadline, and neither reconnects nor resubscribes by itself', async () => {
    seam.client = redisWith(async () => 1);
    startAgentDisconnectSubscriber();
    startAgentDisconnectSubscriber();
    await vi.advanceTimersByTimeAsync(0);

    expect(connections).toHaveLength(1);
    expect(connections[0]!.subscribe.mock.calls).toEqual([[AGENT_DISCONNECT_CHANNEL]]);
    expect(connections[0]!.options).toMatchObject({ commandTimeout: undefined, autoResubscribe: false });
    expect((connections[0]!.options.retryStrategy as (times: number) => unknown)(1)).toBeNull();
    expect(isAgentDisconnectSubscriberUp()).toBe(true);
    expect(await upGauge()).toBe(1);
    // Confirmed: the attempt's deadline no longer applies.
    await vi.advanceTimersByTimeAsync(10 * AGENT_DISCONNECT_SUBSCRIBE_TIMEOUT_MS);
    expect(connections).toHaveLength(1);
  });

  it('applies each message of its channel once, and none of another; a throw in one does not end it', async () => {
    seam.client = redisWith(async () => 1);
    startAgentDisconnectSubscriber();
    await vi.advanceTimersByTimeAsync(0);
    connections[0]!.emit('message', 'another-channel', 'x');
    applied.mockImplementationOnce(() => { throw new Error('map fault'); });
    connections[0]!.emit('message', AGENT_DISCONNECT_CHANNEL, 'first');
    connections[0]!.emit('message', AGENT_DISCONNECT_CHANNEL, 'second');
    expect(applied.mock.calls.map(([raw]) => raw)).toEqual(['first', 'second']);
  });

  it('is not made on the worker role, which holds no sockets', async () => {
    vi.mocked(breezeRole).mockReturnValue('worker');
    seam.client = redisWith(async () => 1);
    startAgentDisconnectSubscriber();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(connections).toHaveLength(0);
  });

  it('a stop drops the connection, reads deaf, and ends the retries', async () => {
    seam.client = redisWith(async () => 1);
    startAgentDisconnectSubscriber();
    await vi.advanceTimersByTimeAsync(0);
    stopAgentDisconnectSubscriber();
    expect(connections[0]!.disconnect).toHaveBeenCalledTimes(1);
    expect(await upGauge()).toBe(0);
    connections[0]!.emit('end');
    connections[0]!.emit('message', AGENT_DISCONNECT_CHANNEL, 'late');
    await vi.advanceTimersByTimeAsync(120_000);
    expect(connections).toHaveLength(1);
    expect(applied).not.toHaveBeenCalled();
  });
});

describe('every failure enters the same retry loop', () => {
  it('no Redis client at start: it retries from nothing and subscribes once there is one', async () => {
    const before = await failures('unavailable');
    startAgentDisconnectSubscriber();
    await vi.advanceTimersByTimeAsync(AGENT_DISCONNECT_SUBSCRIBE_RETRY_MIN_MS);
    expect(await failures('unavailable')).toBe(before + 2);
    expect(await upGauge()).toBe(0);

    seam.client = redisWith(async () => 1);
    await vi.advanceTimersByTimeAsync(2 * AGENT_DISCONNECT_SUBSCRIBE_RETRY_MIN_MS);
    expect(connections).toHaveLength(1);
    expect(isAgentDisconnectSubscriberUp()).toBe(true);
  });

  it('a client that throws, and a SUBSCRIBE that is refused, are retried', async () => {
    const before = await failures('failed');
    seam.client = { duplicate: () => { throw new Error('no such option'); } };
    startAgentDisconnectSubscriber();
    seam.client = redisWith(async (n) => { if (n === 0) throw new Error('NOPERM'); return 1; });
    await vi.advanceTimersByTimeAsync(AGENT_DISCONNECT_SUBSCRIBE_RETRY_MIN_MS);
    expect(await failures('failed')).toBe(before + 2);
    expect(isAgentDisconnectSubscriberUp()).toBe(false);
    await vi.advanceTimersByTimeAsync(2 * AGENT_DISCONNECT_SUBSCRIBE_RETRY_MIN_MS);
    expect(isAgentDisconnectSubscriberUp()).toBe(true);
    expect(open()).toHaveLength(1);
  });

  it('an unanswered SUBSCRIBE never piles up: each attempt drops its connection before the next makes one', async () => {
    const before = await failures('timeout');
    seam.client = redisWith(never);
    startAgentDisconnectSubscriber();
    for (let elapsed = 0; elapsed < 180_000; elapsed += 500) {
      await vi.advanceTimersByTimeAsync(500);
      expect(open().length).toBeLessThanOrEqual(1);
    }
    expect(connections.length).toBeGreaterThan(4);
    for (const connection of connections) expect(connection.subscribe).toHaveBeenCalledTimes(1);
    expect(await failures('timeout')).toBe(before + connections.length - open().length);
  });

  it('an answer that arrives after its attempt was given up changes nothing', async () => {
    let answerFirst!: () => void;
    seam.client = redisWith((n) => (n === 0 ? new Promise((resolve) => { answerFirst = () => resolve(1); }) : never()));
    startAgentDisconnectSubscriber();
    await vi.advanceTimersByTimeAsync(AGENT_DISCONNECT_SUBSCRIBE_TIMEOUT_MS + AGENT_DISCONNECT_SUBSCRIBE_RETRY_MIN_MS);
    expect(connections).toHaveLength(2);
    answerFirst();
    connections[0]!.emit('end');
    await vi.advanceTimersByTimeAsync(0);
    expect(isAgentDisconnectSubscriberUp()).toBe(false);
    expect(connections[1]!.disconnect).not.toHaveBeenCalled();
  });

  it('the wait doubles up to its cap, and a success resets it', async () => {
    const before = await failures('lost');
    seam.client = redisWith(async () => { throw new Error('refused'); });
    startAgentDisconnectSubscriber();
    for (const [elapsed, attempts] of [[0, 1], [1_000, 2], [1_999, 2], [1, 3], [3_999, 3], [1, 4]] as const) {
      await vi.advanceTimersByTimeAsync(elapsed);
      expect(connections).toHaveLength(attempts);
    }
    await vi.advanceTimersByTimeAsync(8_000 + 16_000 + AGENT_DISCONNECT_SUBSCRIBE_RETRY_MAX_MS);
    expect(connections).toHaveLength(7);
    await vi.advanceTimersByTimeAsync(AGENT_DISCONNECT_SUBSCRIBE_RETRY_MAX_MS - 1);
    expect(connections).toHaveLength(7);

    seam.client = redisWith(async () => 1);
    await vi.advanceTimersByTimeAsync(1);
    expect(isAgentDisconnectSubscriberUp()).toBe(true);
    const confirmed = connections.at(-1)!;

    // Its connection drops: deaf at once, and back after the first wait, not the capped one.
    confirmed.emit('end');
    expect(isAgentDisconnectSubscriberUp()).toBe(false);
    expect(await upGauge()).toBe(0);
    expect(await failures('lost')).toBe(before + 1);
    await vi.advanceTimersByTimeAsync(AGENT_DISCONNECT_SUBSCRIBE_RETRY_MIN_MS);
    expect(isAgentDisconnectSubscriberUp()).toBe(true);
    expect(confirmed.subscribe).toHaveBeenCalledTimes(1);
  });
});
