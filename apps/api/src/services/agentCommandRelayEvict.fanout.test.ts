import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// #13656 W2c: the eviction fan-out to every live API process. The evict and
// relay modules are real; Redis, the socket map, presence, the DB context and
// BullMQ are mocked, so what is asserted is what is published and what each
// receiver closes. The real pub/sub path is
// __tests__/integration/agentRoutingFanout.integration.test.ts.

const redisMock = {
  set: vi.fn(), get: vi.fn(), eval: vi.fn(), exists: vi.fn(), publish: vi.fn(),
};
/** What the shared accept-epoch order answers the publisher. */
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
const takeFence = vi.hoisted(() => vi.fn<() => Promise<number | null>>());
vi.mock('./agentPresence', () => ({
  takeAgentDisconnectFence: takeFence,
  readAgentPresence: vi.fn(),
  probeAgentPresence: vi.fn(),
  readAgentPresenceBatch: vi.fn(async (ids: string[]) => new Map(ids.map((id) => [id, null]))),
}));
// Outside a context the work starts at once, inside one after the commit (db/index.ts).
const ctx = vi.hoisted(() => ({ held: false, afterCommit: [] as Array<() => unknown> }));
vi.mock('../db', () => ({
  hasDbAccessContext: vi.fn(() => ctx.held),
  runAfterDbContextCommit: vi.fn((_label: string, work: () => unknown) => {
    if (ctx.held) ctx.afterCommit.push(work);
    else void work();
  }),
}));
vi.mock('./bullmqQueue', () => ({ createInstrumentedQueue: vi.fn() }));
vi.mock('../config/env', () => ({ breezeRole: vi.fn(() => 'all') }));
// The receivers' socket map (services/localAgentSockets.ts).
const sockets = vi.hoisted(() => ({
  disconnectAgent: vi.fn((_agentId: string, _code: number, _reason: string): 'closed' | 'close-failed' | 'not-connected' => 'not-connected'),
  getAgentPresenceEpoch: vi.fn((_agentId: string): number | null => null),
}));
vi.mock('./sentry', () => ({ captureException: vi.fn() }));

import {
  AGENT_DISCONNECT_CHANNEL,
  AGENT_DISCONNECT_PUBLISH_TIMEOUT_MS,
  RELAY_EVICT_MAX_ENTRIES,
  broadcastAgentDisconnect,
  evictAgentSockets,
  handleAgentDisconnectBroadcast,
  type EvictRequest,
} from './agentCommandRelayEvict';
import { __resetRelayRedisFailureLogForTests } from './agentCommandRelay';
import { disconnectAgent } from '../routes/agentWs';
import { INSTANCE_ID } from './instanceIdentity';
import { metricsRegistry } from './metricsRegistry';
import { AGENT_ROUTING_DISCONNECT_RECEIVED_METRIC, AGENT_ROUTING_FANOUT_METRIC } from './agentRoutingMetrics';

const req = (agentId: string, code: EvictRequest['code'] = 4001, reason = 'Tenant suspended'): EvictRequest => ({
  agentId, code, reason,
});

