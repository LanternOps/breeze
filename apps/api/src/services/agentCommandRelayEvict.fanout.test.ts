import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// #13656 W2c: the eviction fan-out to every live API process. The evict and
// relay modules are real; Redis, the socket map, presence, the DB context and
// BullMQ are mocked, so what is asserted is what is published and what each
// receiver closes. The real pub/sub path is
// __tests__/integration/agentRoutingFanout.integration.test.ts.

const redisMock = {
  set: vi.fn(), get: vi.fn(), eval: vi.fn(), exists: vi.fn(), publish: vi.fn(), duplicate: vi.fn(), time: vi.fn(),
};
/** Redis TIME the fence is read from: 1_700_000_000.000123 s. */
const FENCE = 1_700_000_000_000_123;
vi.mock('./redis', () => ({
  getRedis: vi.fn(() => redisMock),
  getRedisConnection: vi.fn(() => redisMock),
  getBullMQConnection: vi.fn(() => redisMock),
}));
vi.mock('../routes/agentWs', () => ({
  isAgentConnected: vi.fn(),
  sendCommandToAgent: vi.fn(),
  disconnectAgent: vi.fn(),
}));
vi.mock('./agentPresence', () => ({
  readAgentPresence: vi.fn(),
  probeAgentPresence: vi.fn(),
  readAgentPresenceBatch: vi.fn(async (ids: string[]) => new Map(ids.map((id) => [id, null]))),
}));
const afterCommit = vi.hoisted(() => [] as Array<() => unknown>);
vi.mock('../db', () => ({
  hasDbAccessContext: vi.fn(() => false),
  runAfterDbContextCommit: vi.fn((_label: string, work: () => unknown) => { afterCommit.push(work); }),
}));
vi.mock('./bullmqQueue', () => ({ createInstrumentedQueue: vi.fn() }));
vi.mock('../config/env', () => ({ breezeRole: vi.fn(() => 'all') }));
// The receivers' socket map (services/localAgentSockets.ts).
const sockets = vi.hoisted(() => ({
  disconnectAgent: vi.fn((_agentId: string, _code: number, _reason: string): 'closed' | 'close-failed' | 'not-connected' => 'not-connected'),
  getAgentPresenceEpoch: vi.fn((_agentId: string): number | null => null),
  getConnectedAgentCount: vi.fn(() => 0),
  revalidateLocalAgentSockets: vi.fn(async () => ({ checked: 0, closed: 0, unknown: 0 })),
}));
vi.mock('./localAgentSockets', () => ({ localAgentSockets: () => sockets, registerLocalAgentSockets: vi.fn() }));
vi.mock('./instanceRegistry', () => ({ listLiveInstances: vi.fn(async () => []) }));
vi.mock('./sentry', () => ({ captureException: vi.fn() }));

import {
  AGENT_DISCONNECT_CHANNEL,
  AGENT_DISCONNECT_PUBLISH_TIMEOUT_MS,
  AGENT_DISCONNECT_SUBSCRIBE_RETRY_MIN_MS,
  AGENT_DISCONNECT_SUBSCRIBE_TIMEOUT_MS,
  AGENT_SOCKET_REVALIDATE_INTERVAL_MS,
  RELAY_EVICT_MAX_ENTRIES,
  broadcastAgentDisconnect,
  evictAgentSockets,
  handleAgentDisconnectBroadcast,
  isAgentDisconnectSubscriberUp,
  revalidateAgentSockets,
  startAgentDisconnectSubscriber,
  stopAgentDisconnectSubscriber,
  type EvictRequest,
} from './agentCommandRelayEvict';
import { __resetRelayRedisFailureLogForTests } from './agentCommandRelay';
import { disconnectAgent } from '../routes/agentWs';
import { hasDbAccessContext } from '../db';
import { breezeRole } from '../config/env';
import { INSTANCE_ID } from './instanceIdentity';
import { metricsRegistry } from './metricsRegistry';
import {
  AGENT_ROUTING_DISCONNECT_RECEIVED_METRIC,
  AGENT_ROUTING_FANOUT_METRIC,
  AGENT_ROUTING_REVALIDATIONS_METRIC,
  AGENT_ROUTING_SUBSCRIBE_FAILURES_METRIC,
  AGENT_ROUTING_SUBSCRIBER_UP_METRIC,
} from './agentRoutingMetrics';
import { listLiveInstances } from './instanceRegistry';

