import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// #13656 W2c: the eviction fan-out to every live API process. The evict and
// relay modules are real; Redis, the socket map, presence, the DB context and
// BullMQ are mocked, so what is asserted is what is published and what each
// receiver closes. The real pub/sub path is
// __tests__/integration/agentRoutingFanout.integration.test.ts.

const redisMock = {
  set: vi.fn(), get: vi.fn(), eval: vi.fn(), exists: vi.fn(), publish: vi.fn(), duplicate: vi.fn(),
};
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
vi.mock('./sentry', () => ({ captureException: vi.fn() }));

import {
  AGENT_DISCONNECT_CHANNEL,
  AGENT_DISCONNECT_PUBLISH_TIMEOUT_MS,
  AGENT_DISCONNECT_SUBSCRIBE_TIMEOUT_MS,
  RELAY_EVICT_MAX_ENTRIES,
  broadcastAgentDisconnect,
  evictAgentSockets,
  handleAgentDisconnectBroadcast,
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
import { AGENT_ROUTING_DISCONNECT_RECEIVED_METRIC, AGENT_ROUTING_FANOUT_METRIC } from './agentRoutingMetrics';

const req = (agentId: string, code: EvictRequest['code'] = 4001, reason = 'Tenant suspended'): EvictRequest => ({
  agentId, code, reason,
});

function published(): Array<{ v: number; origin: string; code: number; reason: string; agentIds: string[] }> {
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
  v: 1, origin: 'other-instance', code: 4040, reason: 'moved', agentIds: ['agent-1'], ...fields,
});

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
      { v: 1, origin: INSTANCE_ID, code: 4041, reason: 'quick support session ended', agentIds: ['agent-1'] },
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
    vi.mocked(disconnectAgent).mockReturnValue('closed');
    expect(handleAgentDisconnectBroadcast(message({ agentIds: ['agent-1', 'agent-2'] }), disconnectAgent)).toBe(2);
    expect(disconnectAgent).toHaveBeenCalledWith('agent-1', 4040, 'moved');
    expect(disconnectAgent).toHaveBeenCalledWith('agent-2', 4040, 'moved');
  });

  it('ignores its own message: the publisher already closed its sockets', async () => {
    const before = await counter(AGENT_ROUTING_DISCONNECT_RECEIVED_METRIC, { result: 'self' });
    expect(handleAgentDisconnectBroadcast(message({ origin: INSTANCE_ID }), disconnectAgent)).toBe(0);
    expect(disconnectAgent).not.toHaveBeenCalled();
    expect(await counter(AGENT_ROUTING_DISCONNECT_RECEIVED_METRIC, { result: 'self' })).toBe(before + 1);
  });

  it.each([
    ['not JSON', 'not json'],
    ['another version', message({ v: 2 })],
    ['a close code an eviction may not use', message({ code: 4042 })],
    ['a reason over the close-frame limit', message({ reason: 'x'.repeat(121) })],
    ['no agents', message({ agentIds: [] })],
    ['a non-string agent id', message({ agentIds: [7] })],
    ['too many agents', message({ agentIds: Array.from({ length: RELAY_EVICT_MAX_ENTRIES + 1 }, (_, i) => `a${i}`) })],
  ])('closes nothing for %s', async (_label, raw) => {
    expect(handleAgentDisconnectBroadcast(raw, disconnectAgent)).toBe(0);
    expect(disconnectAgent).not.toHaveBeenCalled();
  });
});

describe('startAgentDisconnectSubscriber', () => {
  afterEach(() => stopAgentDisconnectSubscriber());

  it('subscribes a dedicated connection with no command deadline and applies messages from it', async () => {
    const subscriber = Object.assign(new EventEmitter(), {
      subscribe: vi.fn(async () => 1),
      quit: vi.fn(async () => 'OK'),
      disconnect: vi.fn(),
    });
    redisMock.duplicate.mockReturnValue(subscriber);
    vi.mocked(disconnectAgent).mockReturnValue('closed');

    expect(await startAgentDisconnectSubscriber()).toBe('subscribed');
    expect(redisMock.duplicate).toHaveBeenCalledWith(expect.objectContaining({ commandTimeout: undefined }));
    expect(subscriber.subscribe).toHaveBeenCalledWith(AGENT_DISCONNECT_CHANNEL);
    // A second start keeps the one subscriber.
    expect(await startAgentDisconnectSubscriber()).toBe('subscribed');
    expect(redisMock.duplicate).toHaveBeenCalledTimes(1);

    subscriber.emit('message', 'some-other-channel', message({}));
    subscriber.emit('message', AGENT_DISCONNECT_CHANNEL, message({}));
    await vi.waitFor(() => expect(disconnectAgent).toHaveBeenCalledTimes(1));
    expect(disconnectAgent).toHaveBeenCalledWith('agent-1', 4040, 'moved');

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

  it('a stop that runs while a start waits on the import wins: no subscriber is created', async () => {
    redisMock.duplicate.mockReturnValue(Object.assign(new EventEmitter(), {
      subscribe: vi.fn(async () => 1), quit: vi.fn(async () => 'OK'), disconnect: vi.fn(),
    }));
    const starting = startAgentDisconnectSubscriber();
    await stopAgentDisconnectSubscriber();
    expect(await starting).toBe('unavailable');
    expect(redisMock.duplicate).not.toHaveBeenCalled();
  });

  it('a QUIT that never answers is bounded, then the connection is dropped', async () => {
    const subscriber = Object.assign(new EventEmitter(), {
      subscribe: vi.fn(async () => 1),
      quit: vi.fn(() => new Promise(() => {})),
      disconnect: vi.fn(),
    });
    redisMock.duplicate.mockReturnValue(subscriber);
    expect(await startAgentDisconnectSubscriber()).toBe('subscribed');

    vi.useFakeTimers();
    const stopping = stopAgentDisconnectSubscriber();
    await vi.advanceTimersByTimeAsync(AGENT_DISCONNECT_SUBSCRIBE_TIMEOUT_MS + 1);
    await stopping;
    expect(subscriber.disconnect).toHaveBeenCalledTimes(1);
  });

  it('a failed subscribe is reported and leaves no subscriber behind', async () => {
    const subscriber = Object.assign(new EventEmitter(), {
      subscribe: vi.fn(async () => { throw new Error('NOPERM'); }),
      quit: vi.fn(async () => 'OK'),
      disconnect: vi.fn(),
    });
    redisMock.duplicate.mockReturnValue(subscriber);

    expect(await startAgentDisconnectSubscriber()).toBe('failed');
    expect(subscriber.disconnect).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledTimes(1);
  });
});