function published(): Array<{ v: number; origin: string; code: number; reason: string; fence: number | null; agentIds: string[] }> {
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

let warn: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  vi.clearAllMocks();
  ctx.held = false;
  ctx.afterCommit.length = 0;
  __resetRelayRedisFailureLogForTests();
  warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.mocked(disconnectAgent).mockReturnValue('not-connected');
  redisMock.publish.mockResolvedValue(1);
  takeFence.mockResolvedValue(FENCE);
  sockets.disconnectAgent.mockReturnValue('not-connected');
  sockets.getAgentPresenceEpoch.mockReturnValue(null);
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
    await vi.waitFor(() => expect(redisMock.publish).toHaveBeenCalled());
    expect(published()).toEqual([
      { v: 1, origin: INSTANCE_ID, code: 4041, reason: 'quick support session ended', fence: FENCE, agentIds: ['agent-1'] },
    ]);
  });

  it('fans out the agents it could not close here as well, beside the lease relay', async () => {
    const out = await evictAgentSockets([req('agent-1'), req('agent-2')], { awaitAck: false });

    expect(out.get('agent-1')).toEqual({ status: 'not_connected' });
    await vi.waitFor(() => expect(redisMock.publish).toHaveBeenCalled());
    expect(published().flatMap((m) => m.agentIds)).toEqual(['agent-1', 'agent-2']);
  });

  it('inside a held DB context the fan-out waits for the commit, and the local close stands', async () => {
    ctx.held = true;
    vi.mocked(disconnectAgent).mockReturnValue('closed');

    const out = await evictAgentSockets([req('agent-1')]);
    expect(out.get('agent-1')).toEqual({ status: 'closed', via: 'local' });
    expect(takeFence).not.toHaveBeenCalled();
    expect(redisMock.publish).not.toHaveBeenCalled();
    // An all-local eviction refuses nothing, so nothing is logged.
    expect(warn).not.toHaveBeenCalled();

    expect(ctx.afterCommit).toHaveLength(1);
    await ctx.afterCommit[0]!();
    expect(published().flatMap((m) => m.agentIds)).toEqual(['agent-1']);
  });

  it.each([
    ['the publish', () => redisMock.publish.mockReturnValue(new Promise(() => {}))],
    ['the fence', () => takeFence.mockReturnValue(new Promise(() => {}))],
  ])('an eviction never waits on the fan-out: %s hangs, and the eviction has already answered', async (_label, hang) => {
    vi.useFakeTimers();
    vi.mocked(disconnectAgent).mockReturnValue('closed');
    hang();
    let outcome: unknown;
    void evictAgentSockets([req('agent-1')]).then((out) => { outcome = out.get('agent-1'); });

    // No time passes: only what is already queued runs.
    await vi.advanceTimersByTimeAsync(0);
    expect(outcome).toEqual({ status: 'closed', via: 'local' });
  });

  it('a failed publish changes no outcome, and is counted and logged', async () => {
    vi.mocked(disconnectAgent).mockReturnValue('closed');
    redisMock.publish.mockRejectedValue(new Error('redis down'));
    const before = await counter(AGENT_ROUTING_FANOUT_METRIC, { op: 'disconnect_broadcast', result: 'failed' });

    const out = await evictAgentSockets([req('agent-1')]);

    expect(out.get('agent-1')).toEqual({ status: 'closed', via: 'local' });
    await vi.waitFor(async () =>
      expect(await counter(AGENT_ROUTING_FANOUT_METRIC, { op: 'disconnect_broadcast', result: 'failed' })).toBe(before + 1));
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
    ['a fence that is not a whole number', message({ fence: 1.5 })],
  ])('closes nothing for %s', async (_label, raw) => {
    expect(handleAgentDisconnectBroadcast(raw, sockets)).toBe(0);
    expect(sockets.disconnectAgent).not.toHaveBeenCalled();
  });
});

describe('the fence: a message closes the sockets accepted before its disconnect, and only those', () => {
  it('the message carries the fence taken from the accept order before the publish', async () => {
    await broadcastAgentDisconnect([req('agent-1')]);
    expect(published()[0]!.fence).toBe(FENCE);
    expect(takeFence.mock.invocationCallOrder[0]).toBeLessThan(redisMock.publish.mock.invocationCallOrder[0]!);
  });

  it('a socket accepted after the fence (a higher presence epoch) stays open; one accepted before closes', () => {
    sockets.disconnectAgent.mockReturnValue('closed');
    sockets.getAgentPresenceEpoch.mockImplementation((agentId) => (agentId === 'replacement' ? FENCE + 1 : FENCE - 1));

    expect(handleAgentDisconnectBroadcast(message({ agentIds: ['replacement', 'old'] }), sockets)).toBe(1);
    expect(sockets.disconnectAgent.mock.calls.map(([id]) => id)).toEqual(['old']);
  });

  it('a socket with no epoch yet has no order and is closed', () => {
    sockets.disconnectAgent.mockReturnValue('closed');
    expect(handleAgentDisconnectBroadcast(message({}), sockets)).toBe(1);
  });

  it('a fence Redis did not give: the message still goes out, and closes the socket whatever its epoch', async () => {
    takeFence.mockResolvedValue(null);
    expect(await broadcastAgentDisconnect([req('agent-1')])).toBe('published');
    expect(published()[0]!.fence).toBeNull();

    sockets.disconnectAgent.mockReturnValue('closed');
    sockets.getAgentPresenceEpoch.mockReturnValue(FENCE);
    expect(handleAgentDisconnectBroadcast(message({ fence: null }), sockets)).toBe(1);
  });
});