const req = (agentId: string, code: EvictRequest['code'] = 4001, reason = 'Tenant suspended'): EvictRequest => ({
  agentId, code, reason,
});

function published(): Array<{ v: number; origin: string; code: number; reason: string; fence: number; agentIds: string[] }> {
  return redisMock.publish.mock.calls.map(([channel, message]) => {
    expect(channel).toBe(AGENT_DISCONNECT_CHANNEL);
    return JSON.parse(message as string);
  });
}

async function counter(name: string, labels: Record<string, string>): Promise<number> {
  const metric = metricsRegistry.getSingleMetric(name);
  if (!metric) return 0;
  const { values } = await metric.get();
  return values.find((v) => Object.entries(labels).every(([k, val]) => v.labels[k] === val))?.value ?? 0;
}

const message = (fields: Record<string, unknown>) => JSON.stringify({
  v: 1, origin: 'other-instance', code: 4040, reason: 'moved', fence: FENCE, agentIds: ['agent-1'], ...fields,
});

async function gauge(name: string): Promise<number | undefined> {
  const metric = metricsRegistry.getSingleMetric(name);
  if (!metric) return undefined;
  return (await metric.get()).values[0]?.value;
}

function fakeSubscriber(subscribe: () => Promise<unknown>) {
  return Object.assign(new EventEmitter(), {
    subscribe: vi.fn(subscribe),
    quit: vi.fn(async () => 'OK'),
    disconnect: vi.fn(),
  });
}

let warn: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  vi.clearAllMocks();
  afterCommit.length = 0;
  __resetRelayRedisFailureLogForTests();
  warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.mocked(breezeRole).mockReturnValue('all');
  vi.mocked(hasDbAccessContext).mockReturnValue(false);
  vi.mocked(disconnectAgent).mockReturnValue('not-connected');
  redisMock.publish.mockResolvedValue(1);
  redisMock.time.mockResolvedValue(['1700000000', '000123']);
  sockets.disconnectAgent.mockReturnValue('not-connected');
  sockets.getAgentPresenceEpoch.mockReturnValue(null);
  sockets.getConnectedAgentCount.mockReturnValue(0);
  sockets.revalidateLocalAgentSockets.mockResolvedValue({ checked: 0, closed: 0, unknown: 0 });
  vi.mocked(listLiveInstances).mockResolvedValue([]);
});
afterEach(() => {
  warn.mockRestore();
  vi.useRealTimers();
});

describe('evictAgentSockets fans out to every process (#13656 W2c)', () => {
  it('a successful local close does not end the fan-out', async () => {
    vi.mocked(disconnectAgent).mockReturnValue('closed');

    const out = await evictAgentSockets([req('agent-1', 4041, 'quick support session ended')]);

    expect(out.get('agent-1')).toEqual({ status: 'closed', via: 'local' });
    expect(published()).toEqual([
      { v: 1, origin: INSTANCE_ID, code: 4041, reason: 'quick support session ended', fence: FENCE, agentIds: ['agent-1'] },
    ]);
  });

  it('fans out the agents it could not close here as well, beside the lease relay', async () => {
    const out = await evictAgentSockets([req('agent-1'), req('agent-2')], { awaitAck: false });

    expect(out.get('agent-1')).toEqual({ status: 'not_connected' });
    expect(published().flatMap((m) => m.agentIds)).toEqual(['agent-1', 'agent-2']);
  });

  it('inside a held DB context the fan-out waits for the commit, and the local close stands', async () => {
    vi.mocked(hasDbAccessContext).mockReturnValue(true);
    vi.mocked(disconnectAgent).mockReturnValue('closed');

    const out = await evictAgentSockets([req('agent-1')]);
    expect(out.get('agent-1')).toEqual({ status: 'closed', via: 'local' });
    expect(redisMock.publish).not.toHaveBeenCalled();
    // An all-local eviction refuses nothing, so nothing is logged.
    expect(warn).not.toHaveBeenCalled();

    expect(afterCommit).toHaveLength(1);
    await afterCommit[0]!();
    expect(published().flatMap((m) => m.agentIds)).toEqual(['agent-1']);
  });

  it('a publish that hangs holds an unawaited eviction for at most the publish bound', async () => {
    vi.useFakeTimers();
    vi.mocked(disconnectAgent).mockReturnValue('closed');
    redisMock.publish.mockReturnValue(new Promise(() => {}));
    let settled = false;
    const pending = evictAgentSockets([req('agent-1')], { awaitAck: false }).then((out) => { settled = true; return out; });

    await vi.advanceTimersByTimeAsync(AGENT_DISCONNECT_PUBLISH_TIMEOUT_MS - 1);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(2);
    expect((await pending).get('agent-1')).toEqual({ status: 'closed', via: 'local' });
  });

  it('a failed publish changes no outcome, and is counted and logged', async () => {
    vi.mocked(disconnectAgent).mockReturnValue('closed');
    redisMock.publish.mockRejectedValue(new Error('redis down'));
    const before = await counter(AGENT_ROUTING_FANOUT_METRIC, { op: 'disconnect_broadcast', result: 'failed' });

    const out = await evictAgentSockets([req('agent-1')]);

    expect(out.get('agent-1')).toEqual({ status: 'closed', via: 'local' });
    expect(await counter(AGENT_ROUTING_FANOUT_METRIC, { op: 'disconnect_broadcast', result: 'failed' })).toBe(before + 1);
    expect(warn).toHaveBeenCalledTimes(1);
  });
});

describe('broadcastAgentDisconnect', () => {
  it('one message per close code and reason, deduplicated, at most RELAY_EVICT_MAX_ENTRIES agents each', async () => {
    const many = Array.from({ length: RELAY_EVICT_MAX_ENTRIES + 1 }, (_, i) => req(`agent-${i}`));
    expect(await broadcastAgentDisconnect([...many, req('agent-0'), req('agent-x', 4040, 'moved')])).toBe('published');

    const messages = published();
    expect(messages.map((m) => [m.code, m.reason, m.agentIds.length])).toEqual([
      [4001, 'Tenant suspended', RELAY_EVICT_MAX_ENTRIES],
      [4001, 'Tenant suspended', 1],
      [4040, 'moved', 1],
    ]);
  });

  it('drops invalid requests and publishes nothing when none is left', async () => {
    expect(await broadcastAgentDisconnect([{ agentId: 'agent-1', code: 4042 as never, reason: 'superseded' }])).toBe('published');
    expect(redisMock.publish).not.toHaveBeenCalled();
  });

  it('answers timeout when the publish has not settled within its bound', async () => {
    vi.useFakeTimers();
    redisMock.publish.mockReturnValue(new Promise(() => {}));
    const pending = broadcastAgentDisconnect([req('agent-1')]);
    await vi.advanceTimersByTimeAsync(AGENT_DISCONNECT_PUBLISH_TIMEOUT_MS + 1);
    expect(await pending).toBe('timeout');
  });
});

describe('handleAgentDisconnectBroadcast (receiver)', () => {
  it('closes this process\'s sockets for a message from another process', async () => {
    sockets.disconnectAgent.mockReturnValue('closed');
    expect(handleAgentDisconnectBroadcast(message({ agentIds: ['agent-1', 'agent-2'] }), sockets)).toBe(2);
    expect(sockets.disconnectAgent).toHaveBeenCalledWith('agent-1', 4040, 'moved');
    expect(sockets.disconnectAgent).toHaveBeenCalledWith('agent-2', 4040, 'moved');
  });

  it('ignores its own message: the publisher already closed its sockets', async () => {
    const before = await counter(AGENT_ROUTING_DISCONNECT_RECEIVED_METRIC, { result: 'self' });
    expect(handleAgentDisconnectBroadcast(message({ origin: INSTANCE_ID }), sockets)).toBe(0);
    expect(sockets.disconnectAgent).not.toHaveBeenCalled();
    expect(await counter(AGENT_ROUTING_DISCONNECT_RECEIVED_METRIC, { result: 'self' })).toBe(before + 1);
  });

  it('closes nothing on a process with no socket map', () => {
    expect(handleAgentDisconnectBroadcast(message({}), null)).toBe(0);
  });

  it.each([
    ['not JSON', 'not json'],
    ['another version', message({ v: 2 })],
    ['a close code an eviction may not use', message({ code: 4042 })],
    ['a reason over the close-frame limit', message({ reason: 'x'.repeat(121) })],
    ['no agents', message({ agentIds: [] })],
    ['a non-string agent id', message({ agentIds: [7] })],
    ['too many agents', message({ agentIds: Array.from({ length: RELAY_EVICT_MAX_ENTRIES + 1 }, (_, i) => `a${i}`) })],
    ['no fence', message({ fence: undefined })],
    ['a fence that is not a whole number', message({ fence: 1.5 })],
  ])('closes nothing for %s', async (_label, raw) => {
    expect(handleAgentDisconnectBroadcast(raw, sockets)).toBe(0);
    expect(sockets.disconnectAgent).not.toHaveBeenCalled();
  });
});

describe('the fence: a late message never closes a socket that connected after it was sent (finding 4)', () => {
  it('the message carries Redis TIME, read before the publish, as its fence', async () => {
    await broadcastAgentDisconnect([req('agent-1')]);
    expect(published()[0]!.fence).toBe(FENCE);
    expect(redisMock.time.mock.invocationCallOrder[0]).toBeLessThan(redisMock.publish.mock.invocationCallOrder[0]!);
  });

  it('a socket accepted after the fence (a higher presence epoch) stays open; one accepted before closes', () => {
    sockets.disconnectAgent.mockReturnValue('closed');
    sockets.getAgentPresenceEpoch.mockImplementation((agentId) => (agentId === 'replacement' ? FENCE + 1 : FENCE - 1));
    const before = sockets.disconnectAgent.mock.calls.length;

    expect(handleAgentDisconnectBroadcast(message({ agentIds: ['replacement', 'old'] }), sockets)).toBe(1);
    expect(sockets.disconnectAgent.mock.calls.slice(before).map(([id]) => id)).toEqual(['old']);
  });

  it('a socket with no epoch yet has no order and is closed, as before the fence', () => {
    sockets.disconnectAgent.mockReturnValue('closed');
    expect(handleAgentDisconnectBroadcast(message({}), sockets)).toBe(1);
  });

  it('a TIME read that fails publishes nothing and counts failed', async () => {
    redisMock.time.mockRejectedValue(new Error('redis down'));
    expect(await broadcastAgentDisconnect([req('agent-1')])).toBe('failed');
    expect(redisMock.publish).not.toHaveBeenCalled();
  });
});

describe('startAgentDisconnectSubscriber: never silently absent (finding 2)', () => {
  afterEach(() => stopAgentDisconnectSubscriber());

  it('subscribes a dedicated connection with no command deadline and applies messages from it', async () => {
    const subscriber = fakeSubscriber(async () => 1);
    redisMock.duplicate.mockReturnValue(subscriber);
    sockets.disconnectAgent.mockReturnValue('closed');

    expect(await startAgentDisconnectSubscriber()).toBe('subscribed');
    expect(redisMock.duplicate).toHaveBeenCalledWith(expect.objectContaining({ commandTimeout: undefined }));
    expect(subscriber.subscribe).toHaveBeenCalledWith(AGENT_DISCONNECT_CHANNEL);
    expect(isAgentDisconnectSubscriberUp()).toBe(true);
    expect(await gauge(AGENT_ROUTING_SUBSCRIBER_UP_METRIC)).toBe(1);
    // A second start keeps the one subscriber.
    expect(await startAgentDisconnectSubscriber()).toBe('subscribed');
    expect(redisMock.duplicate).toHaveBeenCalledTimes(1);

    subscriber.emit('message', 'some-other-channel', message({}));
    subscriber.emit('message', AGENT_DISCONNECT_CHANNEL, message({}));
    expect(sockets.disconnectAgent).toHaveBeenCalledTimes(1);
    expect(sockets.disconnectAgent).toHaveBeenCalledWith('agent-1', 4040, 'moved');

    await stopAgentDisconnectSubscriber();
    expect(subscriber.quit).toHaveBeenCalledTimes(1);
  });

  it('does not subscribe on the worker role, which holds no sockets', async () => {
    vi.mocked(breezeRole).mockReturnValue('worker');
    expect(await startAgentDisconnectSubscriber()).toBe('unavailable');
    expect(redisMock.duplicate).not.toHaveBeenCalled();
  });

  it('never rejects: a client that throws while subscribing answers failed', async () => {
    redisMock.duplicate.mockImplementation(() => { throw new Error('duplicate failed'); });
    await expect(startAgentDisconnectSubscriber()).resolves.toBe('failed');
  });

  it('a QUIT that never answers is bounded, then the connection is dropped', async () => {
    const subscriber = Object.assign(fakeSubscriber(async () => 1), { quit: vi.fn(() => new Promise(() => {})) });
    redisMock.duplicate.mockReturnValue(subscriber);
    expect(await startAgentDisconnectSubscriber()).toBe('subscribed');

    vi.useFakeTimers();
    const stopping = stopAgentDisconnectSubscriber();
    await vi.advanceTimersByTimeAsync(AGENT_DISCONNECT_SUBSCRIBE_TIMEOUT_MS + 1);
    await stopping;
    expect(subscriber.disconnect).toHaveBeenCalledTimes(1);
  });

  it('a failed initial subscribe is counted, logged, deaf on the gauge, and retried with backoff until it succeeds', async () => {
    vi.useFakeTimers();
    let attempts = 0;
    const subscriber = fakeSubscriber(async () => {
      attempts += 1;
      if (attempts <= 2) throw new Error('NOPERM');
      return 1;
    });
    redisMock.duplicate.mockReturnValue(subscriber);
    const failedBefore = await counter(AGENT_ROUTING_SUBSCRIBE_FAILURES_METRIC, { reason: 'failed' });

    expect(await startAgentDisconnectSubscriber()).toBe('failed');
    expect(isAgentDisconnectSubscriberUp()).toBe(false);
    expect(await gauge(AGENT_ROUTING_SUBSCRIBER_UP_METRIC)).toBe(0);
    expect(warn).toHaveBeenCalled();
    // The subscriber is kept: the retry reuses it.
    expect(subscriber.disconnect).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(AGENT_DISCONNECT_SUBSCRIBE_RETRY_MIN_MS);
    expect(attempts).toBe(2);
    expect(isAgentDisconnectSubscriberUp()).toBe(false);
    // Backoff: the next attempt waits twice as long.
    await vi.advanceTimersByTimeAsync(AGENT_DISCONNECT_SUBSCRIBE_RETRY_MIN_MS);
    expect(attempts).toBe(2);
    await vi.advanceTimersByTimeAsync(AGENT_DISCONNECT_SUBSCRIBE_RETRY_MIN_MS);
    expect(attempts).toBe(3);
    expect(isAgentDisconnectSubscriberUp()).toBe(true);
    expect(await gauge(AGENT_ROUTING_SUBSCRIBER_UP_METRIC)).toBe(1);
    expect(await counter(AGENT_ROUTING_SUBSCRIBE_FAILURES_METRIC, { reason: 'failed' })).toBe(failedBefore + 2);
  });

  it('a subscribe that does not answer in time is counted timeout; its late confirmation still marks it up', async () => {
    vi.useFakeTimers();
    let confirm!: () => void;
    const subscriber = fakeSubscriber(() => new Promise((resolve) => { confirm = () => resolve(1); }));
    redisMock.duplicate.mockReturnValue(subscriber);
    const before = await counter(AGENT_ROUTING_SUBSCRIBE_FAILURES_METRIC, { reason: 'timeout' });

    const starting = startAgentDisconnectSubscriber();
    await vi.advanceTimersByTimeAsync(AGENT_DISCONNECT_SUBSCRIBE_TIMEOUT_MS + 1);
    expect(await starting).toBe('timeout');
    expect(await counter(AGENT_ROUTING_SUBSCRIBE_FAILURES_METRIC, { reason: 'timeout' })).toBe(before + 1);
    expect(isAgentDisconnectSubscriberUp()).toBe(false);

    confirm();
    await vi.advanceTimersByTimeAsync(0);
    expect(isAgentDisconnectSubscriberUp()).toBe(true);
  });

  it('a dropped connection is deaf until the resubscribe on the new one is confirmed, which runs the re-check', async () => {
    const subscriber = fakeSubscriber(async () => 1);
    redisMock.duplicate.mockReturnValue(subscriber);
    sockets.getConnectedAgentCount.mockReturnValue(3);
    vi.mocked(listLiveInstances).mockResolvedValue([{ instanceId: 'other', role: 'api' } as never]);
    await startAgentDisconnectSubscriber();
    await vi.waitFor(() => expect(sockets.revalidateLocalAgentSockets).toHaveBeenCalledTimes(1));

    subscriber.emit('close');
    expect(isAgentDisconnectSubscriberUp()).toBe(false);
    expect(await gauge(AGENT_ROUTING_SUBSCRIBER_UP_METRIC)).toBe(0);

    subscriber.emit('ready');
    await vi.waitFor(() => expect(isAgentDisconnectSubscriberUp()).toBe(true));
    expect(subscriber.subscribe).toHaveBeenCalledTimes(2);
    await vi.waitFor(() => expect(sockets.revalidateLocalAgentSockets).toHaveBeenCalledTimes(2));
  });
});

describe('subscriber review fixes (#13656 W2c fix round)', () => {
  afterEach(() => stopAgentDisconnectSubscriber());

  it('the first ready while the start\'s own SUBSCRIBE is pending joins it: one SUBSCRIBE, one failure count', async () => {
    vi.useFakeTimers();
    const subscriber = fakeSubscriber(() => new Promise(() => {}));
    redisMock.duplicate.mockReturnValue(subscriber);
    const before = await counter(AGENT_ROUTING_SUBSCRIBE_FAILURES_METRIC, { reason: 'timeout' });

    const starting = startAgentDisconnectSubscriber();
    subscriber.emit('ready');
    await vi.advanceTimersByTimeAsync(AGENT_DISCONNECT_SUBSCRIBE_TIMEOUT_MS + 1);
    expect(await starting).toBe('timeout');
    expect(subscriber.subscribe).toHaveBeenCalledTimes(1);
    expect(await counter(AGENT_ROUTING_SUBSCRIBE_FAILURES_METRIC, { reason: 'timeout' })).toBe(before + 1);
  });

  it('a stopped subscriber reads deaf on the gauge', async () => {
    redisMock.duplicate.mockReturnValue(fakeSubscriber(async () => 1));
    await startAgentDisconnectSubscriber();
    expect(await gauge(AGENT_ROUTING_SUBSCRIBER_UP_METRIC)).toBe(1);
    await stopAgentDisconnectSubscriber();
    expect(await gauge(AGENT_ROUTING_SUBSCRIBER_UP_METRIC)).toBe(0);
  });

  it('the re-check never rejects, whatever throws inside it', async () => {
    sockets.getConnectedAgentCount.mockImplementation(() => { throw new Error('map fault'); });
    await expect(revalidateAgentSockets('interval')).resolves.toBeUndefined();
    sockets.getConnectedAgentCount.mockReturnValue(0);
  });
});

describe('revalidateAgentSockets: the wall-clock backstop (finding 3)', () => {
  afterEach(() => stopAgentDisconnectSubscriber());

  it('with one API process it reads no device rows: a process that is alone missed nothing', async () => {
    sockets.getConnectedAgentCount.mockReturnValue(2_000);
    vi.mocked(listLiveInstances).mockResolvedValue([{ instanceId: INSTANCE_ID, role: 'all' } as never]);
    const before = await counter(AGENT_ROUTING_REVALIDATIONS_METRIC, { trigger: 'interval', result: 'alone' });

    await revalidateAgentSockets('interval');
    expect(sockets.revalidateLocalAgentSockets).not.toHaveBeenCalled();
    expect(await counter(AGENT_ROUTING_REVALIDATIONS_METRIC, { trigger: 'interval', result: 'alone' })).toBe(before + 1);
  });

  it('a worker in the registry is not a socket owner', async () => {
    sockets.getConnectedAgentCount.mockReturnValue(1);
    vi.mocked(listLiveInstances).mockResolvedValue([{ instanceId: 'w', role: 'worker' } as never]);
    await revalidateAgentSockets('interval');
    expect(sockets.revalidateLocalAgentSockets).not.toHaveBeenCalled();
  });

  it('with another socket owner live, or a registry it cannot read, it re-checks every socket here', async () => {
    sockets.getConnectedAgentCount.mockReturnValue(1);
    vi.mocked(listLiveInstances).mockResolvedValue([{ instanceId: 'other', role: 'api' } as never]);
    await revalidateAgentSockets('interval');
    expect(sockets.revalidateLocalAgentSockets).toHaveBeenCalledTimes(1);

    vi.mocked(listLiveInstances).mockRejectedValue(new Error('redis down'));
    await revalidateAgentSockets('interval');
    expect(sockets.revalidateLocalAgentSockets).toHaveBeenCalledTimes(2);
  });

  it('holding no sockets, it reads nothing at all', async () => {
    await revalidateAgentSockets('interval');
    expect(listLiveInstances).not.toHaveBeenCalled();
    expect(sockets.revalidateLocalAgentSockets).not.toHaveBeenCalled();
  });

  it('the subscriber runs it every interval, with no inbound frame needed', async () => {
    vi.useFakeTimers();
    redisMock.duplicate.mockReturnValue(fakeSubscriber(async () => 1));
    sockets.getConnectedAgentCount.mockReturnValue(1);
    vi.mocked(listLiveInstances).mockResolvedValue([{ instanceId: 'other', role: 'api' } as never]);
    await startAgentDisconnectSubscriber();
    await vi.advanceTimersByTimeAsync(0);
    const afterSubscribe = sockets.revalidateLocalAgentSockets.mock.calls.length;

    await vi.advanceTimersByTimeAsync(AGENT_SOCKET_REVALIDATE_INTERVAL_MS);
    expect(sockets.revalidateLocalAgentSockets.mock.calls.length).toBe(afterSubscribe + 1);
    await vi.advanceTimersByTimeAsync(AGENT_SOCKET_REVALIDATE_INTERVAL_MS);
    expect(sockets.revalidateLocalAgentSockets.mock.calls.length).toBe(afterSubscribe + 2);
  });

  it('one at a time: a tick during a slow re-check joins it', async () => {
    sockets.getConnectedAgentCount.mockReturnValue(1);
    vi.mocked(listLiveInstances).mockResolvedValue([{ instanceId: 'other', role: 'api' } as never]);
    redisMock.duplicate.mockReturnValue(fakeSubscriber(async () => 1));
    await startAgentDisconnectSubscriber();
    await vi.waitFor(() => expect(sockets.revalidateLocalAgentSockets).toHaveBeenCalledTimes(1));
    let release!: () => void;
    sockets.revalidateLocalAgentSockets.mockImplementation(() => new Promise((resolve) => {
      release = () => resolve({ checked: 1, closed: 0, unknown: 0 });
    }));
    const first = revalidateAgentSockets('interval');
    const second = revalidateAgentSockets('interval');
    await vi.waitFor(() => expect(sockets.revalidateLocalAgentSockets).toHaveBeenCalledTimes(2));
    release();
    await Promise.all([first, second]);
    expect(sockets.revalidateLocalAgentSockets).toHaveBeenCalledTimes(2);
  });
});
